const { copyFileSync, mkdirSync } = require("node:fs");
const { dirname, join } = require("node:path");

const output = join(__dirname, "device-web");
for (const asset of ["local.html", "local.js", "device-library.js", "device-library.css", "library-engine.js",
  "library-wasm/library_core.js", "library-wasm/library_core_bg.wasm"]) {
  const target = join(output, asset);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(__dirname, "..", "web", asset), target);
}
copyFileSync(join(output, "library-wasm", "library_core.js"), join(output, "library-wasm", "library_core.mjs"));
mkdirSync(join(__dirname, "native-runtime"), { recursive: true });
