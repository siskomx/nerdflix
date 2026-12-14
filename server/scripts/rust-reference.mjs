// Entry point used exclusively by rust-replay.mjs in its disposable working directory.
import "tsx/esm";
import { join } from "node:path";
const { buildApp } = await import("../src/app.ts");
const { openDb } = await import("../src/library.ts");
const { HlsManager } = await import("../src/hls.ts");
const { Mounts } = await import("../src/remotes.ts");
const db = openDb(process.env.BENCH_DB || ":memory:");
const { app } = await buildApp({
  db, adminToken: "fixture-only", mediaRoot: process.env.MEDIA_ROOT,
  mounts: process.env.FIXTURE_MOUNTS ? new Mounts(db, process.env.DATA_DIR, join(process.env.DATA_DIR, "remotes")) : undefined,
  webDir: process.env.WEB_DIR, dataDir: process.env.DATA_DIR, lanBase: process.env.PUBLIC_URL,
  port: Number(process.env.PORT), hls: new HlsManager({ baseDir: join(process.env.HLS_DIR, "ts"), encoder: "libx264" }),
});
app.addHook("onResponse", async (req, reply) => {
  if (req.url.endsWith("/me") && reply.statusCode === 200) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(process.env.DATA_DIR, "authenticated"), "ok");
  }
});
const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT) });
if (process.env.BENCH_DB) console.log("Nerdflix listening on " + new URL(address).host);
