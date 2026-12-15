import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright-core");

export async function handleLanguageSetup(page) {
  const setup = page.locator("dialog[open]").filter({
    has: page.getByRole("heading", { name: "Which languages do you watch?", exact: true })
  });
  await page.addLocatorHandler(setup, async dialog => {
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
  });
}

async function fixturePage(browser, options) {
  const page = await browser.newPage(options);
  await handleLanguageSetup(page);
  return page;
}

async function checkRomRenewal(browser, base, admin, version) {
  const page = await fixturePage(browser, { serviceWorkers: "block" });
  page.setDefaultTimeout(15000);
  const headers = { Authorization: "Bearer " + admin };
  const statePath = base + "/api/games/1/state";
  try {
    const detail = await page.request.get(base + "/api/games/1", { headers });
    assert.ok(detail.ok());
    const game = await detail.json();
    const original = await page.request.get(base + game.rom);
    assert.ok(original.ok());
    const digest = createHash("sha256").update(await original.body()).digest("hex");
    assert.ok((await page.request.put(statePath, { headers, data: { data: "AQID" } })).ok());
    await page.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    let iframeDetails = 0;
    await page.route("**/api/games/1", async (route) => {
      if (!route.request().frame().url().includes("/emu.html?") || ++iframeDetails !== 1) return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      data.rom = data.rom.replace(/[^/]+\.nes$/, "stale.nes");
      await route.fulfill({ response, json: data });
    });
    await page.route("**/vendor/emulatorjs/data/loader.js", (route) => route.fulfill({
      contentType: "text/javascript",
      body: route.request().method() === "HEAD" ? "" : `
        (async () => {
          const input = window.EJS_gameUrl;
          const file = input instanceof File;
          const data = file ? await input.arrayBuffer() : await (await fetch(input)).arrayBuffer();
          const digest = await crypto.subtle.digest("SHA-256", data);
          window.EJS_emulator = { gameManager: { loadState: (state) => window.fixtureState = Array.from(state) } };
          await window.EJS_onGameStart();
          document.querySelector("#game").dataset.loaded = JSON.stringify({
            name: file ? input.name : null, core: window.EJS_core, state: window.fixtureState,
            digest: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
          });
        })();
      `,
    }));
    await page.route("**/vendor/emulatorjs/data/version.json", (route) => route.fulfill({ json: version }));
    const transfers = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname.startsWith("/api/gamefile/")) transfers.push(response.status());
    });
    await page.goto(base + "/#/game/1");
    await page.getByPlaceholder("Admin token").fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const loaded = page.frameLocator("iframe.emu").locator("#game[data-loaded]");
    await loaded.waitFor({ state: "attached" });
    const fileInput = version.version === "4.2.3";
    assert.deepEqual(JSON.parse(await loaded.getAttribute("data-loaded")), { name: fileInput ? "Switch Game.nes" : null, core: game.core, state: [1, 2, 3], digest });
    assert.deepEqual(transfers, fileInput ? [401, 200] : [401, 200, 200]);
    assert.equal(iframeDetails, 2);
    await loaded.evaluate(() => window.EJS_onSaveState({ state: new Uint8Array([4, 5, 6]) }));
    assert.deepEqual(await (await page.request.get(statePath, { headers })).json(), { data: "BAUG" });
    console.log("Web ROM renewal preserved the ROM, core and server-backed save state with", fileInput ? "a File" : "a legacy URL");
  } finally {
    await page.close();
  }
}

