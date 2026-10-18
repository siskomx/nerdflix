// Runs one game with EmulatorJS. The emulator is NOT bundled (see README, "Retro games"): it is read from /vendor/emulatorjs/.
// Cores are LGPL/GPL; no ROMs or BIOS files ship with this project.
import { api } from "./api.js";

const DATA = "/vendor/emulatorjs/data/";
const msg = (t) => { const m = document.getElementById("msg"); m.textContent = t; m.hidden = false; };

try {
  const g = await api("/api/games/" + new URLSearchParams(location.search).get("id"));
  if (!(await fetch(DATA + "loader.js", { method: "HEAD" })).ok) throw new Error("The emulator is not installed on this server. See the README, section Retro games.");
  const saved = await api(`/api/games/${g.id}/state`).catch(() => null);
  Object.assign(window, {
    EJS_player: "#game", EJS_core: g.core, EJS_gameUrl: g.rom, EJS_gameName: g.title, EJS_pathtodata: DATA, EJS_startOnLoaded: true,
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
  document.body.append(s);
} catch (e) { msg(e.message); }
