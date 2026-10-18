import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { planRename } from "./logic/rename.js";
import { applyRename, renamePreview } from "./rename.js";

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
});
