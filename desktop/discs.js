// Optical drives: find them, notice a disc going in or out, say what kind it is, and hand it to mpv.
const { readdirSync } = require("node:fs");
const { execFile, spawn } = require("node:child_process");
const { join } = require("node:path");

/** What is on a disc (or folder / mounted image), from its top-level entries. */
function classify(entries) {
  const e = entries.map((n) => n.toUpperCase());
  if (e.includes("BDMV")) return "bluray";
  if (e.includes("VIDEO_TS")) return "dvd";
  if (e.some((n) => n.endsWith(".CDA"))) return "audio";
  return e.length ? "data" : "empty";
}

/** Drive letters of the machine's optical drives, e.g. ["D:"]. */
function driveLetters() {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", "(Get-CimInstance Win32_CDROMDrive | Select-Object -ExpandProperty Drive) -join ','"], { timeout: 15000, windowsHide: true },
      (err, out) => resolve(err ? [] : String(out).trim().split(",").filter(Boolean)));
  });
}

/** Top-level entries of a drive, or null when no disc is in it. */
function peek(drive, read = readdirSync) {
  try { return read(drive.replace(/[\\/]?$/, "\\")); } catch { return null; }
}

/** mpv arguments for a source: a drive ("D:"), a folder, or an image file. dvdnav keeps the DVD menus working. */
function mpvArgs(type, source) {
  const dev = source.replace(/^([A-Za-z]:)$/, "$1\\");
  if (type === "dvd") return ["--dvd-device=" + dev, "dvdnav://"];
  if (type === "bluray") return ["--bluray-device=" + dev, "bd://"];
  throw new Error("cannot play a " + type + " disc");
}

function play(mpv, type, source, spawnFn = spawn) {
  const child = spawnFn(mpv, ["--force-window=yes", "--title=Nerdflix", ...mpvArgs(type, source)], { stdio: "ignore", detached: false });
  child.on?.("error", () => {});
  return child;
}

/** Polls the drives; calls `on({ drive, type })` when a disc appears and `on({ drive, type: null })` when it leaves. Returns a stop function. */
function watch(drives, on, ms = 2500, read = readdirSync) {
  const state = new Map();
  const tick = () => {
    for (const d of drives) {
      const e = peek(d, read), type = e ? classify(e) : null;
      const prev = state.get(d);
      if (prev !== type) { state.set(d, type); if (!(prev === undefined && type === null)) on({ drive: d, type }); } // no event for a drive that starts out empty
    }
  };
  tick();
  const t = setInterval(tick, ms);
  return () => clearInterval(t);
}

module.exports = { classify, driveLetters, peek, mpvArgs, play, watch };