async function checkPodcastRenewal(browser, base, admin, audioBytes) {
  const page = await fixturePage(browser, { serviceWorkers: "block" });
  page.setDefaultTimeout(15000);
  const path = "/api/podcasts/episodes/71";
  const otherPath = "/api/podcasts/episodes/72";
  const episode = { id: 71, title: "Fixture episode", pos: 12, duration: 65, pdur: 65 };
  const allowSwitch = Promise.withResolvers();
  let details = 0;
  try {
    await page.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    await page.route("**/api/podcasts/7", async (route) => {
      const request = ++details;
      if (request === 3) await allowSwitch.promise;
      const first = { ...episode, src: path + "/audio?sig=" + (request === 1 ? "stale" : "fixture-fresh") };
      const second = { id: 72, title: "Other episode", duration: 65, src: otherPath + "/audio?sig=" + (request < 3 ? "stale" : "fixture-fresh") };
      try { await route.fulfill({ json: { id: 7, title: "Fixture podcast", episodes: [first, second] } }); }
      catch (error) { if (request !== 3) throw error; } // The player aborts the held renewal when switching episodes.
    });
    await page.route("**/api/podcasts/episodes/*/audio?*", (route) => {
      if (new URL(route.request().url()).searchParams.get("sig") === "stale") return route.continue();
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), audioBytes.length - 1) : audioBytes.length - 1;
      return route.fulfill({
        status: range ? 206 : 200,
        headers: {
          "content-type": "audio/mpeg",
          "accept-ranges": "bytes",
          ...(range ? { "content-range": `bytes ${start}-${end}/${audioBytes.length}` } : {}),
        },
        body: audioBytes.subarray(start, end + 1),
      });
    });
    await page.route("**" + path + "/progress", (route) => route.fulfill({ json: { ok: true } }));
    await page.goto(base + "/#/podcast/7");
    await page.getByPlaceholder("Admin token").fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("combobox", { name: "Speed" }).selectOption("1.25");
    const rejected = page.waitForResponse((response) => response.url().includes(path + "/audio?sig=stale") && response.status() === 401);
    await page.getByRole("button", { name: /Fixture episode/ }).click();
    await rejected;
    const audio = page.locator("audio");
    await page.waitForFunction(() => {
      const player = document.querySelector("audio");
      return player && !player.paused && player.currentTime > 12.25 && player.playbackRate === 1.25;
    });
    assert.equal(details, 2, "the player should renew the episode link once");
    const progress = page.waitForRequest((request) => request.url().endsWith(path + "/progress") && request.method() === "PUT"
      && request.postDataJSON().pos >= 23);
    await audio.evaluate((player) => { player.currentTime = 24; player.pause(); });
    assert.ok((await progress).postDataJSON().duration >= 64);
    const renewingOther = page.waitForRequest((request) => request.url() === base + "/api/podcasts/7" && details === 2);
    await page.getByRole("button", { name: "Other episode" }).click();
    await renewingOther;
    const canceled = page.waitForEvent("requestfailed", { predicate: (request) => request.url() === base + "/api/podcasts/7" });
    await page.getByRole("button", { name: /Fixture episode/ }).click();
    allowSwitch.resolve();
    await canceled;
    await page.waitForFunction(() => {
      const player = document.querySelector("audio");
      return player?.currentSrc.includes("/episodes/71/audio") && !player.paused && player.currentTime > 12.25;
    });
    assert.equal(details, 3);
    console.log("Web podcast renewed a rejected link and kept resume, speed and progress");
  } finally {
    allowSwitch.resolve();
    await page.close();
  }
}

async function checkTrickplayRenewal(browser, base, admin) {
  const page = await fixturePage(browser, { serviceWorkers: "block" });
  page.setDefaultTimeout(15000);
  try {
    await page.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    let prepared = 0;
    let coldRenewal = false;
    const transfers = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/trickplay/1") transfers.push(response.status());
    });
    await page.route("**/api/media/1/trickplay", async (route) => {
      const response = await route.fetch();
      const info = await response.json();
      if (info.status === "ready" && prepared === 1 && !coldRenewal) {
        coldRenewal = true;
        return route.fulfill({ response, json: { status: "pending" } });
      }
      if (info.status === "ready" && ++prepared === 1) {
        const stale = new URL(info.url, base);
        stale.searchParams.set("sig", "stale");
        info.url = stale.pathname + stale.search;
      }
      await route.fulfill({ response, json: info });
    });
    await page.goto(base + "/#/title/1");
    await page.getByPlaceholder("Admin token").fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: /^(Play|Resume .+|Watch again)$/ }).first().click();
    await page.waitForFunction(() => document.querySelector("#player video")?.currentTime > 0.2);
    const seek = page.locator("#player input.seek");
    const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/trickplay/1" && response.status() === 401);
    await seek.hover();
    await rejected;
    await page.waitForFunction(() => document.querySelector(".tpimg")?.style.backgroundImage.startsWith('url("blob:'), null, { timeout: 30000 });
    assert.deepEqual(transfers, [401, 200]);
    assert.equal(prepared, 2);
    assert.equal(coldRenewal, true);
    const sheet = await page.locator(".tpimg").evaluate(async (image) => {
      const url = image.style.backgroundImage.slice(5, -2);
      const decoded = await createImageBitmap(await (await fetch(url)).blob());
      const result = { url, width: decoded.width, height: decoded.height };
      decoded.close();
      return result;
    });
    assert.ok(sheet.width >= 160 && sheet.height > 0);
    await seek.hover({ position: { x: 24, y: 4 } });
    assert.deepEqual(transfers, [401, 200], "seeking should reuse the renewed sheet");
    await page.locator('#player button[title="Close"]:visible').first().click();
    assert.equal(await page.evaluate((url) => fetch(url).then(() => false, () => true), sheet.url), true);
    console.log("Web seek preview renewed a stale sheet, reused it and released it on close");
  } finally {
    await page.close();
  }
}

