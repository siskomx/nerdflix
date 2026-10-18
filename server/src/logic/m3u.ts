import { createHash } from "node:crypto";
import type { ImportedChannel } from "../live.js";

// Extended M3U: "#EXTM3U x-tvg-url=..." then pairs of '#EXTINF:-1 tvg-id=".." tvg-logo=".." group-title="..",Name' and a stream URL.
// Only http(s) streams are kept (no file:, rtmp:, udp: ... so a list cannot make ffmpeg read local files).

export interface ParsedM3u { channels: (ImportedChannel & { streamUrl: string })[]; epgUrl?: string }

const attrs = (line: string) => {
  const o: Record<string, string> = {};
  for (const m of line.matchAll(/([\w-]+)="([^"]*)"/g)) o[m[1].toLowerCase()] = m[2];
  return o;
};

export function parseM3u(text: string): ParsedM3u {
  const channels: ParsedM3u["channels"] = [];
  const seen = new Set<string>();
  let epgUrl: string | undefined, cur: { name: string; a: Record<string, string> } | undefined, group: string | undefined;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTM3U")) { const e = attrs(line); epgUrl = (e["x-tvg-url"] ?? e["url-tvg"])?.split(",")[0].trim() || undefined; if (epgUrl && !/^https?:\/\//i.test(epgUrl)) epgUrl = undefined; }
    else if (line.startsWith("#EXTINF")) {
      const comma = line.indexOf(",", line.lastIndexOf('"') + 1 || 0);
      cur = { name: (comma >= 0 ? line.slice(comma + 1) : "").trim(), a: attrs(line) };
    } else if (line.startsWith("#EXTGRP:")) group = line.slice(8).trim();
    else if (!line.startsWith("#")) {
      if (cur && /^https?:\/\//i.test(line) && line.length < 1000) {
        const name = (cur.name || cur.a["tvg-name"] || "").slice(0, 120);
        const ref = createHash("sha1").update((cur.a["tvg-id"] ?? "") + "|" + line).digest("hex").slice(0, 12);
        if (name && !seen.has(ref)) {
          seen.add(ref);
          const logo = cur.a["tvg-logo"], no = Number(cur.a["tvg-chno"]);
          channels.push({ ref, name, streamUrl: line, number: no > 0 ? Math.trunc(no) : undefined, group: (cur.a["group-title"] || group || undefined)?.slice(0, 80), logo: logo && /^https?:\/\//i.test(logo) ? logo : undefined, epgId: cur.a["tvg-id"] || undefined });
        }
      }
      cur = undefined;
    }
  }
  return { channels, epgUrl };
}
