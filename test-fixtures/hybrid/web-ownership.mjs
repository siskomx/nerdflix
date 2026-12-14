import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

test("browser ownership and local live transport playback", { timeout: 30_000 }, async () => {
  const browserPath = process.env.NERDFLIX_TEST_CHROME;
  assert.ok(browserPath, "Set NERDFLIX_TEST_CHROME to a Chromium executable");
  const requests = [], otherRequests = [];
  const transportPath = process.env.NERDFLIX_TEST_TRANSPORT;
  const packets = transportPath ? await readFile(transportPath) : null;
  const { promise: liveClosed, resolve: closeLive } = Promise.withResolvers();
  let transportOffer;
  const favouriteWrites = [];
  const other = createServer((req, res) => { otherRequests.push(req.url); res.end(); });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const otherOrigin = `http://127.0.0.1:${other.address().port}`;
  const { promise: result, resolve: finish } = Promise.withResolvers();
  const page = `<!doctype html><main id="player"></main><script src="/vendor/mpegts.js"></script><script type="module">
    import { captureSession, getToken, setProfile, setToken } from "/api.js";
    import { createPlayer } from "/player.js";
    import { guideFavourites } from "/tv-favourites.js";
    import * as offline from "/offline.js";
    const reject = async (action, expected) => {
      try { await action(); } catch (error) {
        if (error.message.includes(expected)) return;
        throw error;
      }
      throw new Error("Expected failure: " + expected);
    };
    const until = async (find) => {
      for (let i = 0; i < 50; i++) {
        const result = find();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error("The app did not reach the expected view");
    };
    const run = async () => {
      setToken("browser-fixture");
      setProfile(11);
      const owner = captureSession();
      const player = createPlayer(document.getElementById("player"));
      await player.start({ id: 7, type: "movie", title: "Fixture", duration: 120 });
      setProfile(22);
      player.close();
      await reject(() => owner.api("/api/stale"), "401");
      if (getToken() !== "browser-fixture") throw new Error("The earlier profile signed out the current session");
      await offline.confirmProfile();
      await reject(() => offline.download({ id: 9, type: "movie" }), "Unexpected server address");
      await reject(() => offline.download({ id: 10, type: "movie" }, () => setProfile(11)), "profile changed");
      const interrupted = { id: 10, type: "movie" };
      await offline.confirmProfile();
      if (offline.has(interrupted)) throw new Error("The changed profile acquired the download");
      setProfile(22);
      await offline.confirmProfile();
      if (offline.has(interrupted) || await (await caches.open("hmp-offline-v2")).match("/offline/v2/22/movie/10"))
        throw new Error("The former profile retained an interrupted download");
      setToken(null);
      await reject(() => owner.api("/api/media/7/progress", { method: "PUT" }), "sign-in changed");

      setProfile(null);
      setToken("paired-a");
      await offline.confirmProfile();
      const movie = { id: 12, type: "movie", title: "Fixture movie" };
      const track = { id: 12, type: "track", title: "Fixture track" };
      localStorage.setItem("hmp_off_1", JSON.stringify({ 12: movie }));
      if (offline.list().length) throw new Error("Unowned legacy files appeared in the paired profile");
      await offline.download(movie);
      await offline.download(track);
      if (offline.list().length !== 2) throw new Error("Media of two kinds collided");

      setToken("paired-b");
      if (await offline.restoreProfile()) throw new Error("An unverified credential restored another profile");
      await offline.confirmProfile();
      if (offline.list().length) throw new Error("Paired credentials shared the same download library");
      await offline.download(movie);
      setToken(null);
      setToken("paired-b");
      if (!(await offline.restoreProfile()) || !offline.has(movie) || offline.has(track))
        throw new Error("The last verified paired profile did not restore its own library offline");
      const blob = await offline.urlFor(movie);
      const bytes = await (await fetch(blob)).text();
      URL.revokeObjectURL(blob);
      if (bytes !== "beta") throw new Error("The profile loaded another account's video");
      await fetch("/reassign-paired-b", { method: "POST" });
      await reject(() => offline.download(track), "assigned profile changed");
      if (offline.list().length) throw new Error("A reassigned device retained its previous download index");
      setToken("paired-a");
      await offline.confirmProfile();
      if (!offline.has(movie) || !offline.has(track)) throw new Error("Changing accounts deleted existing downloads");

      localStorage.setItem("hmp_favs", JSON.stringify(["l99"]));
      setToken("browser-fixture");
      setProfile(11);
      const guideA = await guideFavourites(captureSession(), { profile: 11, root: true });
      if (guideA.favourites.size || guideA.importLegacy) throw new Error("Old unowned favourites appeared under another profile");
      guideA.favourites.add("l4");
      await guideA.save();
      setProfile(22);
      const guideB = await guideFavourites(captureSession(), { profile: 22 });
      if (guideB.favourites.size) throw new Error("Guide favourites leaked across profiles");
      await reject(() => guideA.save(), "selected library or profile changed");
      setProfile(null);
      const legacyGuide = await guideFavourites(captureSession(), { profile: 1, root: true });
      if (legacyGuide.favourites.size || !legacyGuide.importLegacy) throw new Error("Old favourites were not offered for explicit import");
      await legacyGuide.importLegacy();

      setProfile(11);
      const frame = document.createElement("iframe");
      frame.src = "/fixture-shell#/title/7";
      document.body.append(frame);
      const button = (label) => [...(frame.contentDocument?.querySelectorAll("button") || [])]
        .find(element => element.textContent.trim() === label);
      (await until(() => button("Watchlist"))).click();
      await until(() => button("In watchlist"));
      (await until(() => button("Edit details"))).click();
      await until(() => frame.contentDocument?.querySelector("dialog[open]"));
      await frame.contentWindow.eval('import("/api.js").then(api => api.setProfile(22))');
      button("Save").click();
      await until(() => frame.contentDocument?.getElementById("toasts")?.textContent.includes("profile changed"));
      button("Cancel").click();
      frame.contentWindow.location.hash = "#/recordings";
      (await until(() => button("Remove"))).click();
      await until(() => frame.contentDocument?.getElementById("view")?.textContent.includes("Nothing scheduled"));
      frame.remove();
      if (${!!packets}) {
        setToken("browser-fixture");
        setProfile(22);
        const channel = { id: 4, name: "Fixture tuner" };
        const video = document.querySelector("video");
        video.muted = true;
        await player.tuneLive(channel, [channel]);
        for (let i = 0; i < 60 && video.currentTime < 1; i++) {
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        if (video.videoWidth !== 320 || video.videoHeight !== 240 || video.currentTime < 1) {
          throw new Error("Live playback did not decode the fixture: " + video.videoWidth + "x" +
            video.videoHeight + " at " + video.currentTime + "s");
        }
        player.close();
      }
    };
    addEventListener("error", event => fetch("/result", { method: "POST", body: event.message }));
    await run().then(() => fetch("/result", { method: "POST", body: "ok" }),
      error => fetch("/result", { method: "POST", body: error.stack }));
  </script>`;
  let pairedBProfile = 44;
  let recordingRemoved = false;
  const main = createServer(async (req, res) => {
    if (req.url === "/result") {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.end();
      finish(body);
      return;
    }
    if (req.url === "/") {
      res.setHeader("content-type", "text/html");
      res.end(page);
      return;
    }
    if (req.url === "/fixture-shell") {
      res.setHeader("content-type", "text/html");
      res.end('<!doctype html><nav></nav><input id="search"><main id="view"></main><div id="toasts"></div><div id="player"></div><div id="login" hidden></div><script type="module" src="/app.js"></script>');
      return;
    }
    if (/^\/(?:vendor\/)?[a-z-]+\.js$/.test(req.url)) {
      res.setHeader("content-type", "text/javascript");
      res.end(await readFile(new URL(`../../web${req.url}`, import.meta.url)));
      return;
    }
    if (req.url === "/reassign-paired-b") {
      pairedBProfile = 45;
      res.end();
      return;
    }
    if (req.url === "/sample.mp4" || req.url === "/sample-b.mp4") {
      res.setHeader("content-type", "video/mp4");
      res.end(req.url === "/sample-b.mp4" ? "beta" : "test");
      return;
    }
    if (req.url === "/api/stream/live/4/channel.ts?fixture=signed" && packets) {
      res.setHeader("content-type", "video/mp2t");
      let offset = 0;
      const pace = setInterval(() => {
        if (offset >= packets.length) { clearInterval(pace); res.end(); return; }
        res.write(packets.subarray(offset, offset + 188 * 25));
        offset += 188 * 25;
      }, 47);
      res.once("close", () => {
        clearInterval(pace);
        closeLive({ complete: res.writableEnded, authorization: req.headers.authorization });
      });
      return;
    }
    if (!req.url.startsWith("/api/")) { res.writeHead(404).end(); return; }
    requests.push([req.method, req.url, req.headers["x-profile"], req.headers.authorization]);
    const pairedA = req.headers.authorization === "Bearer paired-a";
    const pairedB = req.headers.authorization === "Bearer paired-b";
    if (req.url === "/api/live/channels/4/playback") {
      let body = "";
      for await (const chunk of req) body += chunk;
      transportOffer = JSON.parse(body);
    }
    if (req.url === "/api/tv/favs" && req.method === "PUT") {
      let body = "";
      for await (const chunk of req) body += chunk;
      favouriteWrites.push([req.headers["x-profile"], JSON.parse(body)]);
    }
    if (req.url === "/api/recordings/7" && req.method === "DELETE") recordingRemoved = true;
    const data = {
      "/api/media/7": { id: 7, type: "movie", title: "Fixture", duration: 120,
        genres: [], markers: [], file: {}, audio: [], subtitles: [] },
      "/api/profiles": [{ id: 11, name: "Profile A" }, { id: 22, name: "Profile B" }],
      "/api/tv/favs": [],
      "/api/recordings": { recordings: recordingRemoved ? [] : [{ id: 7, title: "Fixture", start: 10, status: "done" }], rules: [] },
      "/api/media/7/playback": { mode: "direct", duration: 120, sid: "fixture", url: "data:video/mp4," },
      "/api/media/9/download": { status: "ready", url: otherOrigin + "/foreign.mp4", size: 4 },
      "/api/media/10/download": { status: "ready", url: "/sample.mp4", size: 4 },
      "/api/media/12/download": { status: "ready", url: pairedB ? "/sample-b.mp4" : "/sample.mp4", size: 4 },
      "/api/me": { kind: pairedA || pairedB ? "device" : "admin",
        profile: pairedA ? 33 : pairedB ? pairedBProfile : Number(req.headers["x-profile"] || "1") },
      "/api/live/channels/4/playback": { mode: "direct", live: true, url: "/api/stream/live/4/channel.ts?fixture=signed" },
    }[req.url] || {};
    res.writeHead(req.url === "/api/stale" ? 401 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  });
  main.listen(0, "127.0.0.1");
  await once(main, "listening");
  const profile = await mkdtemp(join(tmpdir(), "nerdflix-web-ownership-"));
  const child = spawn(browserPath, [
    "--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-component-update",
    "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, `http://127.0.0.1:${main.address().port}`,
  ], { stdio: "ignore", windowsHide: true });
  const closed = once(child, "close");
  const deadline = AbortSignal.timeout(20_000);
  const timedOut = once(deadline, "abort").then(() => { throw new Error("The browser fixture did not finish"); });
  try {
    const response = await Promise.race([
      result,
      closed.then(([code]) => { throw new Error(`Disposable browser exited with code ${code}`); }),
      timedOut,
    ]);
    assert.equal(response, "ok");
    for (const [method, path, expectedProfile] of [
      ["POST", "/api/media/7/playback", "11"],
      ["PUT", "/api/media/7/progress", "11"],
      ["DELETE", "/api/hls/fixture", "11"],
      ["POST", "/api/media/9/download", "22"],
      ["POST", "/api/media/10/download", "22"],
      ["PUT", "/api/watchlist/7", "11"],
      ["GET", "/api/media/7/edits", "11"],
      ["DELETE", "/api/recordings/7", "22"],
    ]) {
      assert.deepEqual(requests.filter(([m, p]) => m === method && p === path), [
        [method, path, expectedProfile, "Bearer browser-fixture"],
      ]);
    }
    assert.deepEqual(otherRequests, []);
    assert.deepEqual(favouriteWrites, [["11", ["l4"]], [undefined, ["l99"]]]);
    assert.ok(!requests.some(([method, path]) => method === "PUT" && path === "/api/media/7/edits"));
    if (packets) {
      assert.equal(transportOffer?.transport, "mpegts");
      assert.deepEqual(await Promise.race([liveClosed, timedOut]), { complete: false, authorization: undefined });
    }
  } finally {
    main.closeAllConnections();
    other.closeAllConnections();
    main.close();
    other.close();
    child.kill();
    await closed.catch(() => {});
    assert.equal(dirname(profile), tmpdir());
    assert.ok(basename(profile).startsWith("nerdflix-web-ownership-"));
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});
