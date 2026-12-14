// Runs one game with EmulatorJS. The emulator is NOT bundled (see README, "Retro games"): it is read from /vendor/emulatorjs/.
// Cores are LGPL/GPL; no ROMs or BIOS files ship with this project.
import { api, getProfile, getToken } from "./api.js";

const DATA = "/vendor/emulatorjs/data/";
const status = document.getElementById("msg");
const msg = (text) => { status.textContent = text; status.hidden = false; };
const launch = new AbortController();
window.addEventListener("pagehide", () => launch.abort(), { once: true });

try {
  const { signal } = launch, profile = getProfile(), token = getToken();
  const path = "/api/games/" + new URLSearchParams(location.search).get("id");
  let g = await api(path, { signal });
  if (!(await fetch(DATA + "loader.js", { method: "HEAD", signal })).ok) throw new Error("The emulator is not installed on this server. See the README, section Retro games.");
  const version = fetch(DATA + "version.json", { signal }).then((reply) => reply.ok ? reply.json() : null).catch(() => null);
  msg("Loading game…");
  let response = await fetch(g.rom, { signal });
  if (response.status === 401) {
    await response.body?.cancel();
    g = await api(path, { signal });
    response = await fetch(g.rom, { signal });
  }
  if (!response.ok) throw new Error(`Could not load the ROM (${response.status})`);
  const release = await version;
  const [major, minor, patch] = String(release?.version ?? "").split(/[.-]/, 3).map(Number);
  let rom = g.rom;
  // EmulatorJS 4.1.1 added File inputs. Older loaders still receive the renewed URL.
  if (major > 4 || (major === 4 && (minor > 1 || (minor === 1 && patch >= 1)))) {
    const extension = new URL(g.rom, location.href).pathname.match(/\.[a-z0-9]+$/i)?.[0] ?? "";
    const filename = g.title.replace(/[\\/]/g, "_") + extension;
    rom = new File([await response.blob()], filename);
  } else {
    await response.body?.cancel();
  }
  const saved = await api(`/api/games/${g.id}/state`, { signal }).catch(() => null);
  if (signal.aborted) throw new Error("Launch closed");
  if (profile !== getProfile() || token !== getToken()) throw new Error("Sign-in changed while loading the game");
  Object.assign(window, {
    EJS_player: "#game", EJS_core: g.core, EJS_gameUrl: rom, EJS_gameName: g.title, EJS_pathtodata: DATA, EJS_startOnLoaded: true,
    EJS_onGameStart: async () => {
      if (saved) window.EJS_emulator.gameManager.loadState(Uint8Array.from(atob(saved.data), (c) => c.charCodeAt(0)));
    },
    // Saving a state (the emulator's own menu or its hotkey) stores it on the server for this profile.
    EJS_onSaveState: async ({ state }) => {
      let bin = "";
      for (let i = 0; i < state.length; i += 0x8000) bin += String.fromCharCode(...state.subarray(i, i + 0x8000));
      await api(`/api/games/${g.id}/state`, { method: "PUT", body: { data: btoa(bin) } }).catch((e) => msg("Could not save: " + e.message));
    },
  });
  const s = document.createElement("script");
  s.src = DATA + "loader.js";
  status.hidden = true;
  document.body.append(s);
} catch (e) { if (!launch.signal.aborted) msg(e.message); }
