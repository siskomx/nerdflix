import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb, scan } from "./library.js";
import { initLibraries } from "./libraries.js";
import { parseProbe } from "./logic/probe.js";
import { parseDetails, type TmdbDetails, type TmdbResult } from "./logic/tmdb.js";
import { similarTo } from "./logic/similar.js";
import { isResumable, isWatched, cleanProgress } from "./logic/progress.js";
import { applyProbe, matchManually, refreshMetadata, type TmdbFetcher } from "./jobs.js";
import { playbackRow, saveProgress, setWatched, setWatchlist, continueWatching, historyItems, watchlistItems, listMovies, movieFacets, listShows, showDetail, details, home, listAlbums, albumTracks, becauseYouWatched, personTitles } from "./media.js";

function library(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), "hmp-m-"));
  for (const n of names) {
    mkdirSync(join(root, ...n.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(root, n), "x");
  }
  const db = openDb(":memory:");
  scan(root, db, 1000);
  return { root, db };
}
const idOf = (db: DatabaseSync, title: string, season?: number, episode?: number) =>
  (db.prepare("SELECT id FROM media WHERE title = ? AND COALESCE(season,-1) = ? AND COALESCE(episode,-1) = ?").get(title, season ?? -1, episode ?? -1) as { id: number }).id;

