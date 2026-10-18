// Update check against our own server: it hands out the newest Windows installer (deploy/publish-desktop.sh).
const { createWriteStream, readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const newer = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

/** { version } when the server has a newer installer than `current`, else null (also null when nothing is published or the server is down). */
async function check(base, token, current, f = fetch) {
  try {
    const r = await f(new URL("/api/app/desktop", base), { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const { version, sha256 } = await r.json();
    return version && sha256 && newer(version, current) ? { version, sha256 } : null;
  } catch { return null; }
}

/** The installer is run as the user, so only fetch it over https (or loopback) and only run it if it matches the published SHA-256. */
const safeBase = (base) => { const u = new URL(base); return u.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname); };

async function download(base, token, dest, sha256, f = fetch) {
  if (!safeBase(base)) throw new Error("updates are only fetched over https; use the https server address");
  const r = await f(new URL("/api/app/desktop.exe", base), { headers: { authorization: "Bearer " + token } });
  if (!r.ok) throw new Error("download failed: " + r.status);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(dest));
  if (createHash("sha256").update(readFileSync(dest)).digest("hex") !== String(sha256).toLowerCase()) throw new Error("installer checksum mismatch");
}

module.exports = { check, download, newer };
