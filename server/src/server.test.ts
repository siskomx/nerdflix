import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, scan, search, nextFor } from "./library.js";
import { createAuth } from "./auth.js";
import { chaptersToMarkers, parseFfprobeChapters } from "./logic/markers.js";
import { pickBest } from "./logic/tmdb.js";

test("pairing: code + secret, approve, token handed over once", () => {
  let t = 1_000_000;
  const auth = createAuth(openDb(":memory:"), "ADMIN", () => t);
  const { code, pollSecret } = auth.startPairing("Living room TV");
  assert.match(code, /^\d{6}$/);
  assert.deepEqual(auth.poll(code, pollSecret), { status: "pending" });
  assert.deepEqual(auth.poll(code, "wrong"), { status: "expired" }); // code alone is not enough
  assert.deepEqual(auth.approve(code), { name: "Living room TV" });
  assert.equal(auth.approve(code), undefined); // cannot approve twice
  const r = auth.poll(code, pollSecret);
  assert.equal(r.status, "approved");
  const token = (r as { token: string }).token;
  assert.deepEqual(auth.poll(code, pollSecret), { status: "expired" }); // collected once
  assert.equal(auth.authenticate(token)?.kind, "device");
  assert.equal(auth.authenticate("ADMIN")?.kind, "admin");
  assert.equal(auth.authenticate("nope"), undefined);
  assert.equal(auth.authenticate(undefined), undefined);
});

test("pairing: expiry, cap, revoke", () => {
  let t = 0;
  const auth = createAuth(openDb(":memory:"), "A", () => t);
  const p = auth.startPairing("x");
  t += 5 * 60_000 + 1;
  assert.deepEqual(auth.poll(p.code, p.pollSecret), { status: "expired" });
  assert.equal(auth.approve(p.code), undefined);
  for (let i = 0; i < 20; i++) auth.startPairing("d");
  assert.throws(() => auth.startPairing("one too many"));

  t += 10 * 60_000;
  const q = auth.startPairing("tv");
  auth.approve(q.code);
  const token = (auth.poll(q.code, q.pollSecret) as { token: string }).token;
  const id = (auth.authenticate(token) as { id: number }).id;
  assert.ok(auth.revoke(id));
  assert.equal(auth.authenticate(token), undefined);
});

test("tokens are stored hashed", () => {
  const db = openDb(":memory:");
  const auth = createAuth(db, "A");
  const p = auth.startPairing("tv");
  auth.approve(p.code);
  const token = (auth.poll(p.code, p.pollSecret) as { token: string }).token;
  const rows = db.prepare("SELECT token_hash FROM devices").all() as { token_hash: string }[];
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, token);
  assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
});

test("signed stream urls", () => {
  let t = 1_000_000_000;
  const auth = createAuth(openDb(":memory:"), "A", () => t);
  const { exp, sig } = auth.signStream(7, 60);
  assert.ok(auth.verifyStream(7, exp, sig));
  assert.ok(!auth.verifyStream(8, exp, sig)); // bound to the media id
  assert.ok(!auth.verifyStream(7, exp + 1, sig)); // bound to expiry
  assert.ok(!auth.verifyStream(7, exp, sig.slice(1) + "x"));
  t += 61_000;
  assert.ok(!auth.verifyStream(7, exp, sig)); // expired
  assert.ok(!auth.verifyStream(7, NaN, sig));
});

function libraryWith(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), "hmp-"));
  for (const n of names) {
    mkdirSync(join(root, ...n.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(root, n), "x");
  }
  const db = openDb(":memory:");
  assert.equal(scan(root, db), names.length);
  return db;
}

test("scan stores parsed fields", () => {
  const db = libraryWith(["The.Matrix.1999.1080p.mkv", "Show.S01E02.mkv"]);
  const row = db.prepare("SELECT title, year, season, episode, show_key FROM media WHERE title = 'Show'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { title: "Show", year: null, season: 1, episode: 2, show_key: "show" });
  const m = db.prepare("SELECT year FROM media WHERE title = 'The Matrix'").get() as { year: number };
  assert.equal(m.year, 1999);
});

test("search: trigram substring, fuzzy typo fallback, short query", () => {
  const db = libraryWith(["The.Matrix.1999.mkv", "Star.Wars.1977.mkv", "Alien.1979.mkv"]);
  assert.deepEqual(search("matri", db).map((r) => r.title), ["The Matrix"]);
  assert.deepEqual(search("The Matrix", db).map((r) => r.title), ["The Matrix"]); // article folded
  assert.deepEqual(search("star wrs", db).map((r) => r.title), ["Star Wars"]); // typo -> fuzzy
  assert.deepEqual(search("zzzzzz", db), []);
  assert.deepEqual(search("  ", db), []);
  assert.deepEqual(search('"; DROP TABLE media; --', db), []); // query is quoted, not interpolated
  assert.equal((db.prepare("SELECT count(*) c FROM media").get() as { c: number }).c, 3);
});

test("nextFor crosses seasons, stops at the end, ignores movies", () => {
  const db = libraryWith(["Show.S01E01.mkv", "Show.S01E02.mkv", "Show.S02E01.mkv", "Other.S01E01.mkv", "Film.2001.mkv"]);
  const id = (t: string, s: number, e: number) =>
    (db.prepare("SELECT id FROM media WHERE title = ? AND season = ? AND episode = ?").get(t, s, e) as { id: number }).id;
  assert.equal(nextFor(id("Show", 1, 1), db)?.episode, 2);
  assert.equal(nextFor(id("Show", 1, 2), db)?.season, 2);
  assert.equal(nextFor(id("Show", 2, 1), db), undefined);
  assert.equal(nextFor(id("Other", 1, 1), db), undefined); // different show not mixed in
  const film = (db.prepare("SELECT id FROM media WHERE title = 'Film'").get() as { id: number }).id;
  assert.equal(nextFor(film, db), undefined);
});

test("chapter titles become markers", () => {
  const ch = parseFfprobeChapters(JSON.stringify({ chapters: [
    { start_time: "0.000", end_time: "5.0", tags: { title: "Cold Open" } },
    { start_time: "5.0", end_time: "95.5", tags: { title: "Opening" } },
    { start_time: "1300", end_time: "1400", tags: { title: "End Credits" } },
    { start_time: "x", end_time: "y" },
  ] }));
  assert.equal(ch.length, 3); // malformed chapter dropped
  assert.deepEqual(chaptersToMarkers(ch), [{ kind: "intro", start: 5, end: 95.5 }, { kind: "credits", start: 1300, end: 1400 }]);
  assert.deepEqual(chaptersToMarkers([{ title: "Chapter 1", start: 0, end: 10 }]), []);
  assert.deepEqual(parseFfprobeChapters("{}"), []);
});

test("tmdb pickBest: confident match only, year breaks ties", () => {
  const rs = [
    { id: 1, title: "The Matrix Reloaded", release_date: "2003-05-15" },
    { id: 2, title: "The Matrix", release_date: "1999-03-31" },
    { id: 3, title: "Matrix", release_date: "1993-01-01" },
  ];
  assert.equal(pickBest(rs, "The Matrix", 1999)?.id, 2);
  assert.equal(pickBest(rs, "Totally Different Film"), undefined);
  assert.equal(pickBest([{ id: 9, name: "Some Show", first_air_date: "2010-01-01" }], "Some Show")?.id, 9);
  assert.equal(pickBest([], "x"), undefined);
});
