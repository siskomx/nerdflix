#!/usr/bin/env node
// Build an M3U radio list from an fmstream.org search, for use as an "m3u" Live source (Settings > Live TV).
// Usage: node server/scripts/fmstream-m3u.mjs puebla > puebla-radio.m3u
// Uses fmstream's own page/endpoint (no API key); keep the volume low and respect their terms.
const term = process.argv[2];
if (!term) { console.error("usage: fmstream-m3u.mjs <search term, e.g. puebla>"); process.exit(1); }
const UA = { "user-agent": "Mozilla/5.0 nerdflix-radio-import" };
const BASE = "https://fmstream.org/";

const ids = [];
for (let n = 0; n < 500; n += 50) { // the search page lists 50 station ids per page
  const html = await (await fetch(`${BASE}index.php?s=${encodeURIComponent(term)}&n=${n}`, { headers: UA })).text();
  const page = html.match(/const fetchIds = "([\d,]*)"/)?.[1]?.split(",").filter(Boolean) ?? [];
  if (!page.length) break;
  ids.push(...page);
  if (page.length < 50) break;
}
if (!ids.length) { console.error("no stations found"); process.exit(1); }

const body = new FormData();
body.append("ids", [...new Set(ids)].join(",")); body.append("app", "fmstream");
const rows = await (await fetch(`${BASE}stations2.php`, { method: "POST", body, headers: UA })).json();

// Logo: community radio-browser.info entry for the same stream URL, else the station website's favicon.
async function logo(urls, homepage) {
  for (const x of urls.slice(0, 3)) {
    try {
      const r = await fetch(`https://de1.api.radio-browser.info/json/stations/byurl?url=${encodeURIComponent(x[0])}`, { headers: UA, signal: AbortSignal.timeout(8000) });
      const f = (await r.json()).find((s) => /^https?:\/\//.test(s.favicon ?? ""))?.favicon;
      if (f) return f;
    } catch { /* offline or no entry: try the next */ }
  }
  try { return homepage ? `https://www.google.com/s2/favicons?sz=128&domain=${new URL(homepage).hostname}` : ""; } catch { return ""; }
}
const clean = (s) => String(s ?? "").replace(/[\r\n,"]+/g, " ").trim();
const out = ["#EXTM3U"];
for (const r of rows) {
  const [, name, urls, city, , , style, frq, homepage] = r;
  const list = (typeof urls === "string" ? JSON.parse(urls) : urls) ?? [];
  // audio streams only (skip "web" homepages), https first so the browser/TV never sees mixed content
  const u = list.filter((x) => x[0] && x[1] !== "web" && x[8] !== 0).sort((a, b) => Number(b[0].startsWith("https")) - Number(a[0].startsWith("https")))[0];
  if (!u) continue;
  const lg = await logo(list.filter((x) => x[0]), homepage);
  out.push(`#EXTINF:-1${lg ? ` tvg-logo="${lg}"` : ""} group-title="Radio ${clean(city)}",${clean(name)}${frq && !String(name).includes(frq) ? ` ${clean(frq)}` : ""}${style ? ` (${clean(style)})` : ""}`, u[0]);
}
console.log(out.join("\n"));
console.error(`${(out.length - 1) / 2} stations`);