const PROBE = JSON.stringify({
  streams: [
    { index: 0, codec_type: "video", codec_name: "hevc", width: 3840, height: 1600, disposition: { default: 1 } },
    { index: 1, codec_type: "audio", codec_name: "eac3", channels: 6, tags: { language: "eng", title: "English 5.1" }, disposition: { default: 1 } },
    { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "fra" } },
    { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" }, disposition: { default: 0 } },
    { index: 4, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng", title: "English (SDH)" }, disposition: { hearing_impaired: 1 } },
    { index: 5, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "fra" } },
    { index: 6, codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
  ],
  format: { format_name: "matroska,webm", duration: "6450.5", tags: { TITLE: "Shelter" } },
  chapters: [{ start_time: "0", end_time: "60", tags: { title: "Intro" } }, { start_time: "6000", end_time: "6450", tags: { title: "End Credits" } }],
});

test("progress rules", () => {
  assert.ok(isWatched(90, 100));
  assert.ok(!isWatched(89, 100));
  assert.ok(isResumable(10, 100) && !isResumable(9, 100) && !isResumable(95, 100));
  assert.deepEqual(cleanProgress(50, 100), { pos: 50, duration: 100 });
  assert.deepEqual(cleanProgress(500, 100), { pos: 100, duration: 100 }); // clamped
  assert.equal(cleanProgress(-1, 100), undefined);
  assert.equal(cleanProgress("x", 100), undefined);
  assert.equal(cleanProgress(1, 0), undefined);
});

test("parseProbe: tracks, primary video, attached art ignored, sdh, text vs bitmap subs", () => {
  const p = parseProbe(PROBE);
  assert.equal(p.vcodec, "hevc");
  assert.equal(p.width, 3840);
  assert.equal(p.duration, 6450.5);
  assert.equal(p.container, "matroska");
  assert.deepEqual(p.audio.map((a) => [a.index, a.codec, a.lang, a.channels]), [[1, "eac3", "eng", 6], [2, "aac", "fra", 2]]);
  assert.deepEqual(p.subs.map((s) => [s.index, s.text, !!s.sdh]), [[3, true, false], [4, true, true], [5, false, false]]);
  assert.equal(p.chapters.length, 2);
  assert.equal(p.tags.title, "Shelter");
});

test("scan: soft-deletes vanished files, restores them, refuses an empty (offline) root", () => {
  const { root, db } = library(["A.2020.mkv", "B.2021.mkv"]);
  const count = () => (db.prepare("SELECT count(*) c FROM media WHERE missing = 0").get() as { c: number }).c;
  assert.equal(count(), 2);
  const a = idOf(db, "A");
  saveProgress(db, a, 50, 100);
  rmSync(join(root, "A.2020.mkv"));
  scan(root, db, 2000);
  assert.equal(count(), 1);
  assert.equal(historyItems(db).length, 0); // hidden while missing...
  writeFileSync(join(root, "A.2020.mkv"), "x");
  scan(root, db, 3000);
  assert.equal(count(), 2);
  assert.equal(historyItems(db)[0].progress?.pos, 50); // ...but history survived
  rmSync(join(root, "A.2020.mkv")); rmSync(join(root, "B.2021.mkv"));
  assert.throws(() => scan(root, db, 4000), /empty or offline/);
  assert.equal(count(), 2); // untouched
});

test("progress, continue watching, history, watchlist", () => {
  const { db } = library(["Film.2020.mkv", "Show.S01E01.mkv", "Show.S01E02.mkv", "Show.S01E03.mkv"]);
  const film = idOf(db, "Film"), e1 = idOf(db, "Show", 1, 1), e2 = idOf(db, "Show", 1, 2), e3 = idOf(db, "Show", 1, 3);
  assert.equal(saveProgress(db, 999, 5, 10), false);
  saveProgress(db, film, 30, 100, 10);
  assert.equal(continueWatching(db)[0].id, film);
  saveProgress(db, film, 95, 100, 20); // finished -> leaves Continue Watching, stays in History
  assert.equal(continueWatching(db).length, 0);
  assert.equal(historyItems(db)[0].progress?.watched, true);

  saveProgress(db, e1, 99, 100, 30); // finished ep1 -> ep2 is "next up"
  let cw = continueWatching(db);
  assert.deepEqual(cw.map((i) => [i.id, !!i.nextUp]), [[e2, true]]);
  saveProgress(db, e2, 40, 100, 40); // now ep2 is genuinely in progress; no duplicate next-up
  cw = continueWatching(db);
  assert.deepEqual(cw.map((i) => [i.id, !!i.nextUp]), [[e2, false]]);
  setWatched(db, e2, true, 50);
  assert.deepEqual(continueWatching(db).map((i) => i.id), [e3]);
  setWatched(db, e2, false);
  assert.equal(historyItems(db).find((i) => i.id === e2), undefined);

  assert.ok(setWatchlist(db, film, true, 5));
  assert.deepEqual(watchlistItems(db).map((i) => i.id), [film]);
  assert.equal(watchlistItems(db)[0].watchlist, true);
  setWatchlist(db, film, false);
  assert.equal(watchlistItems(db).length, 0);
});

const TMDB: Record<string, TmdbDetails> = {
  Alpha: { genres: [{ name: "Action" }, { name: "Thriller" }], vote_average: 7.84, vote_count: 1800, original_language: "en", tagline: "Go.", belongs_to_collection: { name: "Alpha Collection" },
    production_companies: [{ name: "Black Bear", logo_path: "/bb.png" }], poster_path: "/a.jpg", backdrop_path: "/ab.jpg", runtime: 107,
    credits: { cast: [{ name: "Z", character: "Late", order: 5 }, { name: "A", character: "Lead", order: 0, profile_path: "/p.jpg" }], crew: [{ name: "D", job: "Director" }, { name: "D", job: "Director" }, { name: "G", job: "Gaffer" }] },
    release_dates: { results: [{ iso_3166_1: "GB", release_dates: [{ certification: "15" }] }, { iso_3166_1: "US", release_dates: [{ certification: "" }, { certification: "PG-13" }] }] } },
  Beta: { genres: [{ name: "Action" }], vote_average: 6.1, vote_count: 300, original_language: "fr", release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ certification: "R" }] }] } },
  Gamma: { genres: [{ name: "Comedy" }], vote_average: 8.5, vote_count: 9000, original_language: "en" },
};
const fakeFetcher: TmdbFetcher = {
  async search(_tv, title) {
    const known = TMDB[title];
    return known ? [{ id: Object.keys(TMDB).indexOf(title) + 1, title, release_date: "2020-01-01" } as TmdbResult] : [];
  },
  async details(_tv, id) { return TMDB[Object.keys(TMDB)[id - 1]]; },
};

