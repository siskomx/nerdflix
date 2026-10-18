import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { epubInfo, openZip } from "./epub.js";
import { makeZip, SAMPLE_EPUB } from "./epubfixture.js";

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
