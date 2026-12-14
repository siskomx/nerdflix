import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { epubInfo, openZip } from "./epub.js";
import { makeZip, NCX_EPUB, SAMPLE_EPUB } from "./epubfixture.js";

test("epubInfo reads metadata, spine, cover and toc from a hand-made epub", () => {
  const f = join(mkdtempSync(join(tmpdir(), "epub-")), "b.epub");
  writeFileSync(f, makeZip(SAMPLE_EPUB));
  const z = openZip(f);
  try {
    assert.equal(z.read("OEBPS/ch2.xhtml")?.toString(), "<p>two</p>");
    assert.equal(z.read("nope"), undefined);
    assert.deepEqual(epubInfo(z), {
      title: "Tom & Jerry", author: "A. Writer", cover: "OEBPS/img/cover.jpg", spine: ["OEBPS/ch 1.xhtml", "OEBPS/ch2.xhtml"],
      toc: [{ title: "One", href: "OEBPS/ch 1.xhtml" }, { title: "Two", href: "OEBPS/ch2.xhtml" }],
    });
  } finally { z.close(); }
});

test("openZip rejects non-zip files", () => {
  const f = join(mkdtempSync(join(tmpdir(), "epub-")), "x.epub");
  writeFileSync(f, "hello");
  assert.throws(() => openZip(f), /not a zip/);
});

test("epubInfo follows namespaced OPF spine and nested NCX links", () => {
  const dir = mkdtempSync(join(tmpdir(), "epub-"));
  try {
    const f = join(dir, "b.epub");
    writeFileSync(f, makeZip(NCX_EPUB));
    const zip = openZip(f);
    try {
      assert.deepEqual(epubInfo(zip), {
        title: "Namespaced & ordered", author: "B. Writer", cover: "OEBPS/img/cover.jpg",
        spine: ["OEBPS/ch2.xhtml", "OEBPS/ch 1.xhtml"],
        toc: [{ title: "Opening", href: "OEBPS/ch2.xhtml" }, { title: "Nested & linked", href: "OEBPS/ch 1.xhtml" }],
      });
    } finally { zip.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
