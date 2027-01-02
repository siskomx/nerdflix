// Walks through the device controls in a plain browser, with a stand-in for the device. Needs Playwright and a running server:
//   node nerdflix-os/test/controls.js http://127.0.0.1:8080 ADMIN_TOKEN [FOLDER FOR SCREENSHOTS]
const { chromium } = require("playwright");
const [url, token, shots] = process.argv.slice(2);

// Runs in the page before Nerdflix does, like the extension.
function device(token) {
  const KEY = "fake.device", d = JSON.parse(sessionStorage.getItem(KEY) || "null") || { asks: [], ready: false, wifi: null, volume: 40, muted: false, brightness: 70, battery: 80, charging: false, drives: 0, saved: [], on: true, streaming: false, sharing: false, idle: 10, turn: "auto", scale: 1, keyboard: "us", zone: "Etc/UTC" };
  window.fake = d;
  const keep = () => sessionStorage.setItem(KEY, JSON.stringify(d));
  const drives = () => [...Array(d.drives)].map(() => ({ device: "/dev/sdb1", disk: "/dev/sdb", name: "Holiday films", size: 64e9, folder: "/media/HOLIDAY" }));
  const does = {
    status: () => d, "sign-in": () => token, ready: () => { d.ready = true; }, screen: () => d,
    about: () => ({ version: "0.2.15", model: "Test laptop", base: "Debian", memory: 4e9, code: "abcd-efgh", local: true, sharing: d.sharing, streaming: d.streaming, update: {} }),
    wifi: () => ({ card: true, on: d.on, networks: d.on ? [["Home", 82, false], ["A network with a remarkably long name", 55, false], ["Cafe", 30, true]].map(([name, signal, open]) => ({ name, signal, open, on: d.wifi === name, saved: d.saved.includes(name) })) : [] }),
    "wifi-power": a => { d.on = a.on; if (!a.on) d.wifi = null; },
    "wifi-join": a => { if (a.name === "Home" && a.password !== "right" && !d.saved.includes("Home")) throw Error("The password is not right."); d.wifi = a.name; d.saved.push(a.name); },
    "wifi-leave": () => { d.wifi = null; }, "wifi-forget": a => { d.wifi = null; d.saved = d.saved.filter(n => n !== a.name); },
    volume: a => { d.volume = a.level; d.muted = false; }, mute: a => { d.muted = a.on; }, brightness: a => { d.brightness = a.level; },
    outputs: () => [{ id: 1, name: "Speakers", on: true }, { id: 2, name: "TV", on: false }], output: () => null,
    bluetooth: () => ({ card: true, on: true, devices: [{ address: "x", name: "Headphones", paired: true, on: false }] }), "bluetooth-join": () => null,
    drives, eject: () => { d.drives = 0; }, clock: () => ({ zone: d.zone, zones: ["America/Mexico_City", "Europe/Amsterdam"] }), zone: a => { d.zone = a.to; },
    keyboards: () => ({ now: d.keyboard, all: [["us", "English (US)"], ["latam", "Spanish (Latin American)"]] }), keyboard: a => { d.keyboard = a.to; },
    idle: a => { d.idle = a.minutes; }, turn: a => { d.turn = a.to; }, scale: a => { d.scale = a.to; },
    streaming: a => { d.streaming = a.on; }, sharing: a => { d.sharing = a.on; }, "update-check": () => ({}), sleep: () => null,
  };
  addEventListener("message", async event => {
    const { nerdflixOs: id, ask } = event.data ?? {};
    if (!id) return;
    await new Promise(next => setTimeout(next, ask.scan ? 1000 : 30));
    let reply;
    try { if (!does[ask.do]) throw Error("not in the stand-in: " + ask.do); reply = { value: does[ask.do](ask) }; } catch (error) { reply = { error: error.message }; }
    if (!["status", "screen", "about"].includes(ask.do)) d.asks.push(ask);
    keep();
    postMessage({ nerdflixOsReply: id, ...structuredClone(reply) }, location.origin);
  });
  const mark = () => document.documentElement ? document.documentElement.dataset.nerdflixOs = "1" : setTimeout(mark);
  mark();
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  await context.addInitScript(device, token);
  const page = await context.newPage(), errors = [];
  let failed = 0;
  page.setDefaultTimeout(6000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.dismiss());
  const ok = (name, value) => { console.log(value ? "ok  " : "FAIL", name); if (!value) failed++; };
  const shot = name => shots && page.screenshot({ path: `${shots}/${name}.png` });
  const asked = what => page.evaluate(what => fake.asks.filter(ask => ask.do === what).at(-1), what);
  const click = name => page.getByRole("button", { name }).filter({ visible: true }).first().click();

  await page.goto(url + "/?device");
  const welcome = page.locator(".os-welcome");
  await welcome.waitFor();
  ok("signs itself in", await page.evaluate(() => !document.body.classList.contains("signed-out")));
  await welcome.getByText("Home").waitFor();
  await shot("welcome-wifi");
  await welcome.getByRole("button", { name: /^Home/ }).click();
  await welcome.getByLabel("Wi-Fi password").fill("wrong");
  await page.waitForTimeout(1200);
  ok("a search in the background keeps what was typed", await welcome.getByLabel("Wi-Fi password").inputValue() === "wrong");
  await welcome.getByRole("button", { name: "Connect" }).click();
  ok("a wrong password is explained", await welcome.getByText("The password is not right.").isVisible().catch(() => false) || await welcome.getByText("The password is not right.").waitFor().then(() => true, () => false));
  await shot("welcome-wrong");
  await welcome.getByLabel("Wi-Fi password").fill("right");
  await welcome.getByLabel("Wi-Fi password").press("Enter");
  await welcome.getByLabel("Time zone").selectOption("America/Mexico_City");
  await page.waitForTimeout(200);
  ok("joining moves to the next step", (await asked("zone"))?.to === "America/Mexico_City");
  await shot("welcome-clock");
  await welcome.getByRole("button", { name: "Next" }).click();
  await welcome.getByText("Turn on paid streaming").waitFor();
  await shot("welcome-streaming");
  await welcome.getByRole("button", { name: "Start watching" }).click();
  await welcome.waitFor({ state: "detached" });
  const done = page.getByRole("button", { name: "Done" }); // languages, asked on any new profile
  await done.click().catch(() => {});

  await page.reload();
  await page.locator(".os-tray").waitFor();
  await page.waitForTimeout(800);
  ok("the welcome comes once", !(await welcome.count()));
  await shot("home");
  await page.locator(".os-tray").click();
  const sheet = page.locator(".os-sheet");
  await sheet.getByLabel("Volume").fill("65");
  await sheet.getByLabel("Brightness").fill("30");
  await page.waitForTimeout(300);
  ok("sliders", (await asked("volume"))?.level === 65 && (await asked("brightness"))?.level === 30);
  const box = await sheet.boundingBox();
  ok("quick settings fit the screen", box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 800);
  await page.waitForTimeout(300);
  await shot("quick");
  await sheet.getByText("Sound").click();
  await page.waitForTimeout(200);
  ok("mute", (await asked("mute"))?.on === true);
  await page.evaluate(() => { fake.drives = 1; fake.battery = 9; });
  await page.getByText("USB drive opened").or(page.getByText("Plug in the charger")).first().waitFor();
  ok("notices a drive and a low battery", await page.locator(".os-battery.low").count() === 1);
  await sheet.getByText("All settings").click();
  await page.getByRole("heading", { name: "Wi-Fi" }).waitFor();
  ok("sheet closes, settings open", !(await sheet.count()) && page.url().endsWith("#/settings/device"));
  await page.getByText("Holiday films").waitFor();
  await shot("settings");
  await page.getByLabel("Switch the screen off").selectOption("30");
  await page.getByLabel("Direction").selectOption("90");
  await page.getByLabel("Size of everything").selectOption("1.5");
  await page.getByLabel("Keyboard", { exact: true }).selectOption("latam");
  await page.waitForTimeout(200);
  ok("screen and keyboard choices", (await asked("idle"))?.minutes === 30 && (await asked("turn"))?.to === "90" && (await asked("scale"))?.to === 1.5 && (await asked("keyboard"))?.to === "latam");
  await click("Eject");
  await page.getByText("You can unplug Holiday films now.").waitFor();
  await page.getByLabel("Let other devices on this network use this library").check();
  await click("Show");
  ok("maintenance code", await page.getByText("abcd-efgh").isVisible());
  for (const [width, height] of [[800, 1280], [1024, 600], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300);
    ok(`nothing sticks out at ${width}x${height}`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const small = await page.$$eval(".os-panel :is(button, select, input[type=range]), .os-tray", all => all.filter(x => x.offsetParent && x.getBoundingClientRect().height < 40).map(x => x.textContent || x.ariaLabel));
    ok(`finger-sized at ${width}x${height} ${small}`, !small.length);
    await shot(`settings-${width}`);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.nerdflixOs; });
  ok("no script errors " + errors, !errors.length);
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error("FAIL", error.message); process.exit(1); });
