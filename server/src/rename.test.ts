import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { planRename } from "./logic/rename.js";
import { applyRename, renamePreview } from "./rename.js";
import { buildApp } from "./app.js";
import { HlsManager } from "./hls.js";

describe("rename after match", () => {
  it("names movies and episodes, strips illegal characters and flags clashes", () => {
    const p = join("/m", "x");
    assert.deepEqual(planRename([{ id: 1, path: join("/m", "film.2020.1080p.mkv"), season: null, episode: null }], "Mike: The Film?", 2020).map((s) => s.to), [join("/m", "Mike The Film (2020).mkv")]);
    assert.equal(planRename([{ id: 1, path: join("/m", "a.s01e02.mkv"), season: 1, episode: 2 }], "Show", 2001)[0].to, join("/m", "Show - S01E02.mkv"));
    assert.deepEqual(planRename([{ id: 1, path: join("/m", "Film (2020).mkv"), season: null, episode: null }], "Film", 2020), []);
    const two = planRename([{ id: 1, path: join("/m", "a.mkv"), season: null, episode: null }, { id: 2, path: join("/m", "b.mkv"), season: null, episode: null }], "Film", 2020);
    assert.ok(two.every((s) => s.conflict));
    assert.deepEqual(planRename([{ id: 1, path: p, season: null, episode: null }], "???", 2020), []);
  });

  it("renames the file and its subtitle, updates the row, and skips clashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmp-ren-"));
    const d = openDb(":memory:");
    writeFileSync(join(dir, "film.2020.mkv"), "x"); writeFileSync(join(dir, "film.2020.en.srt"), "s");
    d.prepare("INSERT INTO media (path, title, kind, size, year, show_key, added_at) VALUES (?, 'film', 'video', 1, 2020, 'film', 1)").run(join(dir, "film.2020.mkv"));
    const steps = renamePreview(d, 1, "The Film", 2020)!;
    assert.equal(steps[0].problem, undefined);
    assert.deepEqual(applyRename(d, steps), { renamed: 1, skipped: [] });
    assert.ok(existsSync(join(dir, "The Film (2020).mkv")) && existsSync(join(dir, "The Film (2020).en.srt")) && !existsSync(join(dir, "film.2020.mkv")));
    assert.equal((d.prepare("SELECT path FROM media WHERE id = 1").get() as { path: string }).path, join(dir, "The Film (2020).mkv"));
    writeFileSync(join(dir, "Other (2020).mkv"), "y");
    assert.equal(renamePreview(d, 1, "Other", 2020)![0].problem, "exists");
  });

  it("retains catalog siblings and restores the source when an applied rename cannot update the database", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hmp-rename-route-"));
    const media = join(dir, "media"), web = join(dir, "web");
    mkdirSync(media);
    mkdirSync(web);
    const db = openDb(":memory:");
    const hls = new HlsManager({ baseDir: join(dir, "hls"), encoder: "libx264" });
    const { app } = await buildApp({ db, hls, webDir: web, mediaRoot: media, dataDir: dir, adminToken: "fixture-admin",
      tmdb: { search: async () => [], details: async () => ({ id: 12, title: "The Film", release_date: "2020-02-01" }) },
    });
    t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });

    const source = join(media, "film.2020.mkv"), target = join(media, "The Film (2020).mkv");
    const sibling = join(media, "film.2020.extra.mkv");
    const subtitle = join(media, "film.2020.en.srt"), targetSubtitle = join(media, "The Film (2020).en.srt");
    const blockedSubtitle = join(media, "film.2020.fr.srt"), existingSubtitle = join(media, "The Film (2020).fr.srt");
    for (const [file, contents] of [[source, "movie"], [sibling, "other movie"], [subtitle, "english"],
      [blockedSubtitle, "french"], [existingSubtitle, "existing subtitle"]]) writeFileSync(file, contents);
    const add = db.prepare("INSERT INTO media (path,title,kind,size,year,show_key,added_at) VALUES (?, ?, 'video', 5, 2020, ?, 1)");
    add.run(source, "film", "film");
    add.run(sibling, "extra", "extra");
    const catalogPath = (id: number) => (db.prepare("SELECT path FROM media WHERE id=?").get(id) as { path: string }).path;
    const rename = (prefix: string, apply: boolean | string) => app.inject({ method: "POST", url: prefix + "/media/1/rename",
      headers: { authorization: "Bearer fixture-admin" }, payload: { tmdbId: 12, apply },
    });

    const preview = await rename("/api", false);
    assert.equal(preview.statusCode, 200);
    assert.deepEqual(preview.json(), { steps: [{ id: 1, from: source, to: target }] });
    const nonBoolean = await rename("/api/v1", "false");
    assert.equal(nonBoolean.statusCode, 200);
    assert.deepEqual(nonBoolean.json(), preview.json());
    assert.ok(existsSync(source));
    assert.ok(!existsSync(target));
    db.exec("CREATE TRIGGER fixture_rename_failure BEFORE UPDATE OF path ON media BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END");
    const failed = await rename("/api/v1", true);
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.json().renamed, 0);
    assert.equal(failed.json().skipped[0].id, 1);
    assert.equal(catalogPath(1), source);
    assert.equal(readFileSync(source, "utf8"), "movie");
    assert.ok(!existsSync(target));
    assert.equal(readFileSync(subtitle, "utf8"), "english");
    db.exec("DROP TRIGGER fixture_rename_failure");

    const parked = join(dir, "unavailable.mkv");
    renameSync(source, parked);
    const missing = await rename("/api", true);
    assert.equal(missing.statusCode, 200);
    assert.equal(missing.json().renamed, 0);
    assert.equal(missing.json().skipped[0].id, 1);
    assert.equal(catalogPath(1), source);
    assert.ok(!existsSync(target));
    assert.equal(readFileSync(subtitle, "utf8"), "english");
    renameSync(parked, source);

    const applied = await rename("/api/v1", true);
    assert.equal(applied.statusCode, 200);
    assert.deepEqual(applied.json(), { renamed: 1, skipped: [] });
    assert.equal(catalogPath(1), target);
    assert.equal(catalogPath(2), sibling);
    assert.equal(readFileSync(target, "utf8"), "movie");
    assert.equal(readFileSync(sibling, "utf8"), "other movie");
    assert.equal(readFileSync(targetSubtitle, "utf8"), "english");
    assert.equal(readFileSync(blockedSubtitle, "utf8"), "french");
    assert.equal(readFileSync(existingSubtitle, "utf8"), "existing subtitle");
    assert.ok(!existsSync(source) && !existsSync(subtitle));
  });
});
