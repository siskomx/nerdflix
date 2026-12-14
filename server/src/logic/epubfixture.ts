import { crc32, deflateRawSync } from "node:zlib";

/** Builds a zip in memory: the first entry stored, the rest deflated. */
export function makeZip(files: Record<string, string | Uint8Array>): Buffer {
  const parts: Uint8Array[] = [], cd: Buffer[] = [];
  let off = 0, i = 0;
  for (const [name, data] of Object.entries(files)) {
    const raw = typeof data === "string" ? Buffer.from(data) : data, method = i++ === 0 ? 0 : 8, body = method ? deflateRawSync(raw) : raw, nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    const crc = crc32(raw); lh.writeUInt32LE(crc, 14); ch.writeUInt32LE(crc, 16);
    // The filenames are UTF-8 in both ZIP headers.
    lh.writeUInt16LE(0x800, 6); ch.writeUInt16LE(0x800, 8);
    lh.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    parts.push(lh, nm, body); cd.push(ch, nm); off += 30 + nm.length + body.length;
  }
  const dir = Buffer.concat(cd), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(cd.length / 2, 8); end.writeUInt16LE(cd.length / 2, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, dir, end]);
}

export const SAMPLE_EPUB: Record<string, string> = {
  mimetype: "application/epub+zip",
  "META-INF/container.xml": `<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  "OEBPS/content.opf": `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Tom &amp; Jerry</dc:title><dc:creator>A. Writer</dc:creator><meta name="cover" content="cov"/></metadata>
    <manifest><item id="cov" href="img/cover.jpg" media-type="image/jpeg"/><item id="c1" href="ch%201.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="gone"/></spine></package>`,
  "OEBPS/nav.xhtml": `<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="ch%201.xhtml">One</a></li><li><a href="ch2.xhtml#x">Two</a></li></ol></nav>`,
  "OEBPS/ch 1.xhtml": "<p>one</p>", "OEBPS/ch2.xhtml": "<p>two</p>", "OEBPS/img/cover.jpg": "jpg",
};

export const NCX_EPUB: Record<string, string> = {
  ...SAMPLE_EPUB,
  "META-INF/container.xml": `<c:container xmlns:c="urn:oasis:names:tc:opendocument:xmlns:container"><c:rootfiles>
    <c:rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </c:rootfiles></c:container>`,
  "OEBPS/content.opf": `<p:package xmlns:p="http://www.idpf.org/2007/opf" xmlns:d="http://purl.org/dc/elements/1.1/">
    <p:metadata><d:title>Namespaced &amp; ordered</d:title><d:creator>B. Writer</d:creator><p:meta name="cover" content="cov"/></p:metadata>
    <p:manifest><p:item id="cov" href="img/cover.jpg" media-type="image/jpeg"/>
      <p:item id="c1" href="ch%201.xhtml" media-type="application/xhtml+xml"/>
      <p:item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      <p:item id="ncx" href="nav/toc.ncx" media-type="application/x-dtbncx+xml"/>
    </p:manifest><p:spine toc="ncx"><p:itemref idref="c2"/><p:itemref idref="gone"/><p:itemref idref="c1"/></p:spine>
  </p:package>`,
  "OEBPS/nav/toc.ncx": `<n:ncx xmlns:n="http://www.daisy.org/z3986/2005/ncx/"><n:navMap>
    <n:navPoint id="opening"><n:navLabel><n:text>Opening</n:text></n:navLabel><n:content src="../ch2.xhtml"/>
      <n:navPoint id="section"><n:navLabel><n:text>Nested &amp; linked</n:text></n:navLabel><n:content src="../ch%201.xhtml#section"/></n:navPoint>
    </n:navPoint>
  </n:navMap></n:ncx>`,
};
