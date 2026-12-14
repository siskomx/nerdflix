import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { posix } from "node:path";

const MAX_ENTRY = 64 * 1024 * 1024; // inflated size cap, so a hostile archive cannot fill memory

interface Entry { method: number; csize: number; usize: number; offset: number }
export interface Zip { names: string[]; read(name: string): Buffer | undefined; close(): void }

/** Minimal zip reader (central directory + stored/deflate entries). No zip64, no encryption: those books are rejected. */
export function openZip(path: string): Zip {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const at = (pos: number, len: number) => { const b = Buffer.alloc(len); readSync(fd, b, 0, len, pos); return b; };
    const tailLen = Math.min(size, 65557), tail = at(size - tailLen, tailLen);
    let e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (e < 0) throw new Error("not a zip file");
    const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdOff === 0xffffffff || cdOff + cdSize > size) throw new Error("unsupported zip");
    const cd = at(cdOff, cdSize), entries = new Map<string, Entry>();
    for (let p = 0, i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip directory");
      const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
      entries.set(cd.toString("utf8", p + 46, p + 46 + nl), { method: cd.readUInt16LE(p + 10), csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42) });
      p += 46 + nl + xl + cl;
    }
    return {
      names: [...entries.keys()],
      read(name) {
        const en = entries.get(name);
        if (!en || en.usize > MAX_ENTRY) return undefined;
        const h = at(en.offset, 30);
        if (h.readUInt32LE(0) !== 0x04034b50) return undefined;
        const raw = at(en.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), en.csize);
        if (en.method === 0) return raw;
        if (en.method === 8) return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
        return undefined;
      },
      close: () => closeSync(fd),
    };
  } catch (err) { closeSync(fd); throw err; }
}

export interface EpubInfo { title: string; author: string | null; cover: string | null; spine: string[]; toc: { title: string; href: string }[] }

const unxml = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const attr = (tag: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(2, 4).find((v) => v !== undefined);
const dec = (p: string) => { try { return decodeURIComponent(p); } catch { return p; } };

/** Title, author, cover, reading order and table of contents. Paths are zip entry names. */
export function epubInfo(zip: Zip): EpubInfo {
  const text = (n: string) => zip.read(n)?.toString("utf8");
  const container = text("META-INF/container.xml") ?? "";
  const opfPath = attr(/<(?:[\w.-]+:)?rootfile(?=[\s/>])[^>]*>/i.exec(container)?.[0] ?? "", "full-path");
  const opf = opfPath ? text(opfPath) : undefined;
  if (!opfPath || !opf) throw new Error("not an epub");
  const dir = posix.dirname(opfPath) === "." ? "" : posix.dirname(opfPath);
  const resolve = (href: string, base = dir) => posix.normalize(posix.join(base, dec(href.split("#")[0])));
  const items = new Map<string, { href: string; type: string; props: string }>();
  for (const m of opf.matchAll(/<(?:[\w.-]+:)?item(?=[\s/>])[^>]*>/gi)) {
    const id = attr(m[0], "id"), href = attr(m[0], "href");
    if (id && href) items.set(id, { href: resolve(href), type: attr(m[0], "media-type") ?? "", props: attr(m[0], "properties") ?? "" });
  }
  const spine = [...opf.matchAll(/<(?:[\w.-]+:)?itemref(?=[\s/>])[^>]*>/gi)].map((m) => items.get(attr(m[0], "idref") ?? "")?.href).filter((h): h is string => !!h && zip.names.includes(h));
  const title = unxml(/<(?:[\w.-]+:)?title(?=[\s/>])[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?title>/i.exec(opf)?.[1] ?? "") || "Untitled";
  const author = unxml(/<(?:[\w.-]+:)?creator(?=[\s/>])[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?creator>/i.exec(opf)?.[1] ?? "") || null;
  const coverId = [...opf.matchAll(/<(?:[\w.-]+:)?meta(?=[\s/>])[^>]*>/gi)].map((m) => m[0]).find((t) => attr(t, "name") === "cover");
  const cover = [...items.values()].find((i) => i.props.split(/\s+/).includes("cover-image"))?.href ?? items.get(attr(coverId ?? "", "content") ?? "")?.href ?? null;

  const toc: EpubInfo["toc"] = [];
  const nav = [...items.values()].find((i) => i.props.split(/\s+/).includes("nav"));
  const ncx = [...items.values()].find((i) => i.type === "application/x-dtbncx+xml");
  const navText = nav && text(nav.href);
  if (navText) {
    const body = /<(?:[\w.-]+:)?nav(?=[\s/>])[^>]*epub:type\s*=\s*["']toc["'][\s\S]*?<\/(?:[\w.-]+:)?nav>/i.exec(navText)?.[0] ?? navText;
    for (const m of body.matchAll(/<(?:[\w.-]+:)?a(?=[\s/>])([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?a>/gi)) { const href = attr(m[1], "href"); if (href) toc.push({ title: unxml(m[2]), href: resolve(href, posix.dirname(nav!.href)) }); }
  } else if (ncx) {
    const x = text(ncx.href) ?? "";
    for (const m of x.matchAll(/<(?:[\w.-]+:)?navPoint(?=[\s/>])[\s\S]*?<(?:[\w.-]+:)?text(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?text>[\s\S]*?<(?:[\w.-]+:)?content(?=[\s/>])([^>]*)\/?>/gi)) { const href = attr(m[2], "src"); if (href) toc.push({ title: unxml(m[1]), href: resolve(href, posix.dirname(ncx.href)) }); }
  }
  return { title, author, cover, spine, toc };
}
