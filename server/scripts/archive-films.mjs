#!/usr/bin/env node
// Download Spanish-language feature films from the Internet Archive into a library folder, licensed items only.
// Usage: node server/scripts/archive-films.mjs <dest dir> [--limit 10] [--max-gb 2] [--license pd|cc] [--before 1960] [--query "extra terms"] [--dry-run]
//   The license tag is set by the uploader and is often wrong on post-war films, so --before (default 1960, release year from metadata) is the real safety net.
//   --license pd (default) keeps public-domain items; cc also keeps Creative Commons ones (check the terms, NC is fine for private use only).
// Saves "<Title> (<Year>).mp4", so the library scan picks them up as movies. Re-runs skip files that exist.
// ponytail: sequential downloads, no resume (a half file is deleted); add Range requests if big files keep dying.
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf("--" + n); return i < 0 ? d : args[i + 1]; };
const dest = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!dest) { console.error('usage: archive-films.mjs <dest dir> [--limit 10] [--max-gb 2] [--license pd|cc] [--before 1960] [--query "..."] [--dry-run]'); process.exit(1); }
const limit = Number(flag("limit", 10)), maxBytes = Number(flag("max-gb", 2)) * 1e9, dry = args.includes("--dry-run");
const before = Number(flag("before", 1960));
const okLicense = flag("license", "pd") === "cc" ? /publicdomain|creativecommons\.org/i : /publicdomain/i;
const UA = { "user-agent": "homemediaplayer-archive-import" };

const json = (u) => fetch(u, { headers: UA }).then((r) => { if (!r.ok) throw new Error(r.status + " " + u); return r.json(); });
const safe = (s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);

const q = `language:spa AND mediatype:movies AND collection:feature_films AND licenseurl:* ${flag("query", "")}`;
let got = 0;
for (let page = 1; got < limit; page++) {
  const s = await json(`https://archive.org/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier&sort[]=downloads+desc&rows=50&page=${page}&output=json`);
  const docs = s.response.docs;
  if (!docs.length) break;
  for (const { identifier: id } of docs) {
    if (got >= limit) break;
    const m = await json(`https://archive.org/metadata/${id}`).catch(() => null);
    const lic = m?.metadata?.licenseurl;
    if (!lic || !okLicense.test(lic)) continue;
    // Largest original mp4 under the size cap; derivative "512Kb MPEG4" copies are lower quality, so only used if nothing else.
    const mp4 = (m.files ?? []).filter((f) => /\.mp4$/i.test(f.name) && Number(f.size) <= maxBytes).sort((a, b) => (a.source === "original" ? 0 : 1) - (b.source === "original" ? 0 : 1) || Number(b.size) - Number(a.size))[0];
    if (!mp4) continue;
    const t = String(m.metadata.title ?? id);
    const year = String(m.metadata.date ?? m.metadata.year ?? "").match(/\d{4}/)?.[0] ?? t.match(/\b(?:19|20)\d\d\b/)?.[0];
    if (!year || Number(year) >= before) continue;
    const title = safe(t.replace(/[\s(\[]*\b(?:1[89]|20)\d\d\b.*$/, "")) || id; // cut "(1931) cast list..." tails
    const file = join(dest, `${title}${year ? ` (${year})` : ""}.mp4`);
    if (existsSync(file)) { console.log("have   " + file); continue; }
    console.log(`${dry ? "would  " : "get    "}${file}  ${(Number(mp4.size) / 1e6).toFixed(0)} MB  ${lic}`);
    got++;
    if (dry) continue;
    mkdirSync(dest, { recursive: true });
    const r = await fetch(`https://archive.org/download/${id}/${encodeURIComponent(mp4.name)}`, { headers: UA });
    if (!r.ok) { console.error("  failed " + r.status); got--; continue; }
    const part = file + ".part";
    try { await pipeline(Readable.fromWeb(r.body), createWriteStream(part)); renameSync(part, file); }
    catch (e) { console.error("  failed " + e.message); try { unlinkSync(part); } catch {} got--; }
  }
}
console.log(`done: ${got} ${dry ? "would be fetched" : "downloaded"}`);
