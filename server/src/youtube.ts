// YouTube search without an account: the public innertube search the website itself uses. Playback is YouTube's own embed in the browser,
// so nothing here holds credentials and no video is downloaded. ponytail: undocumented endpoint; if it changes, results go empty, not errors.
export interface YtVideo { id: string; title: string; channel: string; duration: string; thumb: string }

const text = (o: any): string => o?.simpleText ?? o?.runs?.map((r: { text: string }) => r.text).join("") ?? "";

export function parseSearch(json: unknown): YtVideo[] {
  const out: YtVideo[] = [];
  const walk = (n: any): void => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (typeof n.videoId === "string" && n.videoId.length === 11 && n.title && !out.some((v) => v.id === n.videoId)) {
      const t = n.thumbnail?.thumbnails;
      out.push({ id: n.videoId, title: text(n.title), channel: text(n.ownerText ?? n.longBylineText), duration: text(n.lengthText), thumb: t?.[t.length - 1]?.url ?? `https://i.ytimg.com/vi/${n.videoId}/hqdefault.jpg` });
    }
    Object.values(n).forEach(walk);
  };
  walk(json);
  return out.filter((v) => v.title);
}

export async function searchYoutube(q: string, f: typeof fetch = fetch): Promise<YtVideo[]> {
  const r = await f("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: "2.20240726.00.00", hl: "en" } }, query: q, params: "EgIQAQ%3D%3D" }), // params: videos only
  });
  if (!r.ok) throw new Error("YouTube search failed (" + r.status + ")");
  return parseSearch(await r.json()).slice(0, 30);
}