async function checkReaderRenewal(browser, base, admin) {
  const page = await fixturePage(browser, { serviceWorkers: "block" });
  page.setDefaultTimeout(12000);
  const expired = (path) => {
    const parts = path.split("/");
    parts[5] = "stale";
    return parts.join("/");
  };
  try {
    await page.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    await page.goto(base + "/#/photos/Switch%20Photos");
    await page.getByPlaceholder("Admin token").fill(admin);
    let albumReads = 0;
    const photoStatuses = [];
    page.on("response", (response) => {
      if (/\/api\/photofile\/.*\/full$/.test(response.url())) photoStatuses.push(response.status());
    });
    await page.route("**/api/photos?album=*", async (route) => {
      const response = await route.fetch();
      const photos = await response.json();
      if (++albumReads === 1) for (const photo of photos) photo.full = expired(photo.full);
      await route.fulfill({ response, json: photos });
    });
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator('a[title^="Red"]').click();
    const lightbox = page.getByRole("dialog", { name: "Photo viewer" });
    await page.waitForFunction(() => document.querySelector(".lightbox img")?.naturalWidth === 112);
    assert.deepEqual(photoStatuses, [401, 200]);
    await lightbox.getByRole("button", { name: "Next", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".lightbox img")?.naturalWidth === 128);
    assert.equal(albumReads, 2, "the other photo should use the renewed album links");
    await lightbox.getByRole("button", { name: "Close", exact: true }).click();

    let comicReads = 0;
    const comicTransfers = [];
    const allowRenewal = Promise.withResolvers();
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith("/api/comicfile/")) comicTransfers.push({ path, status: response.status() });
    });
    await page.route("**/api/comics/1", async (route) => {
      const requestNumber = ++comicReads;
      const response = await route.fetch();
      const comic = await response.json();
      if (requestNumber === 1) comic.base = expired(comic.base);
      else await allowRenewal.promise;
      await route.fulfill({ response, json: comic });
    });
    const renewing = page.waitForRequest((request) => request.url() === base + "/api/comics/1" && comicReads === 1);
    await page.goto(base + "/#/comic/1");
    try {
      await renewing;
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.getByText("Page 2 of 2", { exact: true }).waitFor();
    } finally {
      allowRenewal.resolve();
    }
    await page.waitForFunction(() => document.querySelector(".cpage")?.naturalWidth === 128);
    assert.equal(comicReads, 2, "changing pages during renewal should share the existing request");
    assert.match(await page.locator(".cpage").getAttribute("src"), /\/1$/);
    assert.ok(comicTransfers.some(({ path, status }) => path.endsWith("/stale/0") && status === 401));
    assert.ok(comicTransfers.some(({ path, status }) => path.endsWith("/1") && status === 200));
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".cpage")?.naturalWidth === 112);
    assert.equal(comicReads, 2, "turning back should use the renewed comic base");
    console.log("Web photo and comic signed-link renewal passed");
  } finally {
    await page.close();
  }
}

async function checkOfflineUpgrade(browser, base, admin) {
  const page = await fixturePage(browser);
  page.setDefaultTimeout(15000);
  try {
    // Start outside the app so the current worker cannot activate before seeding the previous caches.
    await page.goto(base + "/api/health");
    await page.evaluate(async () => {
      await (await caches.open("hmp-shell-v16")).put("/", new Response("old app shell"));
      await (await caches.open("hmp-offline")).put("/offline/1/999", new Response("previous download"));
    });
    await page.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    await page.goto(base + "/#/title/1");
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const upgraded = await page.evaluate(async () => ({
      oldShell: await caches.has("hmp-shell-v16"),
      download: await (await (await caches.open("hmp-offline")).match("/offline/1/999"))?.text(),
    }));
    assert.deepEqual(upgraded, { oldShell: false, download: "previous download" }, "shell upgrade keeps downloaded media");

    await page.getByPlaceholder("Admin token").fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    // Send the first prepared link back with a stale signature. The real server must reject it.
    let prepared = 0;
    let size;
    let staleNext = true;
    const transfers = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/download/1") transfers.push(response.status());
    });
    await page.route("**/api/media/1/download", async (route) => {
      const response = await route.fetch();
      const info = await response.json();
      if (info.status !== "ready") return route.fulfill({ response });
      size = info.size;
      prepared++;
      if (staleNext) {
        staleNext = false;
        const stale = new URL(info.url, base);
        stale.searchParams.set("sig", "stale");
        info.url = stale.pathname + stale.search;
      }
      return route.fulfill({ response, json: info });
    });

    await page.getByRole("button", { name: "Download", exact: true }).click();
    // Preparing a 35-second video can take several minutes in an emulated ARM64 container.
    await page.getByRole("button", { name: "Downloaded", exact: true }).waitFor({ timeout: 240000 });
    assert.equal(prepared, 2);
    assert.deepEqual(transfers, [401, 200]);
    assert.ok(size > 0);
    const created = await page.request.post(base + "/api/profiles", {
      headers: { Authorization: "Bearer " + admin },
      data: { name: "Other offline profile" },
    });
    assert.ok(created.ok());
    const { id: other } = await created.json();
    staleNext = true;
    const aborted = page.waitForEvent("requestfailed", request =>
      new URL(request.url()).pathname === "/api/download/1");
    await page.route("**/api/download/1?*", async (route) => {
      // Hold the real rejection until the profile switch cancels the browser's fetch.
      const rejected = await route.fetch();
      assert.equal(rejected.status(), 401);
      await page.evaluate(async (id) => (await import("/api.js")).setProfile(id), String(other));
      await route.fulfill({ response: rejected });
    }, { times: 1 });
    const interrupted = await page.evaluate(async () => {
      const { download } = await import("/offline.js");
      return download({ type: "movie", id: 1 }).then(() => null, (error) => error.message);
    });
    assert.match(interrupted, /sign-in or profile changed/);
    assert.equal(prepared, 3, "renewal must stay with the profile that requested the link");
    await aborted;
    assert.deepEqual(transfers, [401, 200]);
    await page.evaluate(async () => (await import("/api.js")).setProfile(null));
    assert.deepEqual(await page.evaluate(async () => {
      const shells = (await caches.keys()).filter((name) => name.startsWith("hmp-shell-"));
      const entries = (await Promise.all(shells.map(async (name) => (await caches.open(name)).keys()))).flat();
      return entries.filter((entry) => new URL(entry.url).pathname.startsWith("/api/")).map((entry) => entry.url);
    }), [], "the worker leaves API fetches out of the app-shell cache");

    await page.goto(base + "/#/settings/advanced");
    const reload = page.waitForEvent("load");
    await page.getByRole("button", { name: "Reload app (clear cache)", exact: true }).click();
    await reload;
    await page.getByRole("button", { name: "Reload app (clear cache)", exact: true }).waitFor();
    const retained = await page.evaluate(async (other) => {
      const prior = await (await caches.open("hmp-offline")).match("/offline/1/999");
      const offline = await caches.open("hmp-offline-v2");
      const current = await offline.match("/offline/v2/1/movie/1");
      return {
        prior: await prior?.text(),
        size: (await current?.arrayBuffer())?.byteLength,
        other: Boolean(await offline.match(`/offline/v2/${other}/movie/1`)),
      };
    }, other);
    assert.deepEqual(retained, { prior: "previous download", size, other: false });
    await page.context().setOffline(true);
    await page.evaluate(() => { location.hash = "#/downloads"; });
    await page.locator("button.mi").click();
    await page.waitForFunction(() => {
      const video = document.querySelector("#player video");
      return video?.currentSrc.startsWith("blob:") && video.currentTime > 0.2;
    });
    console.log("Web worker upgrade, download URL renewal and offline cache retention passed");
  } catch (error) {
    console.error("Offline test page:", (await page.locator("body").innerText()).slice(-350));
    throw error;
  } finally {
    await page.close();
  }
}

