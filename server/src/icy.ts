// "Now playing" for Shoutcast/Icecast radio: ask for in-band metadata (Icy-MetaData: 1), read up to the first metadata block, hang up.
// HLS or metadata-less streams just give null.
export async function icyTitle(url: string, timeoutMs = 6000): Promise<string | null> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "Icy-MetaData": "1", "User-Agent": "nerdflix" }, signal: ac.signal, redirect: "follow" });
    const every = Number(res.headers.get("icy-metaint"));
    if (!res.ok || !res.body || !(every > 0 && every <= 64_000)) return null;
    const reader = res.body.getReader();
    let buf = Buffer.alloc(0);
    for (;;) {
      if (buf.length > every) { // byte `every` is the metadata length in 16-byte units
        const len = buf[every] * 16;
        if (buf.length >= every + 1 + len) return parseIcy(buf.subarray(every + 1, every + 1 + len).toString("utf8"));
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buf = Buffer.concat([buf, value]);
      if (buf.length > every + 1 + 4096) return null;
    }
  } catch { return null; } finally { clearTimeout(t); ac.abort(); }
}

export const parseIcy = (block: string): string | null => {
  let t = (block.match(/StreamTitle='((?:[^']|'(?!;))*)'/)?.[1] ?? "").replace(/\0/g, "").trim();
  // Some stations pack key:value pairs ("adw_ad:..;artist:A;title:T") into the title: show "A - T" when both are there.
  const kv = (k: string) => t.match(new RegExp(String.raw`(?:^|[;(])\s*${k}:([^;)]+)`, "i"))?.[1]?.trim();
  if (/(artist|title):/i.test(t)) { const a = kv("artist"), n = kv("title"); t = a && n ? `${a} - ${n}` : n ?? ""; }
  t = t.replace(/\s*\(([^()]+)\)$/, (m, x) => (t.startsWith(x) ? "" : m)); // "NAME (NAME)" -> "NAME"
  return t.length > 2 ? t.slice(0, 200) : null; // "-" and other placeholders are not a song
};
