import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "./library.js";
import { historyItems, saveProgress, setWatchlist, watchlistItems } from "./media.js";

test("pre-profile database keeps its history and watchlist on the admin profile", () => {
  const f = `${process.env.TEMP ?? "."}/hmp-legacy-${process.pid}.db`;
  const old = new DatabaseSync(f);
  old.exec(`CREATE TABLE media (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL);
    INSERT INTO media VALUES (1, '/a.mkv', 'A', 'video', 1);
    CREATE TABLE progress (media_id INTEGER PRIMARY KEY REFERENCES media(id), pos REAL NOT NULL, duration REAL NOT NULL, watched INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);
    CREATE TABLE watchlist (media_id INTEGER PRIMARY KEY REFERENCES media(id), added INTEGER NOT NULL);
    INSERT INTO progress VALUES (1, 30, 100, 0, 5); INSERT INTO watchlist VALUES (1, 6);`);
  old.close();
  const db = openDb(f);
  assert.equal(historyItems(db, 10, 1).length, 1);
  assert.equal(watchlistItems(db, 1).length, 1);
  assert.equal(db.prepare("SELECT count(*) c FROM sqlite_master WHERE name LIKE '%_old'").get()!.c, 0);
  db.close();
});

test("progress and watchlist are per profile", () => {
  const db = openDb(":memory:");
  db.exec("INSERT INTO media (id, path, title, kind, size, duration) VALUES (1, '/a.mkv', 'A', 'video', 1, 100); INSERT INTO profiles (id, name, created_at) VALUES (2, 'Kid', 0)");
  saveProgress(db, 1, 40, 100, 1, 2);
  setWatchlist(db, 1, true, 1, 2);
  assert.equal(historyItems(db, 10, 2).length, 1);
  assert.equal(historyItems(db, 10, 1).length, 0);
  assert.equal(watchlistItems(db, 1).length, 0);
  assert.equal(watchlistItems(db, 2).length, 1);
});
