export interface Episode { guid: string; title: string; url: string; pub: number; duration: number | null; desc: string }
export interface Feed { title: string; image: string | null; episodes: Episode[] }

const unesc = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").trim();
const tag = (x: string, n: string) => { const m = new RegExp(String.raw`<${n}(?:\s[^>]*)?>([\s\S]*?)</${n}>`, "i").exec(x); return m ? unesc(m[1]) : ""; };
const attr = (x: string, n: string, a: string) => { const m = new RegExp(String.raw`<${n}\s[^>]*?\b${a}="([^"]*)"`, "i").exec(x); return m ? unesc(m[1]) : ""; };

/** "1:02:03", "12:30" or plain seconds -> seconds. */
export function parseDuration(s: string): number | null {
  if (!/^\d+(:\d+){0,2}(\.\d+)?$/.test(s.trim())) return null;
  return s.trim().split(":").reduce((a, p) => a * 60 + Number(p), 0);
}

/** Minimal RSS 2.0 reader (ponytail: regex, not a full XML parser; feeds are flat and trusted only as text, never rendered as HTML). */
export function parseFeed(xml: string): Feed | string {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi);
  if (!items) return "not an RSS feed";
  const head = xml.slice(0, xml.search(/<item[\s>]/i));
  const episodes: Episode[] = [];
  for (const it of items) {
    const url = attr(it, "enclosure", "url");
    if (!/^https?:\/\//i.test(url)) continue;
    const pub = Date.parse(tag(it, "pubDate"));
    episodes.push({ guid: tag(it, "guid") || url, title: tag(it, "title") || "Episode", url, pub: Number.isFinite(pub) ? pub : 0, duration: parseDuration(tag(it, "itunes:duration")), desc: tag(it, "description").replace(/<[^>]+>/g, "").slice(0, 600) });
  }
  const image = attr(head, "itunes:image", "href") || tag(tag(head, "image"), "url") || null;
  return { title: tag(head, "title") || "Podcast", image: image && /^https?:\/\//i.test(image) ? image : null, episodes };
}