export async function webPgsRetryCheck(base, admin, itemId) {
  const browser = await chromium.launch({ channel: process.env.NERDFLIX_BROWSER || "chrome", headless: true });
  try {
    const page = await fixturePage(browser, { serviceWorkers: "block" });
    page.setDefaultTimeout(15_000);
    await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
    await page.goto(base + "/#/title/" + itemId);
    const login = page.getByPlaceholder("Admin token");
    await login.fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("button", { name: /^Resume / }).first().click();
    const player = page.locator("#player");
    await page.waitForFunction(() => {
      const video = document.querySelector("#player video");
      return video && !video.paused && video.currentTime > 0;
    });
    await player.locator(".ib[title=Settings]").click();
    await player.getByRole("button", { name: /^Subtitles/ }).click();
    const manifests = [];
    const starts = [];
    page.on("response", response => {
      if (response.url().endsWith("/index.m3u8")) manifests.push(response);
      if (response.url().endsWith("/media/" + itemId + "/playback") &&
          response.request().postDataJSON()?.burnSub != null) starts.push(response);
    });
    await player.getByRole("button", { name: /image, burned in/ }).click();
    const pending = await page.waitForResponse(response => response.url().endsWith("/index.m3u8") && response.status() === 503,
      { timeout: 35_000 });
    assert.equal(pending.headers()["retry-after"], "1");
    await page.waitForResponse(response => response.url() === pending.url() && response.status() === 200, { timeout: 35_000 });
    await page.waitForFunction(() => {
      const video = document.querySelector("#player video");
      return video?.readyState >= 2 && !video.paused && video.currentTime > 0;
    });
    assert.equal(starts.length, 1, "the player reused the picture-subtitle session");
    assert.ok(manifests.some(response => response.url() === pending.url() && response.ok()));
    const session = await starts[0].json();
    const stopped = page.waitForResponse(response => response.request().method() === "DELETE" &&
      response.url().endsWith("/api/hls/" + session.sid) && response.ok());
    await player.locator('button[title="Close"]').click();
    await stopped;
    console.log("Chrome recovered the delayed picture-subtitle playlist on the same session and released it on close.");
  } finally {
    await browser.close();
  }
}

