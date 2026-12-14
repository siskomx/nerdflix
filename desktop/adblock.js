const { readFile, rename, rm, stat, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const LIST = "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext";
const MAX_BYTES = 1024 * 1024;
const FRESH_MS = 7 * 86_400_000;

async function createBrowserFilter(
  directory = join(__dirname, "device-web", "library-wasm"), moduleName = "library_core.mjs",
) {
  const { batch, initSync } = await import(pathToFileURL(join(directory, moduleName)).href);
  initSync({ module: await readFile(join(directory, "library_core_bg.wasm")) });
  function dispatch(op, values) {
    const response = JSON.parse(batch(JSON.stringify({ version: 1, generation: 1, op, ...values })));
    if (!response.result) throw Error("The shared browser filter is unavailable.");
    return response.result;
  }
  return {
    navigation(url, shield, page = null, redirect = false) {
      const result = dispatch("browser_navigation", { url, page, shield, redirect });
      return result.allowed ? result.url : null;
    },
    blocked(url, mainFrame = false) {
      return dispatch("browser_resource", { url, main_frame: mainFrame }).blocked;
    },
    install(hosts) {
      return dispatch("browser_filter_load", { hosts }).count > 0;
    },
  };
}

async function loadCachedHosts(file, filter) {
  try {
    const { size, mtimeMs } = await stat(file);
    return size <= MAX_BYTES && filter.install(await readFile(file, "utf8")) && Date.now() - mtimeMs < FRESH_MS;
  } catch { return false; }
}

async function refreshHosts(file, filter) {
  const temporary = file + ".new";
  try {
    const response = await fetch(LIST, { signal: AbortSignal.timeout(7_000) });
    if (!response.ok || !response.body) return false;
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) return false;
      chunks.push(chunk);
    }
    const list = Buffer.concat(chunks).toString("utf8");
    if (!filter.install(list)) return false;
    await writeFile(temporary, list);
    await rename(temporary, file);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    return false;
  }
}

module.exports = { createBrowserFilter, loadCachedHosts, refreshHosts };
