// Sharing agent: dials OUT to the server (no inbound port, no VPN) and answers for this network's HDHomeRun.
// Live TV is transcoded here, on the member's PC, so only a small H.264 stream goes up the member's upload link.
// Pure Node (no Electron) so it can be tested; main.js starts it and shows its state.
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const fs = require("node:fs");
const path = require("node:path");
const { pickEndpoint } = require("./ladder");

/** ffmpeg arguments: HDHomeRun MPEG-TS in, 720p H.264 + AAC MPEG-TS out on stdout. `encoder` may be h264_nvenc / h264_qsv / h264_amf. */
function transcodeArgs(url, { encoder = "libx264", kbps = 3000 } = {}) {
  const v = encoder === "libx264" ? ["-preset", "veryfast", "-tune", "zerolatency"] : [];
  return ["-hide_banner", "-loglevel", "error", "-nostdin", "-fflags", "+genpts+discardcorrupt", "-rw_timeout", "15000000", "-i", url,
    "-map", "0:v:0?", "-map", "0:a:0?", "-sn", "-dn", "-vf", "yadif,scale=-2:min(720\\,ih)", "-c:v", encoder, ...v,
    "-b:v", kbps + "k", "-maxrate", Math.round(kbps * 1.2) + "k", "-bufsize", kbps * 2 + "k", "-g", "60", "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-f", "mpegts", "pipe:1"];
}

/** HDHomeRun devices on this network, via SiliconDust's discover service (no UDP broadcast needed). [{ id, base }] */
async function discoverHdhr(f = fetch) {
  const r = await f("https://api.hdhomerun.com/discover", { signal: AbortSignal.timeout(6000) });
  const j = await r.json();
  return (Array.isArray(j) ? j : []).filter((d) => /^\d{1,3}(\.\d{1,3}){3}$/.test(d?.LocalIP ?? "")).map((d) => ({ id: String(d.DeviceID ?? ""), base: "http://" + d.LocalIP }));
}

const MIME = { mp4: "video/mp4", m4v: "video/mp4", mkv: "video/x-matroska", webm: "video/webm", avi: "video/x-msvideo", mov: "video/quicktime", ts: "video/mp2t",
  mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav", srt: "application/x-subrip", vtt: "text/vtt", jpg: "image/jpeg", png: "image/png" };
const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/**
 * Read-only view of the folders the member chose. `/fs/index.json` lists their names; `/fs/<name>/<path>` is a directory index (links, for rclone's http
 * backend) or a file with Range support. Nothing outside a chosen folder is reachable: names are matched exactly and the real path must stay inside.
 * Returns { status, type, body, meta } or undefined when `p` is not a folder path.
 */
async function serveFolder(folders, p, { method = "GET", range } = {}) {
  const parts = p.split("/").slice(2); // ["", "fs", ...]
  const text = (status, type, str, meta) => ({ status, type, body: Readable.from([Buffer.from(str)]), meta: { length: Buffer.byteLength(str), ...meta } });
  const miss = () => text(404, "text/plain", "not found");
  if (parts[0] === "index.json") return text(200, "application/json", JSON.stringify(folders.map((f) => f.name)));
  let rel;
  try { rel = parts.map(decodeURIComponent); } catch { return miss(); }
  const root = folders.find((f) => f.name === rel[0]);
  if (!root || rel.some((x) => x === ".." || x.includes("/") || x.includes("\\") || x.includes("\u0000") || (x.startsWith(".") && x))) return miss();
  try {
    const base = await fs.promises.realpath(root.dir);
    const full = await fs.promises.realpath(path.join(base, ...rel.slice(1).filter(Boolean)));
    if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return miss(); // a drive root ("C:\\") already ends with the separator
    const st = await fs.promises.stat(full);
    if (st.isDirectory()) {
      const ents = (await fs.promises.readdir(full, { withFileTypes: true })).filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isFile()));
      const html = "<html><body>" + ents.map((e) => `<a href="${encodeURIComponent(e.name)}${e.isDirectory() ? "/" : ""}">${esc(e.name)}${e.isDirectory() ? "/" : ""}</a><br>`).join("") + "</body></html>";
      return text(200, "text/html; charset=utf-8", html, { modified: st.mtime.toUTCString() });
    }
    let start = 0, end = st.size - 1, status = 200, meta = { length: st.size, modified: st.mtime.toUTCString() };
    const m = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
    if (m && (m[1] || m[2]) && st.size) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], end); } else { start = Math.max(0, st.size - +m[2]); }
      if (start > end) return text(416, "text/plain", "bad range", { range: `bytes */${st.size}` });
      status = 206; meta = { ...meta, length: end - start + 1, range: `bytes ${start}-${end}/${st.size}` };
    }
    const type = MIME[path.extname(full).slice(1).toLowerCase()] ?? "application/octet-stream";
    return { status, type, meta, body: method === "HEAD" || !st.size ? Readable.from([]) : fs.createReadStream(full, { start, end }) };
  } catch { return miss(); }
}