async function checkCastPicker(page) {
  const endpoint = "**/api/media/1/playback";
  const local = page.locator("#player video").first();
  const castButton = page.getByRole("button", { name: "Cast to TV", exact: true });
  await page.evaluate(() => {
    const receiver = document.querySelectorAll("#player video")[1];
    const picker = new EventTarget();
    const failures = ["NotAllowedError", "AbortError"];
    picker.prompt = async () => { throw new DOMException("Simulated picker", failures.shift()); };
    Object.defineProperty(receiver, "remote", { value: picker });
  });
  await local.evaluate(video => { video.pause(); video.currentTime = video.duration - 2; });
  await page.waitForFunction(() => {
    const video = document.querySelector("#player video");
    return !video.seeking && video.currentTime >= video.duration - 2.1;
  });
  const start = await local.evaluate(video => video.currentTime);
  assert.ok(start >= 15, "fixture must start at a nonzero position");
  let releaseOffer;
  let holdOffer = false;
  const heldOffer = new Promise(resolve => { releaseOffer = resolve; });
  await page.route(endpoint, async route => {
    const options = route.request().postDataJSON();
    if (!options.cast) return route.continue();
    if (holdOffer) await heldOffer;
    const response = await route.fetch();
    // The real receiver would use the advertised LAN URL. Keep this sender-only test on loopback.
    const offer = await response.json();
    const url = new URL(offer.url, route.request().url());
    offer.url = url.pathname + url.search;
    await route.fulfill({ response, json: offer });
  });
  try {
    const offer = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast);
    await castButton.click();
    const cast = await (await offer).json();
    assert.equal(cast.mode, "hls");
    assert.ok(cast.start < start - 1, "the Cast offer must clamp the near-end fixture");
    await page.getByText("Cast is ready: tap the cast button again", { exact: true }).waitFor();
    const recovery = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast === false);
    await castButton.click();
    const restored = await recovery;
    assert.equal(restored.status(), 200);
    const request = restored.request().postDataJSON();
    assert.ok(Math.abs(request.start - start) < 0.25, "cancelled Cast must reload the previous local position");
    assert.equal(request.replace, cast.sid);
    await page.waitForFunction(at => {
      const video = document.querySelector("#player video");
      return video.readyState >= 2 && !video.seeking && video.paused && Math.abs(video.currentTime - at) < 0.3;
    }, start);

    const receiver = page.locator("#player video").nth(1);
    await receiver.evaluate(video => {
      video.remote.prompt = async () => video.remote.dispatchEvent(new Event("connect"));
    });
    const connected = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast);
    await castButton.click();
    const remoteOffer = await (await connected).json();
    await page.getByText("Casting", { exact: true }).waitFor();
    const seekOffer = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast);
    await page.locator("#player .seek").evaluate(seek => {
      seek.value = "650";
      seek.dispatchEvent(new Event("input"));
      seek.dispatchEvent(new Event("change"));
    });
    const seekResponse = await seekOffer;
    assert.equal(seekResponse.request().postDataJSON().replace, remoteOffer.sid);
    const seek = await seekResponse.json();
    assert.ok(seek.start < cast.start - 3, "the Cast seek must move away from the end");
    await page.waitForFunction(url => document.querySelectorAll("#player video")[1].getAttribute("src") === url, seek.url);
    await receiver.evaluate(video => Object.defineProperty(video, "currentTime", { value: 1, configurable: true }));
    const remotePosition = seek.start + 1;
    const disconnected = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast === false);
    await receiver.evaluate(video => video.remote.dispatchEvent(new Event("disconnect")));
    const reloaded = await disconnected;
    assert.ok(Math.abs(reloaded.request().postDataJSON().start - remotePosition) < 0.25);
    await page.waitForFunction(at => {
      const video = document.querySelector("#player video");
      return video.readyState >= 2 && !video.seeking && video.paused && Math.abs(video.currentTime - at) < 0.3;
    }, remotePosition);

    holdOffer = true;
    const pending = page.waitForRequest(r => r.url().endsWith("/api/media/1/playback") && r.postDataJSON()?.cast);
    await castButton.click();
    await pending;
    const staleResponse = page.waitForResponse(r => r.url().endsWith("/api/media/1/playback") && r.request().postDataJSON()?.cast);
    const cleanup = page.waitForResponse(r => new URL(r.url()).pathname.startsWith("/api/hls/") && r.request().method() === "DELETE");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    releaseOffer();
    const stale = await (await staleResponse).json();
    const deleted = await cleanup;
    assert.ok(deleted.url().endsWith("/api/hls/" + stale.sid));
    assert.equal(deleted.status(), 200);
    assert.equal(await local.getAttribute("src"), null);
    assert.equal(await page.locator("#player video").nth(1).getAttribute("src"), null);
    console.log("Simulated web Cast cancellation, seek, disconnect and close during a pending offer passed");
  } finally {
    releaseOffer();
    await page.unroute(endpoint);
  }
}

