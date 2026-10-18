import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./library.js";
import { initBooks, listBooks } from "./books.js";
import { initPhotos } from "./photos.js";
import { initComics } from "./comics.js";
import { initGames } from "./games.js";
import { addCategory, addLibrary, browse, deleteCategory, deleteLibrary, initLibraries, listCategories, listLibraries, scanAll } from "./libraries.js";
import { listAlbums, listMovies } from "./media.js";

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "hmp-lib-"));
  for (const d of ["Movies", "Music", "Books", "Movies2"]) mkdirSync(join(root, d));
  writeFileSync(join(root, "Movies", "Film.2020.mkv"), "x");
  writeFileSync(join(root, "Movies2", "Other.2019.mkv"), "x");
  writeFileSync(join(root, "Music", "song.mp3"), "x");
  writeFileSync(join(root, "Books", "tale.pdf"), "x");
  const d = openDb(":memory:"); initBooks(d); initPhotos(d); initComics(d); initGames(d); initLibraries(d);
  return { root, d };
};

describe("categories + libraries", () => {
  it("seeds basic categories once and lets users add and delete their own", () => {
    const { d } = setup();
    assert.deepEqual(listCategories(d).map((c) => c.name), ["Movies", "TV Shows", "Anime", "Documentaries", "Music", "Books"]);
    initLibraries(d);
    assert.equal(listCategories(d).length, 6);
    const c = addCategory(d, "Kung Fu", "video");
    assert.ok(typeof c !== "string");
    assert.equal(addCategory(d, "kung fu", "video"), "a category with that name exists");
    assert.match(String(addCategory(d, "x", "emulators")), /type/);
    assert.equal(deleteCategory(d, (c as { id: number }).id), true);
    const movies = listCategories(d).find((x) => x.name === "Movies")!;
    deleteCategory(d, movies.id);
    initLibraries(d);
    assert.equal(listCategories(d).some((x) => x.name === "Movies"), false); // a deleted basic category stays deleted
  });

  it("only accepts folders inside the media root", async () => {
    const { root, d } = setup();
    assert.equal(typeof addLibrary(d, root, { path: join(root, "..") }), "string");
    assert.equal(typeof addLibrary(d, root, { path: join(root, "nope") }), "string");
    assert.equal(typeof addLibrary(d, root, { path: join(root, "Movies"), categoryId: 999 }), "string");
    assert.ok(typeof addLibrary(d, root, { path: "Movies" }) !== "string"); // relative to the root
    assert.equal(addLibrary(d, root, { path: join(root, "Movies") }), "that folder is already a library");
    assert.deepEqual((await browse([root], undefined))!.dirs, ["Books", "Movies", "Movies2", "Music"]);
    assert.equal(await browse([root], join(root, "..")), undefined);
  });

  it("scans each library by its category type and filters lists by category", () => {
    const { root, d } = setup();
    const cat = (n: string) => listCategories(d).find((c) => c.name === n)!.id;
    addLibrary(d, root, { path: "Movies", categoryId: cat("Movies") });
    addLibrary(d, root, { path: "Movies2", categoryId: cat("Anime") });
    addLibrary(d, root, { path: "Music", categoryId: cat("Music") });
    addLibrary(d, root, { path: "Books", categoryId: cat("Books") });
    assert.deepEqual(scanAll(d, root), { scanned: 3, books: 1, photos: 0, comics: 0, games: 0, offline: [] });
    assert.equal(listMovies(d, {}).items.length, 2);
    assert.deepEqual(listMovies(d, { cat: cat("Movies") }).items.map((i) => i.title), ["Film"]);
    assert.deepEqual(listMovies(d, { cat: cat("Anime") }).items.map((i) => i.title), ["Other"]);
    assert.equal(listAlbums(d, 1, cat("Music")).length, 1);
    assert.equal(listAlbums(d, 1, cat("Movies")).length, 0);
    assert.equal(listBooks(d, 1, cat("Books")).length, 1);
    assert.equal(listBooks(d, 1, cat("Movies")).length, 0);
  });

  it("removing a library hides only its files; a sibling with the same prefix is untouched", () => {
    const { root, d } = setup();
    addLibrary(d, root, { path: "Movies" }); addLibrary(d, root, { path: "Movies2" });
    scanAll(d, root);
    const lib = listLibraries(d).find((l) => l.path.endsWith("Movies"))!;
    assert.equal(deleteLibrary(d, lib.id), true);
    assert.deepEqual(listMovies(d, {}).items.map((i) => i.title), ["Other"]);
  });

  it("with no libraries the media root becomes the first one", () => {
    const { root, d } = setup();
    assert.equal(scanAll(d, root).scanned, 3);
    assert.equal(listLibraries(d).length, 1);
    assert.equal(listMovies(d, {}).items.length, 2);
  });
});

describe("category table migration", () => {
  it("rebuilds an old categories table so photo types are allowed, keeping libraries attached", () => {
    const d = openDb(":memory:");
    d.exec(`CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, type TEXT NOT NULL CHECK (type IN ('video','audio','books')));
      CREATE TABLE libraries (id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL);
      INSERT INTO categories VALUES (7, 'Mine', 'video'); INSERT INTO libraries VALUES (1, 'L', '/x', 7);
      INSERT INTO settings (k, v) VALUES ('categories_seeded', '1');`);
    initLibraries(d);
    assert.equal((d.prepare("SELECT category_id c FROM libraries").get() as { c: number }).c, 7);
    assert.ok(typeof addCategory(d, "Pics", "photos") !== "string");
    initLibraries(d); // second start: nothing to rebuild
    assert.equal(listCategories(d).length, 2);
  });
});