const JSON_OK = /^\/hdhr\/(discover|lineup|lineup_status)\.json$/;
const STREAM = /^\/hdhr\/auto\/v(\d{1,4}(?:\.\d{1,3})?)$/;

/**
 * Starts answering. `hdhr` is the device's base URL ("http://192.168.1.50"). Returns { stop(), state() }.
 * onEvent({ online, streams, error }) is called when the connection or the number of live streams changes.
 */
function startAgent({ server, alt = [], onSwitch = () => {}, token, hdhr, folders = [], ffmpeg = "ffmpeg", encoder, kbps, maxStreams = 2, f = fetch, spawnFn = spawn, onEvent = () => {} }) {
  const ctl = new AbortController();
  const auth = { authorization: "Bearer " + token };
  const procs = new Set();
  let online = false, error = "", issue = ""; // issue: the last reply that failed to upload, shown until one succeeds
  const emit = () => onEvent({ online, streams: procs.size, error: error || issue });

  const push = (base, id, status, type, body, meta) => f(`${base}/api/agent/jobs/${id}`, {
    method: "POST", duplex: "half", signal: ctl.signal, body,
    headers: { ...auth, "content-type": "application/octet-stream", "x-status": String(status), "x-type": type, ...(meta ? { "x-meta": JSON.stringify(meta) } : {}) },
  });

  async function handle(job, base) { // `base`: the address this job came from, whatever the ladder has switched to since
    try {
      const m = STREAM.exec(job.path);
      if (job.path.startsWith("/fs/")) {
        const r = await serveFolder(folders, job.path, job);
        // Small answers (listings, subtitles) go up as one fixed-length body: a chunked stream can be cut short by a proxy in between. Big files stream.
        const small = r.meta.length !== undefined && r.meta.length <= 1 << 20;
        await push(base, job.id, r.status, r.type, small ? Buffer.concat(await r.body.toArray()) : Readable.toWeb(r.body), r.meta);
        if (issue) { issue = ""; emit(); }
      } else if (m) {
        if (procs.size >= maxStreams) return void (await push(base, job.id, 503, "text/plain", "all tuners busy").catch(() => {}));
        const host = new URL(hdhr).hostname;
        const p = spawnFn(ffmpeg, transcodeArgs(`http://${host}:5004/auto/v${m[1]}`, { encoder, kbps }), { stdio: ["ignore", "pipe", "ignore"] });
        procs.add(p); emit();
        const done = () => { if (procs.delete(p)) emit(); };
        p.on("exit", done); p.on("error", done);
        try { await push(base, job.id, 200, "video/mp2t", Readable.toWeb(p.stdout)); }
        finally { p.kill(); done(); } // the viewer left (the upload failed) or the stream ended: stop transcoding
      } else if (JSON_OK.test(job.path)) {
        const r = await f(hdhr + job.path.slice(5), { signal: AbortSignal.timeout(8000) });
        await push(base, job.id, r.status, "application/json", Buffer.from(await r.arrayBuffer()));
      } else await push(base, job.id, 404, "text/plain", "not found");
    } catch (e) {
      if (ctl.signal.aborted) return;
      issue = "A reply could not be sent to the server: " + (e.cause?.message || e.message); emit();
      await push(base, job.id, 502, "text/plain", "device unreachable").catch(() => {});
    }
  }

  (async () => {
    let wait = 2000;
    while (!ctl.signal.aborted) {
      try {
        const r = await f(server + "/api/agent/poll", { headers: auth, signal: ctl.signal });
        if (r.status === 401) { error = "The server did not accept the sharing key."; throw new Error(error); }
        if (!r.ok && r.status !== 204) throw new Error("server answered " + r.status);
        if (!online || error) { online = true; error = ""; emit(); }
        wait = 2000;
        if (r.status === 200) void handle(await r.json(), server);
      } catch (e) {
        if (ctl.signal.aborted) break;
        if (!/sharing key/.test(error)) { // unreachable: try the server's other addresses (LAN, public name) before backing off
          const good = await pickEndpoint([server, ...alt], { f });
          if (good && good !== server) { alt = [server, ...alt].filter((u) => u !== good); server = good; onSwitch(good); wait = 2000; continue; }
        }
        if (online || !error) { online = false; error = error || "Cannot reach the server."; emit(); }
        await new Promise((res) => setTimeout(res, wait));
        wait = Math.min(wait * 2, 30_000);
      }
    }
  })();

  return { stop() { ctl.abort(); for (const p of procs) p.kill(); procs.clear(); online = false; emit(); }, state: () => ({ online, streams: procs.size, error }) };
}

module.exports = { startAgent, discoverHdhr, transcodeArgs, serveFolder };
