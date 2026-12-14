let engine;
export async function browserBatch(request) {
  engine ??= import("./library-wasm/library_core.js").then(async module => {
    const url = new URL("./library-wasm/library_core_bg.wasm", import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw Error("Library Wasm unavailable");
    const module_or_path = response.headers.get("content-type") === "application/wasm" ?
      response : await response.arrayBuffer();
    await module.default({ module_or_path });
    return module.batch;
  });
  return JSON.parse((await engine)(JSON.stringify(request)));
}