export async function epubReaderCheck(bases, admin, bookId) {
  const browser = await chromium.launch({ channel: process.env.NERDFLIX_BROWSER || "chrome", headless: true });
  try {
    for (const base of bases) {
      const page = await fixturePage(browser, { serviceWorkers: "block" });
      let allowResponse;
      const heldResponse = new Promise((resolve) => { allowResponse = resolve; });
      try {
        await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
        await page.addInitScript(token => localStorage.setItem("hmp_token", token), admin);
        const bookPath = base + "/api/books/" + bookId;
        let details = 0;
        let signedBase;
        let staleBase;
        let holdRefresh = false;
        const chapterTransfers = [];
        await page.route(bookPath, async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          if (++details > 1 && holdRefresh) {
            await heldResponse;
            return route.abort().catch(() => {});
          }
          const response = await route.fetch();
          if (details !== 1) return route.fulfill({ response });
          const book = await response.json();
          signedBase = book.base;
          staleBase = signedBase.replace(/\/([\w-])([\w-]+)\/$/, (_, first, rest) => "/" + (first === "A" ? "B" : "A") + rest + "/");
          assert.notEqual(staleBase, signedBase);
          await route.fulfill({ response, json: { ...book, base: staleBase, loc: null } });
        });
        await page.route("**/api/bookfile/**", async (route) => {
          const url = route.request().url();
          if (url === base + staleBase + "OEBPS/ch%201.xhtml" && details === 1) {
            const response = await route.fetch({ url: base + signedBase + "OEBPS/ch%201.xhtml" });
            return route.fulfill({ response });
          }
          return route.continue();
        });
        page.on("response", (response) => {
          if (response.url().endsWith("/OEBPS/ch2.xhtml") && response.request().method() === "GET")
            chapterTransfers.push(response.status());
        });
        const opening = page.waitForResponse((response) => response.url() === base + staleBase + "OEBPS/ch%201.xhtml", { timeout: 12000 });
        await page.goto(`${base}/#/book/${bookId}`);
        assert.equal((await opening).status(), 200, "the fixture allows the first chapter before the simulated switch");
        await page.locator("iframe.rframe").waitFor({ timeout: 12000 });
        const rejected = page.waitForResponse((response) => response.url() === base + staleBase + "OEBPS/ch2.xhtml"
          && response.request().method() === "GET", { timeout: 12000 });
        await page.getByRole("button", { name: "Next", exact: true }).click();
        assert.equal((await rejected).status(), 401, "the fixture server should reject the stale signature");
        await page.frameLocator("iframe.rframe").locator("#resource-sample").waitFor({ timeout: 12000 });
        await page.waitForFunction(() => {
          const chapter = document.querySelector("iframe.rframe")?.contentDocument;
          const sample = chapter?.querySelector("#resource-sample");
          const audio = chapter?.querySelector("audio");
          return sample && chapter.getElementById("hmp-style")
            && chapter.defaultView.getComputedStyle(sample).color === "rgb(23, 55, 85)"
            && [...chapter.fonts].some(font => font.family === "FixtureReader" && font.status === "loaded")
            && audio?.readyState >= 2 && audio.duration > 0.3;
        }, undefined, { timeout: 15000 });
        assert.equal(details, 2, "a rejected chapter should refresh book metadata once");
        assert.deepEqual(chapterTransfers, [401, 200], "the requested chapter should reload with a fresh signature");
        assert.equal(await page.evaluate(() => !!localStorage.getItem("hmp_token")), true, "a rejected chapter should not sign out the reader");
        const back = page.waitForResponse((response) => response.url().endsWith("/OEBPS/ch%201.xhtml"), { timeout: 12000 });
        await page.getByRole("button", { name: "Previous", exact: true }).click();
        assert.equal((await back).status(), 200, "the next navigation should reuse the renewed base");
        assert.equal(details, 2);

        await page.locator('.rbar a[href="#/books"]').click();
        await page.getByRole("heading", { name: "Books", exact: true }).waitFor();
        details = 0;
        holdRefresh = true;
        const reopening = page.waitForResponse((response) => response.url() === base + staleBase + "OEBPS/ch%201.xhtml", { timeout: 12000 });
        await page.goto(`${base}/#/book/${bookId}`);
        assert.equal((await reopening).status(), 200);
        const refresh = page.waitForRequest((request) => request.url() === bookPath && request.method() === "GET", { timeout: 12000 });
        const aborted = page.waitForEvent("requestfailed", { predicate: (request) => request.url() === bookPath, timeout: 12000 });
        await page.getByRole("button", { name: "Next", exact: true }).click();
        await refresh;
        await page.locator('.rbar a[href="#/books"]').click();
        await aborted;
        await page.getByRole("heading", { name: "Books", exact: true }).waitFor();
      } finally {
        allowResponse();
        await page.close();
      }
    }
    console.log("Chrome book reader renewed its rejected chapter and loaded the signed stylesheet, font and narration while keeping its chapter styling");
  } finally {
    await browser.close();
  }
}

