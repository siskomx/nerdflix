import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { initBooks } from "./books.js";
import { initPhotos } from "./photos.js";
import { initComics } from "./comics.js";
import { initGames } from "./games.js";
import { addLibrary, initLibraries } from "./libraries.js";
import { listMovies } from "./media.js";
import { scanAsync } from "./scan.js";

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "hmp-scan-"));
  mkdirSync(join(root, "Movies"));
  writeFileSync(join(root, "Movies", "Film.2020.mkv"), "x");
  const d = openDb(join(root, "lib.db")); initBooks(d); initPhotos(d); initComics(d); initGames(d); initLibraries(d);
  addLibrary(d, root, { path: "Movies", categoryId: null });
  return { root, d };
};

describe("scanAsync (worker thread)", () => {
  it("scans on a worker connection, the main connection sees the rows, concurrent calls share one scan", async () => {
    const { root, d } = setup();
    const [a, b] = [scanAsync(d, root), scanAsync(d, root)];
    assert.equal(a, b);
    assert.equal((await a).scanned, 1);
    assert.deepEqual(listMovies(d, {}).items.map((i) => i.title), ["Film"]);
    assert.equal((await scanAsync(d, root)).scanned, 1); // the next call starts a fresh scan
  });

  it("rejects with the scan's error when every library is offline", async () => {
    const { root, d } = setup();
    rmSync(join(root, "Movies"), { recursive: true });
    await assert.rejects(scanAsync(d, root));
  });

  it("runs inline for an in-memory database", async () => {
    const root = mkdtempSync(join(tmpdir(), "hmp-scan-"));
    const d = openDb(":memory:"); initBooks(d); initPhotos(d); initComics(d); initGames(d); initLibraries(d);
    writeFileSync(join(root, "a.2020.mkv"), "x");
    assert.equal((await scanAsync(d, root)).scanned, 1);
  });
});
