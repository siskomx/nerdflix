// One cross-origin ownership check, optionally repeated through the Windows host.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
const progressOnly = process.argv.includes("--progress-only");
const { chromium } = createRequire(import.meta.url)("playwright-core");
const errors = [], writes = [], opened = [], progressWrites = [];
async function fixture(name) {
  const item = { id: 7, title: name, type: "movie", genres: [], tmdbId: 42, duration: 90 };
  item.progress = { pos: name === "Alpha" ? 180 : 420, duration: 1200, watched: false, resumable: true };
  const host = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (path.startsWith("/api/")) {
      if (path === "/api/media/7") opened.push(name);
      if (path === "/api/media/7/progress" || path === "/api/media/7/watched") progressWrites.push(name);
      if (req.headers.authorization && req.headers.authorization !== "Bearer " + name) errors.push(name);
      if (path === "/api/home") host.homeReads++;
      const routes = {
        "/api/me": { kind: "device", profile: 1, profileKids: false, locked: false, profileName: name },
        "/api/health": { ok: true },
        "/api/profiles": [], "/api/devices": [], "/api/library/issues": [],
        "/api/home": { stats: { items: 1 }, continueWatching: item.progress.resumable ? [item] : [], movies: [item], recentlyAdded: [item] },
        "/api/watchlist": item.watchlist ? [item] : [], "/api/collections": [],
        "/api/search": { items: [item] }, "/api/media/7": item,
      };
      if (path === "/api/watchlist/7") {
        writes.push([name, req.method]); item.watchlist = req.method === "PUT";
      }
      if (host.offline && path === "/api/search") return res.writeHead(503).end();
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(routes[path] ?? {}));
    }
    if (!/^\/[a-zA-Z0-9._/-]*$/.test(path) || path.includes("..")) return res.writeHead(404).end();
    try {
      const file = await readFile(new URL("../../web/" + (path === "/" ? "index.html" : path.slice(1)), import.meta.url));
      if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end(
        file.toString().replace("<head>", '<head><script>localStorage.setItem("hmp_token","' + name + '")</script>'));
      res.writeHead(200, { "content-type": path.endsWith(".wasm") ? "application/wasm" : path.endsWith(".css") ? "text/css" : "text/javascript" }).end(file);
    } catch { res.writeHead(404).end(); }
  }).listen(0, "127.0.0.1");
  await once(host, "listening");
  host.homeReads = 0;
  host.item = item;
  host.origin = "http://127.0.0.1:" + host.address().port;
  return host;
}
const a = await fixture("Alpha"), b = await fixture("Beta");
let browser, app, page, profile;
try {
  const executable = process.env.NERDFLIX_TAURI_BIN;
  if (executable) {
    profile = await mkdtemp(join(tmpdir(), "nerdflix-combined-"));
    await writeFile(join(profile, "servers.json"), JSON.stringify([a.origin, b.origin]));
    const reserve = createServer().listen(0, "127.0.0.1");
    await once(reserve, "listening");
    const port = reserve.address().port;
    reserve.close();
    app = spawn(executable, [], { windowsHide: true, stdio: "ignore", env: {
      ...process.env, NERDFLIX_DESKTOP_PROFILE: profile, NERDFLIX_TEST_DISABLE_DISC_WATCH: "1",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port + " --remote-debugging-address=127.0.0.1",
    } });
    const endpoint = "http://127.0.0.1:" + port;
    for (let n = 0; n < 40; n++) {
      if (await fetch(endpoint + "/json/version").then(r => r.ok, () => false)) break;
      await delay(150);
    }
    browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
    for (let n = 0; n < 40 && !page; n++) {
      page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes("tauri.localhost"));
      if (!page) await delay(125);
    }
    assert.ok(page, "setup window");
    page.setDefaultTimeout(10000);
    await page.locator("#all-libraries").waitFor({ state: "attached" });
    await page.evaluate(() => document.getElementById("all-libraries").click());
    await page.locator(".nf-controls button").first().waitFor({ state: "attached" });
    await page.evaluate(() => document.querySelectorAll(".nf-controls button").forEach(button => button.click()));
  } else {
    browser = await chromium.launch({ channel: "chrome", headless: true });
    page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(8000);
    await page.goto(a.origin + "/#/settings/servers");
    await page.getByLabel("Server address").fill(b.origin);
    const pending = page.waitForEvent("popup");
    await page.getByText("Connect library", { exact: true }).click();
    const peer = await pending;
    await peer.getByText("Allow", { exact: true }).click({ timeout: 6000 });
    await page.getByText("Connected. Keep the library tab open.", { exact: true }).waitFor();
    await page.getByRole("main").getByRole("link", { name: "All libraries", exact: true }).click();
  }
  const engine = executable ? "native-rust" : "wasm";
  await page.locator('[data-library-engine="' + engine + '"]').waitFor({ state: "attached" });
  const grid = page.locator(".nf-grid").first();
  const resume = page.locator('.nf-grid[data-section="resume"]');
  await resume.locator("select option").nth(1).waitFor({ state: "attached" });
  assert.equal(await resume.locator("article").count(), 1);
  await resume.locator("select").selectOption("1");
  await resume.getByText("13 min left", { exact: true }).waitFor();
  b.item.progress.pos = 90;
  const alphaReads = a.homeReads, betaReads = b.homeReads;
  if (progressOnly && !executable) {
    const golden = JSON.parse(await readFile(new URL("../../test-fixtures/hybrid/library-batch.json", import.meta.url)));
    const result = await page.evaluate(async input => {
      const { browserBatch } = await import("/library-engine.js");
      return browserBatch(input);
    }, golden.request);
    assert.deepEqual(result.action, golden.request.action);
    const recent = result.rows.find(row => row.section === "recent");
    assert.deepEqual(recent.groups.map(group => group.variants.map(v => v.reference.owner.serverId)), golden.expected.recentOwners);
    const peer = browser.contexts()[0].pages().find(p => p.url().startsWith(b.origin + "/"));
    assert.ok(peer, "approved library tab");
    await peer.evaluate(() => {
      dispatchEvent(new Event("nerdflix:progress-saved"));
      dispatchEvent(new Event("nerdflix:progress-saved"));
    });
  } else if (progressOnly) {
    await resume.locator(".nf-open").evaluate(button => button.click());
    for (let n = 0; !opened.length && n < 30; n++) await delay(100);
    assert.deepEqual(opened, ["Beta"]);
    await page.evaluate(() => dispatchEvent(new Event("focus")));
  } else {
    await page.getByText("Refresh", { exact: true }).evaluate(button => button.click());
  }
  await resume.getByText("19 min left", { exact: true }).waitFor();
  if (progressOnly) {
    assert.equal(a.homeReads, alphaReads);
    assert.equal(b.homeReads, betaReads + 1);
  }
  b.item.progress = { pos: 1200, duration: 1200, watched: true, resumable: false };
  await page.getByText("Refresh", { exact: true }).evaluate(button => button.click());
  await resume.locator('select option[value=""]').waitFor({ state: "attached" });
  assert.equal(await resume.locator(".nf-open").isDisabled(), true);
  await resume.locator("select").selectOption("0");
  await resume.getByText("17 min left", { exact: true }).waitFor();
  assert.deepEqual(progressWrites, []);
  assert.deepEqual(writes, []);
  if (progressOnly) {
    console.log("Progress refresh passed with " + engine + ".");
  } else {
  b.offline = true;
  await page.locator(".nf-top input").evaluate(input => {
    input.value = "clip"; input.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter"}));
  });
  await page.locator(".nf-source button").filter({hasText:"Retry"}).waitFor({state:"attached"});
  assert.equal(await grid.locator("strong").textContent(), "Alpha");
  b.offline = false;
  await page.getByText("Retry", {exact:true}).first().evaluate(b => b.click());
  await grid.locator("select option").nth(1).waitFor({ state: "attached" });
  await grid.locator("select").evaluate(s => { s.selectedIndex = 1; s.dispatchEvent(new Event("change")); });
  assert.equal(await grid.locator("strong").textContent(), "Beta");
  await grid.getByText("+ Watchlist", {exact:true}).evaluate(b => b.click());
  await page.locator(".nf-notice").filter({hasText:"Added"}).waitFor({state:"attached"});
  assert.deepEqual(writes, [["Beta","PUT"]]);
  await page.locator(".nf-tabs button").filter({hasText:"Watchlist"}).evaluate(b => b.click());
  await page.locator(".nf-content h2").filter({hasText:"Watchlist"}).waitFor({state:"attached"});
  await grid.getByText("Beta", {exact:true}).first().waitFor({state:"attached"});
  await grid.locator(".nf-open").evaluate(b => b.click());
  for (let n = 0; !opened.length && n < 30; n++) await delay(100);
  assert.deepEqual(opened, ["Beta"]);
  if (!executable) {
    const peer = browser.contexts()[0].pages().find(p => p.url().startsWith(b.origin + "/"));
    assert.ok(peer, "approved library tab");
    await peer.waitForURL(b.origin + "/#/title/7");
  }
  assert.deepEqual(errors, []);
  console.log(executable ? "Windows" : "Web", "passed with " + engine + ": duplicate IDs, partial outage, progress refresh, isolated watchlist and title routing.");
  }
} catch (err) {
  console.error(browser?.contexts().flatMap(c => c.pages().map(p => p.url())),
    (await page?.locator("#combined, #view").first().textContent({timeout:1000}).catch(() => ""))?.trim().slice(0,400));
  throw err;
} finally {
  await browser?.close().catch(() => {});
  if (app?.pid && app.exitCode === null) app.kill();
  a.close(); b.close();
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
