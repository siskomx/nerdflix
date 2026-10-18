import { it } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./library.js";
import { initBooks } from "./books.js";
import { exportState, importState } from "./backup.js";

const devices = (d: ReturnType<typeof openDb>) => { initBooks(d); d.exec("CREATE TABLE IF NOT EXISTS devices (id INTEGER PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER, profile_id INTEGER NOT NULL DEFAULT 1)"); };

it("backup keeps a kids device on its kids profile after restore", () => {
  const a = openDb(":memory:"); devices(a);
  const kid = Number(a.prepare("INSERT INTO profiles (name, kids, max_rating, created_at) VALUES ('Kid', 1, 'PG', 1)").run().lastInsertRowid);
  a.prepare("INSERT INTO devices (name, token_hash, created_at, profile_id) VALUES ('tv', 'h1', 1, ?)").run(kid);
  a.prepare("INSERT INTO channels (number, name, source, epoch) VALUES (1, 'Cartoons', '{\"type\":\"movies\"}', 5)").run();
  const b = openDb(":memory:"); devices(b);
  const r = importState(b, JSON.parse(JSON.stringify(exportState(a)))) as Record<string, number>;
  assert.equal(r.profiles, 1);
  assert.equal(r.channels, 1);
  assert.equal((b.prepare("SELECT name FROM channels").get() as { name: string }).name, "Cartoons");
  const row = b.prepare("SELECT p.name, p.kids FROM devices d JOIN profiles p ON p.id = d.profile_id WHERE d.token_hash = 'h1'").get() as { name: string; kids: number };
  assert.deepEqual({ ...row }, { name: "Kid", kids: 1 });
});

it("backup carries book progress and live providers (without credentials)", () => {
  const a = openDb(":memory:"), b = openDb(":memory:"); devices(a); devices(b);
  for (const d of [a, b]) d.prepare("INSERT INTO books (path, title, format, size, added_at) VALUES ('/b/x.epub', 'X', 'epub', 1, 1)").run();
  a.prepare("INSERT INTO book_progress (profile_id, book_id, loc, pct, updated) VALUES (1, 1, 'loc1', 0.4, 9)").run();
  a.prepare("INSERT INTO live_sources (type, name, url, username, password) VALUES ('xtream', 'IPTV', 'http://p.example', 'user', 'secretpw')").run();
  const out = JSON.parse(JSON.stringify(exportState(a)));
  assert.ok(!JSON.stringify(out).includes("secretpw"));
  const r = importState(b, out) as Record<string, number>;
  assert.equal(r.bookProgress, 1); assert.equal(r.liveSources, 1);
  assert.equal((b.prepare("SELECT pct FROM book_progress").get() as { pct: number }).pct, 0.4);
  const s = b.prepare("SELECT username FROM live_sources").get() as { username: string | null };
  assert.equal(s.username, null);
  assert.equal((importState(b, out) as Record<string, number>).liveSources, 0); // not duplicated
});
