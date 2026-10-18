import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { scanAll } from "./libraries.js";

// Runs one scanAll on its own connection so the directory walk never blocks the server's event loop.
const db = new DatabaseSync(workerData.file);
db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;");
try { parentPort!.postMessage({ result: scanAll(db, workerData.mediaRoot) }); }
catch (e) { parentPort!.postMessage({ error: (e as Error).message }); }
finally { db.close(); }
