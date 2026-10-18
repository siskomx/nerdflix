// XMLTV (the guide format used by IPTV providers and M3U lists). Streaming-friendly: feed text chunks, get complete programmes back,
// so a 100 MB guide never has to sit in memory as one string or DOM.

export interface Programme { channel: string; start: number; stop: number; title: string; desc: string }

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return ENT[e.toLowerCase()] ?? m;
  }).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");

/** "20240131183000 +0100" (offset optional, then UTC) to epoch ms. */
export function parseXmltvTime(s: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(?:([+-])(\d{2})(\d{2}))?$/.exec(s.trim());
  if (!m) return undefined;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  const off = m[7] ? (m[7] === "-" ? -1 : 1) * (+m[8] * 60 + +m[9]) * 60_000 : 0;
  return t - off;
}

const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const inner = (body: string, tag: string) => {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(body);
  return m ? unescapeXml(m[1]).trim() : "";
};

export class XmltvParser {
  private buf = "";
  /** Feed the next chunk; returns programmes completed by it. */
  push(text: string): Programme[] {
    this.buf += text;
    const out: Programme[] = [];
    const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
    let last = 0, m: RegExpExecArray | null;
    while ((m = re.exec(this.buf))) {
      last = re.lastIndex;
      const start = parseXmltvTime(unescapeXml(attr(m[1], "start") ?? "")), stop = parseXmltvTime(unescapeXml(attr(m[1], "stop") ?? "")), channel = unescapeXml(attr(m[1], "channel") ?? "");
      const title = inner(m[2], "title");
      if (start !== undefined && stop !== undefined && stop > start && channel && title) out.push({ channel, start, stop, title: title.slice(0, 200), desc: inner(m[2], "desc").slice(0, 600) });
    }
    // Keep only an unfinished programme (from its opening tag) or a partial "<programme" at the very end.
    const rem = this.buf.slice(last), i = rem.indexOf("<programme"), j = rem.lastIndexOf("<");
    this.buf = i >= 0 ? rem.slice(i) : j >= 0 && rem.length - j < 11 ? rem.slice(j) : "";
    if (this.buf.length > 200_000) this.buf = ""; // malformed input: do not grow without bound
    return out;
  }
}
