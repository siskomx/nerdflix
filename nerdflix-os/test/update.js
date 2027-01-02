// Checks that the browser takes the extension of an update over the one it already knows.
//   node nerdflix-os/test/update.js OLD.deb NEW.deb
const { chromium } = require("playwright"), { execFileSync } = require("node:child_process"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "update-")), at = path.join(work, "usr/lib/nerdflix-os/extension");
/** Starts the browser with a package's extension, and returns the file it runs and the server it listens to. */
async function start(deb, address) {
  fs.rmSync(at, { recursive: true, force: true });
  execFileSync("dpkg-deb", ["-x", deb, work]);
  fs.writeFileSync(at + "/address.js", `const NERDFLIX = "${address}";\n`);
  const args = ["--disable-extensions-except=" + at, "--load-extension=" + at];
  const browser = await chromium.launchPersistentContext(path.join(work, "profile"), { channel: "chromium", headless: true, args });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker", { timeout: 8000 });
  await new Promise(next => setTimeout(next, 1500));
  const seen = [path.basename(worker.url()), await worker.evaluate(() => HOME)];
  await browser.close();
  return seen;
}
(async () => {
  const [before, after] = process.argv.slice(2), one = "http://127.0.0.1:8080", two = "http://192.0.2.7:8080";
  await start(before, one);
  const [file] = await start(after, one), [, home] = await start(after, two);
  const ok = file === JSON.parse(fs.readFileSync(at + "/manifest.json")).background.service_worker && home === two;
  console.log(ok ? "ok   the browser runs the new extension, and follows another address" : `FAIL ${file} ${home}`);
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})().catch(error => { console.error("FAIL", error.message); process.exit(1); });