test("parseDetails", () => {
  const m = parseDetails(TMDB.Alpha);
  assert.equal(m.rating, 7.8);
  assert.equal(m.certification, "PG-13"); // empty certification skipped, US used
  assert.equal(parseDetails(TMDB.Alpha, "GB").certification, "15");
  assert.deepEqual(m.cast.map((c) => c.name), ["A", "Z"]); // by billing order
  assert.deepEqual(m.crew.map((c) => `${c.name}:${c.role}`), ["D:Director"]); // dedup, gaffer dropped
  assert.equal(m.collection, "Alpha Collection");
  assert.equal(m.runtimeMin, 107);
  assert.deepEqual(parseDetails({ content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-MA" }] } }).certification, "TV-MA");
  assert.deepEqual(parseDetails({}).genres, []);
});

async function seeded() {
  const { db } = library(["Alpha.2020.mkv", "Beta.2020.mkv", "Gamma.2019.mkv", "Delta.2018.mkv"]);
  for (const [t, w, h, size] of [["Alpha", 3840, 1600, 900], ["Beta", 1920, 800, 500], ["Gamma", 1280, 720, 300], ["Delta", 640, 360, 100]] as const) {
    db.prepare("UPDATE media SET width = ?, height = ?, size = ?, duration = 6000 WHERE title = ?").run(w, h, size, t);
  }
  const r = await refreshMetadata(db, fakeFetcher);
  return { db, r };
}

test("refreshMetadata stores details; unmatched marked 0 and not retried", async () => {
  const { db, r } = await seeded();
  assert.deepEqual(r, { matched: 3, unmatched: 1 });
  const row = db.prepare("SELECT * FROM media WHERE title = 'Alpha'").get() as Record<string, unknown>;
  assert.equal(row.tagline, "Go.");
  assert.equal(row.certification, "PG-13");
  assert.deepEqual(JSON.parse(row.genres as string), ["Action", "Thriller"]);
  assert.equal((db.prepare("SELECT tmdb_id FROM media WHERE title = 'Delta'").get() as { tmdb_id: number }).tmdb_id, 0);
  assert.deepEqual(await refreshMetadata(db, fakeFetcher), { matched: 0, unmatched: 0 });
});

test("metadata refresh keeps manual edits when a later provider lookup fails", async () => {
  const db = openDb(":memory:");
  try {
    db.exec("INSERT INTO media(id,path,title,kind,size,show_key,overview,poster) VALUES " +
      "(1,'first.mp4','Pinned title','video',10,'first','Pinned overview','/pinned.jpg')," +
      "(2,'second.mp4','Second','video',10,'second',NULL,NULL); " +
      "INSERT INTO media_edits(media_id,title,overview,poster) VALUES (1,'Pinned title','Pinned overview','/pinned.jpg');");
    await assert.rejects(refreshMetadata(db, {
      async search(_tv, title) {
        if (title === "Second") throw new Error("TMDB 503");
        return [{ id: 77, title, release_date: "2024-01-01" }];
      },
      async details(_tv, id) {
        assert.equal(id, 77);
        return { title: "Provider movie", overview: "Provider overview", poster_path: "/provider.jpg", release_date: "2024-01-01" };
      },
    }), /TMDB 503/);
    const row = db.prepare("SELECT title,overview,poster,tmdb_id,year,json_extract(meta,'$.title') AS provider FROM media WHERE id=1").get();
    assert.deepEqual({ ...row }, {
      title: "Pinned title", overview: "Pinned overview", poster: "/pinned.jpg",
      tmdb_id: 77, year: 2024, provider: "Provider movie",
    });
    assert.equal(db.prepare("SELECT tmdb_id FROM media WHERE id=2").get()!.tmdb_id, null);
    assert.deepEqual(await refreshMetadata(db, {
      async search(_tv, title) {
        assert.equal(title, "Second");
        return [{ id: 78, title }];
      },
      async details(_tv, id) {
        assert.equal(id, 78);
        return { title: "Second from provider", poster_path: "/second.jpg" };
      },
    }), { matched: 1, unmatched: 0 });
    const second = db.prepare("SELECT title,poster,tmdb_id FROM media WHERE id=2").get();
    assert.deepEqual({ ...second }, { title: "Second from provider", poster: "/second.jpg", tmdb_id: 78 });
  } finally {
    db.close();
  }
});

test("a matched movie shows its TMDB title instead of a junk file name", async () => {
  const { db } = library(["No-video-title-fdown.net.2020.mkv"]);
  const f: TmdbFetcher = { async search() { return [{ id: 7, title: "No-video-title-fdown net", release_date: "2020-01-01" } as TmdbResult]; }, async details() { return { title: "Real Name", release_date: "2020-01-01" }; } };
  await refreshMetadata(db, f);
  assert.equal((db.prepare("SELECT title FROM media").get() as { title: string }).title, "Real Name");
});

test("two files of one film are one card with versions, and not each other's recommendations", () => {
  const { db } = library(["Twin.2020.720p.mkv", "Twin.2020.2160p.mkv", "Other.2020.mkv"]);
  db.prepare("UPDATE media SET genres = '[\"Action\"]'").run();
  assert.equal(listMovies(db).items.filter((i) => i.title === "Twin").length, 1);
  const id = (listMovies(db).items.find((i) => i.title === "Twin") as { id: number }).id;
  const d = details(db, id)!;
  assert.equal(d.versions.length, 2);
  assert.deepEqual(d.similar.map((s) => s.title), ["Other"]);
});

test("manual match: applies to the group, survives a re-refresh, can be cleared", async () => {
  const { db } = await seeded();
  const id = (db.prepare("SELECT id FROM media WHERE title = 'Delta'").get() as { id: number }).id;
  assert.equal(await matchManually(db, fakeFetcher, id, 1), 1); // Alpha's TMDB entry
  const row = () => db.prepare("SELECT tmdb_id, tagline FROM media WHERE id = ?").get(id) as { tmdb_id: number; tagline: string };
  assert.deepEqual({ ...row() }, { tmdb_id: 1, tagline: "Go." });
  db.prepare("UPDATE media SET tmdb_id = NULL, tagline = NULL WHERE id = ?").run(id); // e.g. metadata reset
  await refreshMetadata(db, fakeFetcher);
  assert.equal(row().tagline, "Go."); // override wins over the failed automatic search
  await matchManually(db, fakeFetcher, id, null);
  assert.equal(row().tmdb_id, null);
  assert.equal(await matchManually(db, fakeFetcher, 99999, 1), undefined);
});

test("listMovies: filters, sorts, groups; facets", async () => {
  const { db } = await seeded();
  const titles = (q: Parameters<typeof listMovies>[1]) => listMovies(db, q).items.map((i) => i.title);
  assert.deepEqual(titles({}), ["Alpha", "Beta", "Delta", "Gamma"]); // A-Z
  assert.deepEqual(titles({ genre: "Action" }), ["Alpha", "Beta"]);
  assert.deepEqual(titles({ genre: 'x"; DROP' }), ["Alpha", "Beta", "Delta", "Gamma"]); // unsafe value ignored, not interpolated
  assert.deepEqual(titles({ decade: 2010 }), ["Delta", "Gamma"]);
  assert.deepEqual(titles({ minRating: 7 }), ["Alpha", "Gamma"]);
  assert.deepEqual(titles({ language: "fr" }), ["Beta"]);
  assert.deepEqual(titles({ certification: "PG-13" }), ["Alpha"]);
  assert.deepEqual(titles({ studio: "Black Bear" }), ["Alpha"]);
  assert.deepEqual(titles({ resolution: ["2160p"] }), ["Alpha"]);
  assert.deepEqual(titles({ resolution: ["1080p", "720p"] }), ["Beta", "Gamma"]);
  assert.deepEqual(titles({ sort: "popular" }), ["Gamma", "Alpha", "Beta", "Delta"]);
  assert.deepEqual(titles({ sort: "quality" }), ["Alpha", "Beta", "Gamma", "Delta"]);
  assert.deepEqual(titles({ sort: "newest" }), ["Alpha", "Beta", "Gamma", "Delta"]);
  assert.deepEqual(titles({ sort: "oldest" }).at(0), "Delta");
  assert.deepEqual(titles({ sort: "shuffle", seed: 7 }), titles({ sort: "shuffle", seed: 7 })); // stable per seed
  assert.equal(new Set(titles({ sort: "shuffle", seed: 7 })).size, 4);

  saveProgress(db, idOf(db, "Alpha"), 99, 100);
  assert.deepEqual(titles({ watched: "watched" }), ["Alpha"]);
  assert.deepEqual(titles({ watched: "unwatched" }), ["Beta", "Delta", "Gamma"]);

  const g = listMovies(db, { group: "genre" }).groups!;
  assert.deepEqual(g.map((x) => x.name), ["Action", "Comedy", "Other"]);
  assert.deepEqual(listMovies(db, { group: "decade" }).groups!.map((x) => x.name), ["2020s", "2010s"]);
  assert.deepEqual(listMovies(db, { group: "collection" }).groups!.map((x) => x.name), ["Alpha Collection", "Other"]);
  assert.deepEqual(listMovies(db, { group: "rating" }).groups!.map((x) => x.name), ["PG-13", "R", "Unrated"]);

  const f = movieFacets(db);
  assert.deepEqual(f.genres, ["Action", "Comedy", "Thriller"]);
  assert.deepEqual(f.decades, [2020, 2010]);
  assert.deepEqual(f.resolutions, ["2160p", "1080p", "720p"]);
  assert.deepEqual(f.studios, [{ name: "Black Bear", logo: "/bb.png" }]);
});

test("details: tracks, file info, markers, similar from library", async () => {
  const { db } = await seeded();
  const alpha = idOf(db, "Alpha");
  applyProbe(db, alpha, "video", parseProbe(PROBE));
  const d = details(db, alpha)!;
  assert.equal(d.resolution, "2160p");
  assert.equal(d.audio.length, 2);
  assert.equal(d.subtitles.length, 3);
  assert.deepEqual(d.markers.map((m) => m.kind), ["intro", "credits"]);
  assert.equal(d.meta?.crew[0].name, "D");
  assert.equal(d.file.container, "matroska");
  assert.deepEqual(d.similar.map((s) => s.title), ["Beta"]); // shares "Action"
  assert.equal(details(db, 9999), undefined);
});

test("similarTo", () => {
  const a = { id: 1, type: "movie", genres: ["A", "B"], collection: "C", year: 2000 };
  const pool = [
    { id: 2, type: "movie", genres: ["A"], year: 2001 },
    { id: 3, type: "movie", genres: [], collection: "C" },
    { id: 4, type: "movie", genres: ["Z"] },
    { id: 5, type: "episode", genres: ["A", "B"] },
    { id: 1, type: "movie", genres: ["A", "B"] },
  ];
  assert.deepEqual(similarTo(a, pool).map((x) => x.id), [3, 2]); // collection (5) > one shared genre + era (3); unrelated, other type and self excluded
});

test("shows and home", () => {
  const { db } = library(["Show.A.S01E01.mkv", "Show.A.S01E02.mkv", "Show.A.S02E01.mkv", "Film.2020.mkv", "x/Song.mp3"]);
  const e1 = idOf(db, "Show A", 1, 1);
  saveProgress(db, e1, 100, 100);
  const shows = listShows(db);
  assert.equal(shows.length, 1);
  assert.equal(shows[0].episodes, 3);
  assert.equal(shows[0].seasons, 2);
  assert.equal(shows[0].watched, 1);
  const sd = showDetail(db, shows[0].key as string)!;
  assert.deepEqual(sd.seasons.map((s) => [s.season, s.episodes.length]), [[1, 2], [2, 1]]);
  assert.equal(showDetail(db, "nope"), undefined);
  const h = home(db, tmpdir());
  assert.deepEqual([h.stats.movies, h.stats.shows, h.stats.music, h.stats.items], [1, 1, 1, 5]);
  assert.equal(h.recentlyAdded.filter((i) => i.type === "episode").length, 1); // one entry per show
  assert.ok(h.stats.disk && h.stats.disk.total > 0);
  assert.equal(h.continueWatching[0].nextUp, true);
});

test("home is per profile: another profile sees none of this profile's progress", () => {
  const { db } = library(["Film.2020.mkv", "Show.S01E01.mkv", "Show.S01E02.mkv"]);
  db.prepare("INSERT INTO profiles (id, name, created_at) VALUES (2, 'Other', 0)").run();
  saveProgress(db, idOf(db, "Film"), 30, 100, 10); // profile 1
  saveProgress(db, idOf(db, "Show", 1, 1), 99, 100, 20);
  const mine = home(db, tmpdir(), 1), other = home(db, tmpdir(), 2);
  assert.ok(mine.continueWatching.length && mine.history.length);
  assert.equal(other.continueWatching.length, 0);
  assert.equal(other.history.length, 0);
  assert.ok(other.movies.every((i) => !i.progress) && other.recentlyAdded.every((i) => !i.progress));
});

test("a private library is visible only to its owner profile", () => {
  const { root, db } = library(["Mine/Film.2020.mkv", "Open/Other.2019.mkv"]);
  initLibraries(db);
  db.prepare("INSERT INTO profiles (id, name, created_at) VALUES (2, 'Other', 0)").run();
  db.prepare("INSERT INTO libraries (name, path, owner_profile) VALUES ('Mine', ?, 1), ('Open', ?, NULL)").run(join(root, "Mine"), join(root, "Open"));
  const titles = (pid: number) => listMovies(db, {}, pid).items.map((m) => m.title).sort();
  assert.deepEqual(titles(1), ["Film", "Other"]);
  assert.deepEqual(titles(2), ["Other"]);
  assert.equal(playbackRow(db, idOf(db, "Film"), 2), undefined);
  assert.ok(playbackRow(db, idOf(db, "Film"), 1));
});

test("music: tags from probe, albums, track order", () => {
  const { db } = library(["a/02.mp3", "a/01.mp3", "b/x.flac"]);
  const tag = (file: string, artist: string, album: string, track: number, title: string) => {
    const id = (db.prepare("SELECT id FROM media WHERE path LIKE ?").get(`%${file}`) as { id: number }).id;
    applyProbe(db, id, "audio", parseProbe(JSON.stringify({ streams: [{ index: 0, codec_type: "audio", codec_name: "mp3" }], format: { format_name: "mp3", duration: "200", tags: { artist, album, track: `${track}/9`, title, date: "1999-05-01" } } })));
  };
  tag("02.mp3", "Band", "Record", 2, "Second");
  tag("01.mp3", "Band", "Record", 1, "First");
  const albums = listAlbums(db);
  assert.equal(albums.length, 2);
  const rec = albums.find((a) => a.album === "Record")!;
  assert.deepEqual([rec.tracks, rec.year, rec.duration], [2, 1999, 400]);
  assert.deepEqual(albumTracks(db, rec.key as string).map((t) => t.title), ["First", "Second"]);
  assert.equal(albumTracks(db, "no\u0001pe").length, 0);
});

test("becauseYouWatched: unwatched titles that share genres with a finished one", () => {
  const { db } = library(["Seed (2020).mkv", "A (2020).mkv", "B (2020).mkv", "C (2021).mkv", "D (2021).mkv", "Other (2020).mkv"]);
  const set = db.prepare("UPDATE media SET genres = ? WHERE title = ?");
  for (const t of ["Seed", "A", "B", "C", "D"]) set.run('["Action"]', t);
  set.run('["Drama"]', "Other");
  assert.deepEqual(becauseYouWatched(db), []); // nothing finished yet
  setWatched(db, idOf(db, "Seed"), true, 1000);
  setWatched(db, idOf(db, "D"), true, 2000); // already seen, must not be recommended
  const r = becauseYouWatched(db);
  assert.equal(r.length, 1);
  assert.equal(r[0].because, "D"); // latest finished title seeds the row
  assert.deepEqual(r[0].items.map((i) => i.title).sort(), ["A", "B", "C"]);
});

test("personTitles finds library titles by cast/crew name", async () => {
  const { db } = await seeded();
  assert.deepEqual(personTitles(db, "A").movies.map((m) => m.title), ["Alpha"]);
  assert.deepEqual(personTitles(db, "D").movies.map((m) => m.title), ["Alpha"]); // crew counts
  assert.equal(personTitles(db, "Nobody").movies.length, 0);
  assert.equal(personTitles(db, "50%_\\").movies.length, 0); // LIKE wildcards are literal
});

test("a title stays visible when its lowest-id copy is in a library hidden from the profile", () => {
  const { root, db } = library(["Mine/Film.2020.mkv", "Open/Film.2020.mkv"]);
  initLibraries(db);
  db.prepare("INSERT INTO profiles (id, name, created_at) VALUES (2, 'Other', 0)").run();
  db.prepare("INSERT INTO libraries (name, path, owner_profile) VALUES ('Mine', ?, 1), ('Open', ?, NULL)").run(join(root, "Mine"), join(root, "Open"));
  assert.equal(listMovies(db, {}, 1).items.length, 1);
  const seen = listMovies(db, {}, 2).items;
  assert.equal(seen.length, 1, "profile 2 still sees the film through the open copy");
  assert.ok(playbackRow(db, seen[0].id, 2));
});