export async function checkPdfReaderPage(page, base, bookId, signed, pdfBytes) {
  const stale = signed.replace(/\/([\w-])([\w-]+)\/book\.pdf$/, (_, first, rest) =>
    "/" + (first === "A" ? "B" : "A") + rest + "/book.pdf");
  assert.notEqual(stale, signed, "the fixture must invalidate the PDF signature");
  const detailUrl = base + "/api/books/" + bookId;
  let details = 0;
  let renewed;
  const intercept = async (route) => {
    const response = await route.fetch();
    const detail = await response.json();
    if (++details === 1) return route.fulfill({ response, json: { ...detail, file: stale } });
    renewed = detail.file;
    await route.fulfill({ response });
  };
  const loopbackOnly = route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort();
  await page.route("**/*", loopbackOnly);
  await page.route(detailUrl, intercept);
  try {
    const [rejected, pdf] = await Promise.all([
      page.waitForResponse(response => response.url() === base + stale && response.request().method() === "HEAD", { timeout: 12000 }),
      page.waitForResponse(response => response.url() === base + renewed && response.request().method() === "GET", { timeout: 12000 }),
      page.goto(base + "/#/book/" + bookId),
    ]);
    assert.equal(rejected.status(), 401);
    assert.equal(pdf.status(), 200);
    assert.equal(await page.locator("iframe.rframe").getAttribute("src"), renewed);
    const file = await page.request.get(base + renewed);
    assert.equal(file.headers()["content-type"], "application/pdf");
    assert.deepEqual(await file.body(), pdfBytes);
    assert.equal(details, 2, "the reader must refresh the signed URL once");
    assert.equal(await page.evaluate(() => !!localStorage.getItem("hmp_token")), true);
  } finally {
    await page.unroute(detailUrl, intercept);
    await page.unroute("**/*", loopbackOnly);
  }
}

export async function pdfReaderCheck(base, admin, bookId, signed, pdfBytes) {
  const browser = await chromium.launch({ channel: process.env.NERDFLIX_BROWSER || "chrome", headless: true });
  try {
    const page = await fixturePage(browser, { serviceWorkers: "block" });
    await page.addInitScript(token => localStorage.setItem("hmp_token", token), admin);
    await checkPdfReaderPage(page, base, bookId, signed, pdfBytes);
  } finally { await browser.close(); }
}

export async function checkLiveDvdSubtitlePage(page, base, channelName) {
  await page.goto(base + "/#/tv");
  await page.locator(".tvgrid").getByRole("button", { name: channelName, exact: true }).click();
  const player = page.locator("#player");
  await page.waitForFunction(() => [...document.querySelectorAll("#player video")].some(video => !video.paused && video.readyState >= 2));
  await player.getByTitle("Settings", { exact: true }).click();
  const subtitles = player.getByRole("button", { name: /^Subtitles/ });
  await subtitles.click();

  const choice = player.getByRole("button", { name: "JPN · dvd_subtitle (image, burned in)", exact: true });
  const playback = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith("/playback") && response.request().postDataJSON()?.sub === 2);
  await choice.click();
  const selected = await playback;
  assert.ok(selected.ok(), "the player can switch to the DVD bitmap track");
  const session = await selected.json();
  assert.equal(session.subSel, 2);
  await player.getByRole("button", { name: /Subtitles.*JPN · dvd_subtitle/ }).waitFor();
  await subtitles.click();
  assert.match(await choice.getAttribute("class"), /\bon\b/);
  const disabled = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith("/playback") && response.request().postDataJSON()?.replace === session.sid
    && response.request().postDataJSON()?.sub == null);
  await player.getByRole("button", { name: "Off", exact: true }).click();
  const noSubtitle = await disabled;
  assert.ok(noSubtitle.ok(), "the player can switch off a burned-in track");
  assert.equal((await noSubtitle.json()).subSel, null);
  await player.getByRole("button", { name: /Subtitles.*Off/ }).waitFor();
  await player.getByTitle("Close", { exact: true }).click();
}

export async function liveDvdSubtitleCheck(bases, admin, channelName) {
  const browser = await chromium.launch({ channel: process.env.NERDFLIX_BROWSER || "chrome", headless: true });
  try {
    for (const base of bases) {
      const page = await fixturePage(browser, { serviceWorkers: "block" });
      page.setDefaultTimeout(15000);
      try {
        await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
        await page.addInitScript(token => localStorage.setItem("hmp_token", token), admin);
        await checkLiveDvdSubtitlePage(page, base, channelName);
      } finally { await page.close(); }
    }
    console.log("Chrome live TV displayed the active DVD subtitle track and switched it off on both servers");
  } finally { await browser.close(); }
}

