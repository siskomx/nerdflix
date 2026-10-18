// Streams local files to the server's POST /api/upload (admin only). Pure Node so it can be tested without Electron.
const { createReadStream, statSync } = require("node:fs");
const { basename } = require("node:path");
const { Readable } = require("node:stream");

const auth = (token) => ({ authorization: "Bearer " + token });
const fail = async (r) => { throw new Error((await r.json().catch(() => ({}))).error || "Error " + r.status); };

async function listLibraries(base, token) {
  const r = await fetch(base + "/api/libraries", { headers: auth(token) });
  if (!r.ok) await fail(r);
  return r.json();
}

/** One file, streamed (never held in memory). `onProgress(sent, total)`; abort with the signal. The server writes a .part file, so a dropped upload leaves nothing broken behind. */
async function uploadFile(base, token, libraryId, path, onProgress = () => {}, signal, name = basename(path)) {
  const size = statSync(path).size;
  let sent = 0;
  const body = Readable.toWeb(createReadStream(path)).pipeThrough(new TransformStream({
    transform(chunk, ctl) { sent += chunk.length; onProgress(sent, size); ctl.enqueue(chunk); },
  }));
  const r = await fetch(`${base}/api/upload?library=${libraryId}&name=${encodeURIComponent(name)}`, {
    method: "POST", headers: { ...auth(token), "content-type": "application/octet-stream", "content-length": String(size) }, body, duplex: "half", signal,
  });
  if (!r.ok) await fail(r);
  return r.json();
}

/** Asks the server to pick up what was uploaded (an empty JSON body is required by Fastify). */
async function scan(base, token) {
  const r = await fetch(base + "/api/scan", { method: "POST", headers: { ...auth(token), "content-type": "application/json" }, body: "{}" });
  if (!r.ok) await fail(r);
  return r.json();
}

module.exports = { listLibraries, uploadFile, scan };
