// Finds the helper programs the disc features use. Nothing is bundled or downloaded here; this only reports what is installed.
const { existsSync } = require("node:fs");
const { join, delimiter } = require("node:path");

const WANTED = {
  mpv: { files: ["mpv.exe"], for: "play DVD / Blu-ray discs", winget: "shinchiro.mpv" },
  ffmpeg: { files: ["ffmpeg.exe"], for: "convert and rip audio CDs", winget: "Gyan.FFmpeg" },
  makemkv: { files: ["makemkvcon64.exe", "makemkvcon.exe"], for: "rip DVD / Blu-ray (including encrypted) to MKV", winget: "GuinpinSoft.MakeMKV" },
  cyanrip: { files: ["cyanrip.exe"], for: "rip audio CDs to FLAC", winget: "cyanreg.cyanrip" },
  handbrake: { files: ["HandBrakeCLI.exe"], for: "re-encode ripped video to a smaller size", winget: "HandBrake.HandBrake.CLI" },
};

function extraDirs(env) {
  const pf = [env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean), local = env.LOCALAPPDATA;
  return [...pf.flatMap((p) => [join(p, "MakeMKV"), join(p, "HandBrake"), join(p, "mpv"), join(p, "MPV Player"), join(p, "VideoLAN", "VLC"), join(p, "ffmpeg", "bin")]),
    ...(local ? [join(local, "Microsoft", "WinGet", "Links"), join(local, "Programs", "mpv")] : [])];
}

/** { name: { found: "C:\path\x.exe" | null, for, winget } } for every wanted tool. */
function checkTools(env = process.env) {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean).concat(extraDirs(env));
  const out = {};
  for (const [name, t] of Object.entries(WANTED)) {
    let found = null;
    for (const d of dirs) { const f = t.files.map((n) => join(d, n)).find(existsSync); if (f) { found = f; break; } }
    out[name] = { found, for: t.for, winget: t.winget };
  }
  return out;
}

module.exports = { checkTools };
