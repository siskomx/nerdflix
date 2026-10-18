import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { scanAll } from "./libraries.js";

type ScanResult = ReturnType<typeof scanAll>;
let running: Promise<ScanResult> | undefined;

/**
 * scanAll off the main thread: it walks the whole media share with blocking fs calls, which froze every request (video segments included).
 * One scan at a time; a second call shares the running one. An in-memory database cannot be shared with a worker, so that case (tests) runs inline.
 */
export function scanAsync(d: DatabaseSync, mediaRoot: string): Promise<ScanResult> {
  const file = (d.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((r) => r.name === "main")?.file;
  if (!file) return Promise.resolve().then(() => scanAll(d, mediaRoot));
  return running ??= new Promise<ScanResult>((resolve, reject) => {
    const w = new Worker(new URL("./scanWorker.ts", import.meta.url), { workerData: { file, mediaRoot } });
    w.once("message", (m: { result?: ScanResult; error?: string }) => (m.error != null ? reject(new Error(m.error)) : resolve(m.result!)));
    w.once("error", reject);
    w.once("exit", (c) => c !== 0 && reject(new Error(`scan worker exited with ${c}`)));
  }).finally(() => { running = undefined; });
}
