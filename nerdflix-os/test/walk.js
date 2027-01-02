// Drives the emulated device that boot.sh started, the way a person would: real touches through the emulator, real
// programs underneath.   node nerdflix-os/test/walk.js WORK_FOLDER [PART...]      Parts run in order; no parts means all.
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const [folder, ...only] = process.argv.slice(2);
const wait = ms => new Promise(next => setTimeout(next, ms));
const vm = (...args) => execFileSync(__dirname + "/vm.py", args, { cwd: folder, encoding: "utf8", timeout: 90000 }).trim();
const sh = command => { try { return vm("sh", command); } catch (error) { return "FAILED " + (error.stdout ?? ""); } };
// The computer that runs the emulator, seen from inside. Serve a folder with a page and film.mp4 on its port 8781.
const host = () => sh("ip -4 route show default").split(" ")[2];
let page, failed = 0;
const ok = (name, value, more = "") => { console.log(value ? "ok  " : "FAIL", name, value ? "" : more); if (!value) failed++; };

async function connect(limit = 90) {
  for (const end = Date.now() + limit * 1000; Date.now() < end; await wait(1500)) {
    try {
      const browser = await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 5000 });
      page = browser.contexts()[0].pages().find(p => p.url().startsWith("http"));
      if (!page) continue;
      page.setDefaultTimeout(25000);
      await page.locator(".os-tray, .os-welcome").first().waitFor({ timeout: 15000 });
      await wait(9000); // connecting keeps an emulated browser busy for a while
      return;
    } catch { /* still starting */ }
  }
  throw Error("the browser did not come up");
}
/** A real finger on the emulated screen, in the middle of an element. */
async function tap(target) {
  const item = typeof target === "string" ? page.getByRole("button", { name: target }).filter({ visible: true }).first() : target.first();
  // A list may be redrawn at just this moment. A person would simply tap again.
  await item.scrollIntoViewIfNeeded().catch(() => wait(1000)).then(() => item.scrollIntoViewIfNeeded());
  await wait(700);
  const box = await item.boundingBox(), [w, h] = await page.evaluate(() => [screen.width, screen.height]);
  vm("tap", String((box.x + box.width / 2) / w), String((box.y + box.height / 2) / h));
  await wait(400);
}
const shot = async name => { await wait(900); vm("snap", name + ".png"); };
const os = (what, more = {}) => page.evaluate(([what, more]) => import("/device-os.js").then(m => m.os(what, more)).catch(e => ({ error: e.message })), [what, more]);
const settings = async () => { await page.evaluate(() => { location.hash = "#/movies"; }); await wait(800); await page.evaluate(() => { location.hash = "#/settings/device"; }); await page.getByRole("heading", { name: "About this device" }).waitFor(); await wait(1500); };

