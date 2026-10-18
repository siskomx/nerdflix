// Audio CD -> FLAC files via cyanrip (error-corrected rip, MusicBrainz tags, cover art). Nothing here touches the server.
const { spawn } = require("node:child_process");
const { readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");

/** Pulls a track number and percentage out of one line of cyanrip output; either may be missing. */
function parseProgress(line) {
  const pct = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line), trk = /track\s+(\d+)/i.exec(line);
  return { percent: pct ? Math.min(100, Number(pct[1])) : undefined, track: trk ? Number(trk[1]) : undefined };
}

/** Newest sub-folder of `stage` (cyanrip makes one per album) and the .flac files in it. */
function collect(stage) {
  const dirs = readdirSync(stage).map((n) => join(stage, n)).filter((p) => statSync(p).isDirectory()).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!dirs.length) return null;
  const files = readdirSync(dirs[0]).filter((n) => /\.flac$/i.test(n)).sort();
  return files.length ? { dir: dirs[0], album: dirs[0].split(/[\\/]/).pop(), files: files.map((n) => join(dirs[0], n)) } : null;
}

function run(exe, args, cwd, onLine, spawnFn) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(exe, args, { cwd, windowsHide: true });
    const tail = []; let buf = "";
    const feed = (d) => { buf += d; const parts = buf.split(/[\r\n]+/); buf = parts.pop(); for (const l of parts) if (l.trim()) { tail.push(l); if (tail.length > 30) tail.shift(); onLine(l); } };
    child.stdout?.on("data", feed); child.stderr?.on("data", feed);
    child.on("error", (e) => reject(new Error("could not start cyanrip: " + e.message)));
    child.on("close", (code) => { if (buf.trim()) { tail.push(buf); onLine(buf); } code === 0 ? resolve(tail) : reject(Object.assign(new Error(friendly(tail)), { tail })); });
  });
}

/** A short human reason from cyanrip's last lines. */
function friendly(tail) {
  const t = tail.join("\n");
  if (/could not read TOC|no disc|unable to init cdio/i.test(t)) return "No audio disc could be read in that drive.";
  if (/musicbrainz|metadata/i.test(t)) return "No track names found for this disc.";
  return tail.filter((l) => /err|fail|unable|cannot/i.test(l)).slice(-2).join(" ") || "The rip failed.";
}

/**
 * Rips the disc in `drive` ("D:") into a new album folder inside `stage`. Tries MusicBrainz tags first; if the disc is unknown, rips again with generic
 * names (a missing name must not lose the rip). `eject` opens the tray when done. Resolves { dir, album, files }.
 */
async function ripCd({ exe, prefix = [], drive, stage, onLine = () => {}, eject = false, spawnFn = spawn }) {
  const base = [...prefix, "-d", drive, "-o", "flac", ...(eject ? ["-Q"] : [])];
  try { await run(exe, [...base, "-R", "1"], stage, onLine, spawnFn); }
  catch (e) {
    if (!/track names/.test(e.message)) throw e;
    onLine("Disc not found in MusicBrainz: ripping with generic names.");
    await run(exe, [...base, "-N", "-a", "album=Unknown Album:album_artist=Unknown Artist"], stage, onLine, spawnFn);
  }
  const got = collect(stage);
  if (!got) throw new Error("The rip finished but produced no FLAC files.");
  return got;
}

/** Upload names that stay unique in a flat library folder: "Album - 01 - Title.flac". */
const uploadName = (album, file) => `${album} - ${file.split(/[\\/]/).pop()}`.replace(/[\\/:*?"<>|]/g, "_");

module.exports = { ripCd, parseProgress, collect, uploadName };
