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

async function connect(limit = 200) {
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
const api = (path, body) => page.evaluate(([path, body]) => fetch(path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + localStorage.getItem("hmp_token"), "content-type": "application/json" }, body: body && JSON.stringify(body) }).then(r => r.json()), [path, body]);
const panel = name => page.locator(".os-panel").filter({ has: page.getByRole("heading", { name, exact: true }) });
const keys = (...names) => { for (const name of names) vm("do", "sendkey " + name); };
/** The lock screen is not part of the page, so this looks at the system and taps where its keys are (see plan() in lock.rs). */
const locked = () => sh("cat /run/nerdflix-os-screen/locked 2>/dev/null").match(/^\d+$/) !== null;
const pad = async pin => { for (const key of [...pin, "ok"]) { const at = key === "ok" ? 11 : key === "0" ? 10 : key - 1; vm("tap", String((640 + (at % 3 - 1) * 108) / 1280), String((20 + 330 + Math.floor(at / 3) * 96) / 800)); await wait(250); } await wait(1500); };
/** The first touch brings the home button back, the second presses it. */
const goHome = async (y = 756) => { vm("tap", "0.6", "0.3"); await wait(700); vm("tap", String(44 / 1280), String(y / 800)); };
const settings = async () => { await page.evaluate(() => { location.hash = "#/movies"; }); await wait(800); await page.evaluate(() => { location.hash = "#/settings/device"; }); await page.getByRole("heading", { name: "About this device" }).waitFor(); await wait(800); await showAll(); };
/** Panels load when they come into view, so look at each once. */
const showAll = async () => {
  for (const one of await page.locator(".os-panel:not([hidden])").all()) { await one.scrollIntoViewIfNeeded(); await one.getByText("One moment…").waitFor({ state: "detached" }).catch(() => {}); }
  await wait(500);
};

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
    await page.getByRole("button", { name: "Set a PIN" }).waitFor();
    await shot("welcome-pin");
    await tap("Next");
    await shot("welcome-streaming");
    await tap("Start watching");
    await page.locator(".os-welcome").waitFor({ state: "detached" });
    const done = page.getByRole("button", { name: "Done" });
    if (await done.waitFor({ timeout: 8000 }).then(() => true, () => false)) { await shot("languages"); await tap(done); }
    await wait(1000);
    await shot("home");
    ok("the first folders are libraries", (await api("/api/libraries")).length === 5);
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
    await goHome();
    await wait(4000);
    ok("the home button leads back", page.url().includes("127.0.0.1:8080"), page.url());
    await page.evaluate(host => { location.href = "http://" + host + ":8781/"; }, host());
    await wait(4000);
    await page.evaluate(() => { const v = document.querySelector("video") ?? document.body.appendChild(Object.assign(document.createElement("video"), { src: "film.mp4", muted: true })); addEventListener("pointerdown", () => v.requestFullscreen(), { once: true }); });
    vm("tap", "0.6", "0.5"); await wait(2500);
    await shot("fullscreen");
    ok("a video goes full screen", await page.evaluate(() => !!document.fullscreenElement));
    await goHome(400);
    await wait(5000);
    ok("the home button works above it", page.url().includes("127.0.0.1:8080"), page.url());
    await page.evaluate(host => { location.href = "http://" + host + ":8781/"; }, host());
    await wait(4000);
    keys("meta_l"); await wait(4000);
    ok("so does the home key", page.url().includes("127.0.0.1:8080"), page.url());
    await page.evaluate(host => { window.open("http://" + host + ":8781/", "_blank", "noopener"); }, host());
    await wait(5000);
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
  async keys() { // a keyboard must not lead out of Nerdflix
    const pages = async () => (await (await fetch("http://127.0.0.1:9222/json")).json()).filter(t => t.type === "page").map(t => t.url);
    for (const combo of ["ctrl-n", "ctrl-t", "ctrl-shift-n", "ctrl-shift-i", "f12", "ctrl-o", "ctrl-u", "ctrl-p", "ctrl-h", "ctrl-j", "ctrl-s", "ctrl-w", "alt-f4", "shift-esc", "alt-f", "f1"]) { keys(combo); await wait(600); }
    await wait(2000);
    const now = await pages();
    ok("shortcuts open nothing", now.length === 1 && now[0].startsWith("http://127.0.0.1:8080"), now);
    await shot("keys");
    for (const url of ["chrome://settings/", "file:///etc/passwd", "view-source:http://127.0.0.1:8080/"]) await fetch("http://127.0.0.1:9222/json/new?" + url, { method: "PUT" }).catch(() => {});
    await wait(4000);
    ok("a browser window that opens anyway closes again", (await pages()).length === 1, await pages());
    keys("ctrl-alt-f3"); await wait(1500);
    ok("no way to a text screen", sh("cat /sys/class/tty/tty0/active") === "tty1");
    const before = (await os("status")).volume;
    vm("do", "sendkey volumeup"); await wait(500); vm("snap", "bar.png"); await wait(1200);
    ok("the volume key works", (await os("status")).volume > before || before === 100, before);
    ok("no text login", sh("systemctl list-units 'getty@*' --no-legend --plain; getent shadow | awk -F: '$2 !~ /^[!*]/'") === "");
  },
  async lock() {
    await settings();
    await tap(panel("Lock").getByRole("button", { name: "Set a PIN" }));
    const box = page.locator(".os-dialog");
    await box.getByLabel("New PIN", { exact: true }).fill("2580");
    await box.getByLabel("New PIN once more").fill("2580");
    await tap(box.getByRole("button", { name: "Save" }));
    await panel("Lock").getByRole("button", { name: "Lock now" }).waitFor();
    ok("the PIN itself is not stored", !sh("cat /var/lib/nerdflix-kiosk/pin.json").includes("2580"));
    ok("the owner's sign-in needs it now", !!(await os("sign-in")).error && (await os("sign-in", { pin: "2580" })).length > 10);
    await tap(panel("Lock").getByRole("button", { name: "Lock now" }));
    await wait(2500);
    await shot("locked");
    ok("locks", locked());
    await pad("1111");
    ok("a wrong PIN does not open it", locked());
    await shot("locked-wrong");
    sh("pkill -KILL -f lock-screen"); await wait(5000);
    ok("killing the lock screen does not open it", locked());
    await shot("locked-again");
    await pad("2580");
    ok("the right one does", !locked());
    sh("runuser -u nerdflix-kiosk -- env HOME=/var/lib/nerdflix-kiosk XDG_RUNTIME_DIR=/run/user/$(id -u nerdflix-kiosk) WAYLAND_DISPLAY=wayland-0 nerdflix-device lock"); await wait(1500);
    keys("2", "5", "8", "0", "ret"); await wait(2000);
    ok("the keyboard works there too", !locked());
    sh("systemctl restart nerdflix-screen"); await wait(12000);
    ok("locked from the start", locked());
    await shot("locked-start");
    await pad("2580");
    await connect();
    ok("then Nerdflix", !locked());
    await os("pin", { old: "2580", new: "" });
  },
  async files() { // needs the drive part's stick
    vm("do", "drive_add 0 if=none,id=stick2,format=raw,file=" + folder + "/stick.img");
    vm("do", "device_add usb-storage,drive=stick2,id=stickdev2,removable=on,bus=usb.0");
    await settings();
    const files = panel("Files");
    await tap(files.getByRole("button", { name: "Drives" }));
    await files.getByRole("button", { name: "HOLIDAY" }).waitFor();
    await tap(files.getByRole("button", { name: "HOLIDAY" }));
    await tap(files.getByLabel("What to do with Beach"));
    await files.getByText("Copy to Home videos").waitFor();
    await shot("files");
    await tap(files.getByText("Copy to Home videos"));
    await page.getByText("Beach is copied.").waitFor({ timeout: 40000 });
    ok("copies a folder from a drive", sh("ls '/srv/media/Home videos/Beach'").includes("film.mp4"));
    ok("the server owns it too", sh("runuser -u nerdflix -- touch '/srv/media/Home videos/Beach/x' && rm '/srv/media/Home videos/Beach/x'; echo $?").endsWith("0"));
    ok("only inside the media folder", !!(await os("files", { path: "../../etc" })).error && !!(await os("delete", { path: "Movies" })).error && !!(await os("copy", { from: "../../etc/passwd", to: "Movies" })).error);
    const name = await os("report");
    const report = sh("cat /media/HOLIDAY/nerdflix-report-*");
    ok("a problem report lands on the drive", typeof name === "string" && report.length > 2000, JSON.stringify(name));
    ok("without the codes", !report.includes(sh("cat /etc/nerdflix/admin_token")));
    await settings();
    await tap(files.getByRole("button", { name: "Home videos" }));
    await tap(files.getByLabel("What to do with Beach"));
    await tap(files.getByRole("button", { name: "Delete" }));
    await tap(page.locator(".os-dialog").getByRole("button", { name: "Delete" }));
    await wait(2000);
    ok("delete", !sh("ls '/srv/media/Home videos'").includes("Beach"));
    sh("umount /media/HOLIDAY"); vm("do", "device_del stickdev2");
  },
  async security() {
    const open = sh("ss -ltnH | awk '{print $4}' | sort").split("\n");
    ok("nothing listens to the network", open.every(at => at.startsWith("127.") || at.startsWith("[::1]") || at.includes(":9333")), open);
    ok("the firewall drops the rest", sh("nft list chain inet nerdflix input").includes("policy drop"));
    console.log(sh("for u in nerdflix-server nerdflix-screen; do systemd-analyze security --no-pager $u | tail -1; done"));
    ok("the server cannot read the sign-ins on websites", sh("runuser -u nerdflix -- ls /var/lib/nerdflix-kiosk/browser 2>&1").includes("denied"));
    ok("nor the screen the server's data", sh("runuser -u nerdflix-kiosk -- ls /var/lib/nerdflix 2>&1").includes("denied"));
    ok("Chromium's own sandbox is on", sh("for p in $(pgrep -f type=renderer); do grep Seccomp: /proc/$p/status; done | sort -u").trim().endsWith("2"));
  },
  async tv() { // labwc adds a second screen the way a TV would appear
    const rc = "/usr/share/nerdflix-os/labwc/rc.xml";
    sh(`cp ${rc} /run/rc.xml; sed 's#<keyboard>#<keyboard><keybind key="W-F5"><action name="VirtualOutputAdd" output_name="TV"/></keybind><keybind key="W-F6"><action name="VirtualOutputRemove"/></keybind>#' ${rc} > /run/rc2.xml; mount --bind /run/rc2.xml ${rc}; pkill -HUP -x labwc`);
    await wait(1500); keys("meta_l-f5"); await wait(3000);
    ok("sees a TV", (await os("screen")).tv === true);
    for (const [to, want] of [["both", "both"], ["tv", "TV"], ["own", "Virtual-1"]]) {
      const reply = await os("show", { to }); await wait(4000);
      const state = sh("runuser -u nerdflix-kiosk -- env XDG_RUNTIME_DIR=/run/user/$(id -u nerdflix-kiosk) WAYLAND_DISPLAY=wayland-0 wlr-randr | grep -E '^[^ ]|Enabled' | paste - - | grep 'yes' | cut -d' ' -f1; pgrep -xc wl-mirror").split("\n");
      ok("shows on " + to, !reply?.error && (to === "both" ? state.length === 3 && state[2] === "1" : state.length === 2 && state[0] === want), JSON.stringify([reply, state]));
    }
    keys("meta_l-f6"); await wait(1500);
    sh(`umount ${rc}; pkill -HUP -x labwc`);
  },
  async install() { // with INSIDE=8G
    await settings();
    const box = panel("Install on this computer"), ask = page.locator(".os-dialog");
    await box.getByRole("button", { name: "Install" }).waitFor();
    await tap(box.getByRole("button", { name: "Install" }));
    await ask.getByLabel("I have no more use for what is on it").check();
    await shot("install");
    await tap(ask.getByRole("button", { name: "Erase and install" }));
    await box.getByText(/Copying/).first().waitFor({ timeout: 60000 });
    await shot("installing");
    await box.getByText("Nerdflix OS is installed").waitFor({ timeout: 900000 });
    ok("installs on the drive inside", true);
    await shot("installed");
  },
  async elsewhere() { // needs a second Nerdflix on port 8790 of the computer that runs the emulator
    const there = `http://${host()}:8790`, library = async () => { await settings(); return panel("Library"); };
    let box = await library();
    await tap(box.getByRole("button", { name: /^Show another/ }));
    await page.getByLabel("Address, such as").fill(there.replace("http://", ""));
    await wait(3000); // the on-screen keyboard moves the box
    await tap(page.getByRole("button", { name: "Connect" }));
    await wait(15000);
    for (const end = Date.now() + 90000; Date.now() < end; await wait(1500)) {
      page = await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 5000 }).then(b => b.contexts()[0].pages().find(p => p.url().startsWith(there)), () => null);
      if (page) break;
    }
    ok("shows the other Nerdflix", !!page);
    ok("its own server rests", sh("systemctl is-active nerdflix-server") !== "active");
    await page?.locator("body").waitFor(); await wait(12000);
    await shot("elsewhere");
    ok("and keeps the device controls", (await os("status")).clock !== undefined || !(await os("status")).error, JSON.stringify(await os("status")));
    await tap(page.getByRole("button", { name: /own library/ }));
    await wait(15000);
    for (const end = Date.now() + 90000; Date.now() < end; await wait(1500)) {
      page = await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 5000 }).then(b => b.contexts()[0].pages().find(p => p.url().startsWith("http://127.0.0.1:8080")), () => null);
      if (page) break;
    }
    await wait(9000);
    await tap("Sign in as the owner of this device");
    await connect();
    ok("goes back to its own library", page.url().startsWith("http://127.0.0.1:8080") && sh("systemctl is-active nerdflix-server") === "active");
  },
  async portal() { // a Wi-Fi that answers every website with its own page, as hotels do
    sh("printf '[connectivity]\nuri=http://" + host() + ":8781/\nresponse=something else\n' > /etc/NetworkManager/conf.d/99-test.conf; systemctl reload NetworkManager; sleep 2; nmcli networking connectivity check");
    const state = sh("nmcli networking connectivity");
    ok("notices a sign-in page", state === "portal", state);
    sh("rm /etc/NetworkManager/conf.d/99-test.conf; systemctl reload NetworkManager");
  },
  async inside() { // after install, started without the stick
    ok("runs from the drive inside", /^\/dev\/sd|^\/dev\/nvme/.test(sh("findmnt -no SOURCE /")) && sh("lsblk -dno TRAN $(lsblk -no PKNAME $(findmnt -no SOURCE /) | sed 's#^#/dev/#')").trim() !== "usb", sh("findmnt -no SOURCE /"));
    ok("with everything set up", await page.locator(".os-welcome").count() === 0 && sh("timedatectl show -p Timezone --value") === "America/Mexico_City");
    ok("and no longer offers to install", !(await os("install-choices")).stick);
    ok("nothing failed", sh("systemctl --failed --no-legend --plain") === "", sh("systemctl --failed --no-legend"));
    await shot("inside");
  },
  async reset() {
    const code = sh("cat /etc/nerdflix/admin_token");
    await os("reset").catch(() => {});
    await wait(25000);
    await connect();
    ok("starting over gives a new device", await page.locator(".os-welcome").count() === 1 && sh("cat /etc/nerdflix/admin_token") !== code);
  },
  async power() {
    const may = sh("for a in Suspend Reboot PowerOff; do runuser -u nerdflix-kiosk -- busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager Can$a; done");
    ok("sleep, restart and off are allowed", may.split("\n").filter(x => x.includes("yes")).length === 3, may);
    ok("other system jobs are not", sh("runuser -u nerdflix-kiosk -- systemctl --no-ask-password stop nerdflix-server; runuser -u nerdflix-kiosk -- systemctl --no-ask-password start 'nerdflix-admin@../x.service'; systemctl is-active nerdflix-server").endsWith("active"));
    const before = sh("cat /proc/sys/kernel/random/boot_id");
    await tap(page.locator(".os-tray"));
    await tap(page.locator(".os-sheet").getByText("Restart"));
    await wait(25000);
    await connect();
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
