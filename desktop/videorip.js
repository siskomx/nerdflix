// DVD / Blu-ray -> MKV via makemkvcon (MakeMKV does the decryption; nothing is bundled here). Robot output: -r.
const { spawn } = require("node:child_process");
const { readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");

/** Splits "CODE:a,b,\"c, d\"" into [code, [fields]]; quoted fields keep their commas. */
function fields(line) {
  const i = line.indexOf(":");
  if (i < 0) return null;
  const out = [];
  const rest = line.slice(i + 1);
  for (const m of rest.matchAll(/(?:"((?:[^"\\]|\\.)*)"|([^,]*))(?:,|$)/g)) { out.push(m[1] ?? m[2]); if (m.index + m[0].length >= rest.length) break; }
  return [line.slice(0, i), out];
}

/** Percent from a PRGV line (current, total, max); other lines give undefined. */
function parseProgress(line) {
  if (!line.startsWith("PRGV:")) return undefined;
  const [, total, max] = line.slice(5).split(",").map(Number);
  return max ? Math.min(100, (total / max) * 100) : undefined;
}

/** The human text of a MSG / PRGT line, or the raw line. */
function textOf(line) { const f = line.startsWith("MSG:") || line.startsWith("PRGT:") ? fields(line) : null; return f && f[1][line.startsWith("MSG:") ? 3 : 2] || line; }

function run(exe, args, cwd, onLine, spawnFn) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(exe, args, { cwd, windowsHide: true });
    const lines = []; let buf = "";
    const feed = (d) => { buf += d; const parts = buf.split(/\r?\n/); buf = parts.pop(); for (const l of parts) if (l.trim()) { lines.push(l); onLine(l); } };
    child.stdout?.on("data", feed); child.stderr?.on("data", feed);
    child.on("error", (e) => reject(new Error("could not start MakeMKV: " + e.message)));
    child.on("close", (code) => { if (buf.trim()) { lines.push(buf); onLine(buf); } code === 0 ? resolve(lines) : reject(Object.assign(new Error(friendly(lines)), { lines })); });
  });
}

function friendly(lines) {
  const msgs = lines.filter((l) => l.startsWith("MSG:")).map(textOf);
  const bad = msgs.filter((t) => /fail|error|can't|cannot|unable|evaluation|expired|key/i.test(t));
  return (bad.length ? bad : msgs).slice(-2).join(" ") || "The rip failed.";
}

/** { index, name } of the MakeMKV drive whose device is `drive` ("D:") and which holds a disc, else null. */
async function findDrive(exe, prefix, drive, spawnFn = spawn) {
  const lines = await run(exe, [...prefix, "-r", "info", "disc:9999"], undefined, () => {}, spawnFn);
  for (const l of lines) {
    if (!l.startsWith("DRV:")) continue;
    const f = fields(l)[1];
    if (f[6] && f[6].toUpperCase().replace(/[\\/]$/, "") === drive.toUpperCase() && Number(f[1]) === 2) return { index: Number(f[0]), name: f[5] || "" };
  }
  return null;
}

/** "THE_MOVIE_2020" -> "The Movie 2020". */
const prettyName = (s) => (s || "Disc").replace(/[_.]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()).replace(/[\\/:*?"<>|]/g, "_");

/** Titles on the disc: { name, titles: [{ id, secs, bytes }] } from MakeMKV's TINFO lines (code 9 = duration, 11 = size in bytes). */
async function scanDisc(exe, prefix, drive, spawnFn = spawn) {
  const d = await findDrive(exe, prefix, drive, spawnFn);
  if (!d) throw new Error("MakeMKV could not read a disc in that drive.");
  const lines = await run(exe, [...prefix, "-r", "info", `disc:${d.index}`], undefined, () => {}, spawnFn), t = new Map();
  for (const l of lines) {
    if (!l.startsWith("TINFO:")) continue;
    const [, f] = fields(l), id = Number(f[0]), cur = t.get(id) ?? { id, secs: 0, bytes: 0 };
    if (f[1] === "9") cur.secs = f[3].split(":").reduce((n, x) => n * 60 + Number(x), 0);
    if (f[1] === "11") cur.bytes = Number(f[3]);
    t.set(id, cur);
  }
  return { index: d.index, name: prettyName(d.name), titles: [...t.values()].sort((a, b) => a.id - b.id) };
}

/** Rips the chosen title ids one by one into `stage`; resolves [{ id, file }] in the order given. */
async function ripTitles({ exe, prefix = [], index, ids, stage, onLine = () => {}, onTitle = () => {}, spawnFn = spawn }) {
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    onTitle(i, ids.length);
    const before = new Set(readdirSync(stage));
    await run(exe, [...prefix, "-r", "--progress=-same", "mkv", `disc:${index}`, String(ids[i]), stage], stage, onLine, spawnFn);
    const file = readdirSync(stage).find((n) => !before.has(n) && /\.mkv$/i.test(n));
    if (!file) throw new Error(`Title ${ids[i]} produced no video.`);
    out.push({ id: ids[i], file: join(stage, file) });
  }
  return out;
}

/** Upload names: one title -> "Name.mkv"; several -> "Name - S01E01.mkv", numbered from `first`. */
const uploadNames = (name, n, season = 1, first = 1) => Array.from({ length: n }, (_, i) =>
  n === 1 ? `${name}.mkv` : `${name} - S${String(season).padStart(2, "0")}E${String(first + i).padStart(2, "0")}.mkv`);

module.exports = { scanDisc, ripTitles, uploadNames, findDrive, parseProgress, textOf, prettyName, fields };