export async function webCheck(base, admin, podcastAudio) {
  const browser = await chromium.launch({
    channel: process.env.NERDFLIX_BROWSER || "chrome",
    headless: true,
  });
  const page = await fixturePage(browser, { serviceWorkers: "block" });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfailed", request => {
    if (request.resourceType() === "script" && request.url().startsWith(base + "/")) {
      errors.push(new URL(request.url()).pathname + " " + request.failure()?.errorText);
    }
  });
  await page.route("**/*", (route) =>
    route
      .request()
      .url()
      .startsWith(base + "/")
      ? route.continue()
      : route.abort(),
  );
  try {
    await page.goto(base + "/#/movies");
    const login = page.getByPlaceholder("Admin token");
    await login.waitFor({ state: "visible", timeout: 30000 });
    await login.fill(admin);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await login.waitFor({ state: "hidden" });
    await page.locator('a[href="#/title/1"]').first().click();
    await page.getByRole("button", { name: "Watchlist", exact: true }).click();
    await page.getByRole("button", { name: "In watchlist", exact: true }).waitFor();
    await page.goto(base + "/#/watchlist");
    await page.locator('a[href="#/title/1"]').first().click();
    await page.getByRole("button", { name: "In watchlist", exact: true }).click();
    await page.getByRole("button", { name: "Watchlist", exact: true }).waitFor();
    await page.goto(base + "/#/watchlist");
    await page.getByText("Nothing saved.", { exact: true }).waitFor();
    await page.goto(base + "/#/title/1");
    await page.getByRole("button", { name: "Play", exact: true }).first().click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("video")).some((v) => !v.paused && v.currentTime > 0.2),
    );
    await page
      .locator("video:visible")
      .first()
      .evaluate((v) => {
        v.currentTime = 16;
      });
    await page.waitForFunction(
      () => document.querySelector("video").currentTime >= 16 && !document.querySelector("video").seeking,
    );
    const saved = page.waitForResponse(
      (r) => r.url().endsWith("/api/media/1/progress") && r.request().method() === "PUT" && r.ok(),
    );
    await page.keyboard.press("Escape");
    await saved;
    await page.reload();
    await page
      .getByRole("button", { name: /^Resume / })
      .first()
      .click();
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("video")).some((v) => !v.paused && v.currentTime >= 15),
    );
    await checkCastPicker(page);
    await page.goto(base + "/#/settings");
    // Use a small fixture to test Home even when the generated library has only one clip.
    const home = await page.request.get(base + "/api/home", { headers: { Authorization: "Bearer " + admin } });
    const data = await home.json();
    assert.ok(data.layout.some((row) => row.source === "movies"));
    const movies = [1, 2, 3, 4].map((id) => ({ ...data.movies[0], id, title: "Clip " + id, poster: "/test.jpg" }));
    await page.route("**/api/home", (route) =>
      route.fulfill({ json: { ...data, movies, continueWatching: [], recentlyAdded: movies } }),
    );
    await page.route("**/api/img/*/test.jpg", (route) => route.abort());
    await page.getByText("Appearance & playback", { exact: true }).click();
    await page.getByText("TV cover carousel", { exact: true }).locator("../..").getByRole("checkbox").check();
    await page.goto(base + "/#/");
    await page.locator(".cflow").press("ArrowLeft");
    assert.equal(await page.locator(".cf-t").textContent(), "Clip 2");
    await page.setViewportSize({ width: 390, height: 844 });
    const stage = page.locator(".cf-stage");
    await stage.dispatchEvent("touchstart", { touches: [{ identifier: 1, clientX: 250, clientY: 160 }] });
    await stage.dispatchEvent("touchend", { changedTouches: [{ identifier: 1, clientX: 100, clientY: 160 }] });
    assert.equal(await page.locator(".cf-t").textContent(), "Clip 3");
    await page.unroute("**/api/home");
    await page.route("**/api/home", (route) => route.fulfill({
      json: { ...data, layout: undefined, movies: [movies[0], null, movies[1]], recentlyAdded: {}, because: {} },
    }));
    await page.route("**/api/collections", (route) => route.abort());
    await page.reload();
    await page.getByRole("heading", { name: "Movies", exact: true }).waitFor();
    await page.locator(".cflow").waitFor({ state: "hidden" });
    await page.route(/\/api\/movies(?:\?.*)?$/, (route) => route.fulfill({ json: { items: movies } }));
    await page.goto(base + "/#/movies");
    await page.getByRole("button", { name: "Hide covers" }).click();
    await page.locator(".cflow").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Show covers" }).click();
    await page.locator(".cflow").press("ArrowLeft");
    await page.locator(".cflow").press("ArrowLeft");
    await page.locator(".cflow").press("Enter");
    await page.waitForURL("**/#/title/1");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.unroute("**/api/collections");
    let releaseCollections;
    const held = new Promise((resolve) => { releaseCollections = resolve; });
    await page.route("**/api/collections", async (route) => {
      await held;
      await route.fulfill({ json: [] });
    });
    const requested = page.waitForRequest("**/api/collections");
    await page.goto(base + "/#/");
    await requested;
    await page.goto(base + "/#/settings");
    await page.getByText("Account & profiles", { exact: true }).click();
    const finished = page.waitForResponse("**/api/collections");
    releaseCollections();
    await finished;

    await page.getByText("Sign out this browser", { exact: true }).click();
    await login.waitFor();
    assert.deepEqual(errors, []);
    console.log("Web playback, resume, Home and Movies carousels, touch navigation and sign-out passed");
    await checkRomRenewal(browser, base, admin, { version: "4.2.3" });
    await checkRomRenewal(browser, base, admin, { current_version: 401.2 });
    await checkPodcastRenewal(browser, base, admin, podcastAudio);
    await checkTrickplayRenewal(browser, base, admin);
    await checkReaderRenewal(browser, base, admin);
    await checkOfflineUpgrade(browser, base, admin);
  } catch (error) {
    console.error(error);
    console.error("Page text:", (await page.locator("body").innerText()).slice(0, 350), errors);
    throw error;
  } finally {
    await browser.close();
  }
}