const parts = {
  async welcome() {
    await page.locator(".os-welcome").waitFor();
    await page.getByText("This device has no Wi-Fi").waitFor();
    await shot("welcome");
    await tap("Next");
    await page.getByLabel("Time zone").selectOption("America/Mexico_City");
    await wait(2500);
    ok("time zone reaches the system", sh("timedatectl show -p Timezone --value") === "America/Mexico_City");
    await tap("Next");
    await shot("welcome-streaming");
    await tap("Start watching");
    await page.locator(".os-welcome").waitFor({ state: "detached" });
    const done = page.getByRole("button", { name: "Done" });
    if (await done.waitFor({ timeout: 8000 }).then(() => true, () => false)) { await shot("languages"); await tap(done); }
    await wait(1000);
    await shot("home");
    ok("signed in with a dock", await page.evaluate(() => document.body.classList.contains("dock") && !document.body.classList.contains("signed-out")));
  },
  async speed() {
    const fps = await page.evaluate(() => new Promise(done => { let n = 0; const start = performance.now(), step = () => { n++; performance.now() - start < 3000 ? requestAnimationFrame(step) : done(n / 3); }; step(); }));
    ok(`draws ${fps.toFixed(0)} frames a second`, fps > 20);
    console.log(sh("free -m | sed -n 2p; df -h / | tail -1; systemd-analyze | head -1"));
  },
  async quick() {
    await tap(page.locator(".os-tray"));
    await page.locator(".os-sheet").waitFor();
    await shot("quick");
    const slider = page.locator(".os-sheet").getByLabel("Volume");
    ok("sound card found", await slider.count() === 1);
    if (await slider.count()) {
      const box = await slider.boundingBox();
      vm("tap", String((box.x + box.width * 0.25) / 1280), String((box.y + box.height / 2) / 800));
      await wait(3000);
      const volume = (await os("status")).volume;
      ok("a touch sets the volume", volume > 15 && volume < 35, volume);
    }
    vm("tap", "0.3", "0.6");
    await wait(800);
    ok("a touch outside closes it", await page.locator(".os-sheet").count() === 0);
  },
  async settings() {
    await settings();
    await wait(3000);
    await shot("settings");
    const bad = await page.$$eval(".os-panel .note", all => all.map(x => x.textContent).filter(x => /One moment|failed|error|spawn|No such|not in/i.test(x)));
    ok("every panel loads", !bad.length, bad);
    console.log(JSON.stringify(await os("about")));
    await page.getByLabel("Switch the screen off").selectOption("30");
    await wait(4000);
    ok("the idle time takes effect", sh("pgrep -af swayidle").includes("timeout 1800"));
    await page.getByLabel("Size of everything").selectOption("1.25");
    await wait(2500);
    ok("bigger", await page.evaluate(() => innerWidth) < 1100);
    await shot("bigger");
    await page.getByLabel("Size of everything").selectOption("1");
    await wait(2000);
    for (const [to, wide] of [["90", false], ["normal", true]]) {
      await page.getByLabel("Direction").selectOption(to);
      await wait(2500);
      ok("turned " + to, await page.evaluate(() => innerWidth > innerHeight) === wide);
      if (!wide) await shot("turned");
    }
    await os("turn", { to: "auto" });
  },
  async keyboard() {
    await page.evaluate(() => { location.hash = "#/search"; });
    await wait(1500);
    await tap(page.locator("input[type=search], #search, input[placeholder='Search your library']").filter({ visible: true }));
    await wait(3000);
    await shot("keyboard");
    const height = await page.evaluate(() => innerHeight);
    ok("the on-screen keyboard appears", height < 700, height);
    vm("tap", "0.3", "0.3");
    await wait(2000);
  },
  async drive() {
    execFileSync("bash", ["-c", "rm -f stick.img; truncate -s 64M stick.img; mkfs.vfat -n HOLIDAY stick.img; mmd -i stick.img ::/Beach; [ ! -f film.mp4 ] || mcopy -i stick.img film.mp4 ::/Beach/"], { cwd: folder });
    vm("do", "drive_add 0 if=none,id=stick,format=raw,file=" + folder + "/stick.img");
    vm("do", "device_add usb-storage,drive=stick,id=stickdev,removable=on,bus=usb.0");
    await settings();
    let drives = [];
    for (let i = 0; i < 15 && !drives[0]?.folder; i++) { await wait(1500); drives = await os("drives"); }
    ok("a USB drive opens by itself", drives[0]?.name === "HOLIDAY" && drives[0].folder === "/media/HOLIDAY", JSON.stringify(drives));
    ok("the server may read it", sh("runuser -u nerdflix -- ls /srv/media/Drives/HOLIDAY").includes("Beach"));
    const browse = await page.evaluate(() => fetch("/api/libraries/browse?path=/srv/media/Drives/HOLIDAY", { headers: { authorization: "Bearer " + localStorage.getItem("hmp_token") } }).then(r => r.text()));
    ok("and it can become a library", browse.includes("Beach"), browse);
    await page.getByText("HOLIDAY").first().waitFor(); // without opening the page again
    await page.getByRole("button", { name: "Eject" }).scrollIntoViewIfNeeded();
    await shot("drive");
    await tap("Eject");
    await wait(3000);
    ok("eject", !sh("grep HOLIDAY /proc/mounts").includes("HOLIDAY"));
    try { vm("do", "device_del stickdev"); } catch { /* powered off already */ }
  },
  async wifi() { // after running wifi.sh inside
    await settings();
    const panel = page.locator(".os-panel").filter({ has: page.getByRole("heading", { name: "Wi-Fi" }) });
    const home = panel.getByRole("button", { name: /Home: 5G/ });
    await home.waitFor();
    await wait(6000); // the search for more networks ends
    await tap(home);
    const pass = panel.getByLabel("Wi-Fi password");
    await pass.fill("wrong-password");
    await tap(panel.getByRole("button", { name: "Connect" }));
    const told = await panel.getByText("The password is not right.").waitFor({ timeout: 60000 }).then(() => true, () => false);
    ok("a wrong password is explained", told, await panel.locator("[role=status]").allTextContents());
    await shot("wifi-wrong");
    ok("and not kept", !sh("nmcli -t -f NAME connection").includes("Home"));
    await pass.fill("right-password");
    await tap(panel.getByRole("button", { name: "Connect" }));
    ok("the right one connects", await panel.getByText("Connected").waitFor({ timeout: 60000 }).then(() => true, () => false), await panel.locator("[role=status]").allTextContents());
    ok("with an address", sh("ip -4 addr show wlan0").includes("203.0.113."));
    await shot("wifi");
    sh("nmcli connection down 'Home: 5G'; nmcli connection modify 'Home: 5G' wifi-sec.psk another-password");
    await settings();
    await tap(home);
    ok("a saved network with a new password asks for it", await pass.waitFor({ timeout: 60000 }).then(() => true, () => false));
    await tap(panel.getByRole("button", { name: "Forget" }));
    await wait(3000);
    ok("forget", !sh("nmcli -t -f NAME connection").includes("Home"));
  },
  async website() {
    await page.evaluate(host => { location.href = "http://" + host + ":8781/"; }, host());
    await wait(4000);
    await shot("website");
    ok("a website opens in the same window", page.url().includes("8781"));
    ok("a website gets no device controls", await page.evaluate(() => new Promise(done => { addEventListener("message", e => { if (e.data?.nerdflixOsReply) done(false); }); postMessage({ nerdflixOs: 1, ask: { do: "sign-in" } }, location.origin); setTimeout(() => done(!document.documentElement.dataset.nerdflixOs), 2500); })));
    vm("tap", String(44 / 1280), String(756 / 800));
    await wait(4000);
    ok("the home button leads back", page.url().includes("127.0.0.1:8080"), page.url());
    await page.evaluate(host => { location.href = "http://" + host + ":9/"; }, host());
    await wait(7000);
    ok("a site that does not open leads back too", page.url().includes("127.0.0.1:8080"), page.url());
    await shot("unreachable");
  },
  async recovery() {
    sh("pkill -KILL -x chromium");
    await wait(3000);
    await connect();
    ok("the browser returns after a crash", true);
    sh("systemctl kill -s KILL nerdflix-server");
    await wait(6000);
    ok("the server returns after a crash", sh("systemctl is-active nerdflix-server") === "active");
    sh("pkill -KILL -x labwc");
    await wait(4000);
    await connect();
    ok("the screen returns, with one browser", sh("pgrep -xc labwc; pgrep -cf 'chromium .*--app='").split("\n").join() === "1,1");
  },
  async film() { // a film on a USB drive, added as a library and played on the device
    sh("mkdir -p /srv/media/Films && curl -so '/srv/media/Films/Test Film (2020).mp4' http://" + host() + ":8781/film.mp4; chown -R nerdflix: /srv/media/Films");
    const api = (path, body) => page.evaluate(([path, body]) => fetch(path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + localStorage.getItem("hmp_token"), "content-type": "application/json" }, body: body && JSON.stringify(body) }).then(r => r.json()), [path, body]);
    const category = (await api("/api/categories")).find(c => c.type === "video");
    const made = await api("/api/libraries", { path: "/srv/media/Films", categoryId: category?.id });
    await wait(1000);
    await api("/api/scan", {}).catch(() => {});
    await page.evaluate(() => { location.hash = "#/movies"; });
    for (let i = 0; i < 10 && !await page.getByText("Test Film").count(); i++) { await wait(3000); await page.reload(); await wait(3000); }
    ok("a film on the device shows up", await page.getByText("Test Film").count() > 0, JSON.stringify(made));
    await shot("films");
    await page.getByText("Test Film").first().click();
    await wait(3000);
    await shot("film-page");
    const play = page.getByRole("button", { name: /^(Play|Resume)/ }).or(page.getByRole("link", { name: /^(Play|Resume)/ })).filter({ visible: true });
    if (await play.count()) await tap(play);
    await wait(9000);
    const at = await page.evaluate(() => { const v = document.querySelector("video"); return v && { time: v.currentTime, wide: v.videoWidth, frames: v.getVideoPlaybackQuality().totalVideoFrames, dropped: v.getVideoPlaybackQuality().droppedVideoFrames }; });
    await shot("playing");
    ok("and plays", at?.time > 1 && at.wide > 0, JSON.stringify(at));
    console.log(JSON.stringify(at));
  },
  async reset() {
    const code = (await os("about")).code;
    await os("reset").catch(() => {});
    await wait(25000);
    await connect(100);
    ok("starting over gives a new device", await page.locator(".os-welcome").count() === 1 && (await os("about")).code !== code);
  },
  async power() {
    const may = sh("for a in Suspend Reboot PowerOff; do runuser -u nerdflix-kiosk -- busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager Can$a; done");
    ok("sleep, restart and off are allowed", may.split("\n").filter(x => x.includes("yes")).length === 3, may);
    ok("other system jobs are not", sh("runuser -u nerdflix-kiosk -- systemctl --no-ask-password stop nerdflix-server; runuser -u nerdflix-kiosk -- systemctl --no-ask-password start 'nerdflix-admin@../x.service'; systemctl is-active nerdflix-server").endsWith("active"));
    const before = sh("cat /proc/sys/kernel/random/boot_id");
    await tap(page.locator(".os-tray"));
    await tap(page.locator(".os-sheet").getByText("Restart"));
    await wait(25000);
    await connect(100);
    ok("restarts into Nerdflix, without the welcome", sh("cat /proc/sys/kernel/random/boot_id") !== before && await page.locator(".os-welcome").count() === 0);
    ok("the time zone stays", sh("timedatectl show -p Timezone --value") === "America/Mexico_City");
    ok("nothing failed", sh("systemctl --failed --no-legend --plain") === "", sh("systemctl --failed --no-legend"));
  },
};

(async () => {
  await connect();
  for (const name of only.length ? only : Object.keys(parts)) {
    console.log("--", name);
    await parts[name]().catch(async error => { ok(name, false, error.message.split("\n")[0]); await shot("failed-" + name); });
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error("FAIL", error.message); process.exit(1); });
