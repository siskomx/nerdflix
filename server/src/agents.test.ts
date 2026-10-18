import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHub, agentByToken, createAgent, initAgents } from "./agents.js";
import { hdhrStreamUrl } from "./logic/hdhr.js";
import { buildApp } from "./app.js";
import { HlsManager } from "./hls.js";
import { getSetting, openDb } from "./library.js";

const text = async (s: AsyncIterable<Buffer | string>) => { let o = ""; for await (const c of s) o += c; return o; };

test("agent tokens: only the hash is stored, a wrong token finds nothing", () => {
  const d = openDb(":memory:"); initAgents(d);
  const a = createAgent(d, "Maria")!;
  assert.equal(agentByToken(d, a.token)?.name, "Maria");
  assert.equal(agentByToken(d, a.token + "x"), undefined);
  assert.equal(JSON.stringify(d.prepare("SELECT * FROM agents").all()).includes(a.token), false);
  assert.equal(createAgent(d, "  "), undefined);
});

test("hub: request reaches a waiting agent and the streamed answer comes back; offline and silent agents fail fast", async () => {
  const hub = new AgentHub(Date.now, 80);
  await assert.rejects(hub.request(1, "/hdhr/x"), /offline/);
  const waiting = hub.poll(1, 1000); // the agent is polling
  const asked = hub.request(1, "/hdhr/lineup.json");
  const job = (await waiting)!;
  assert.equal(job.path, "/hdhr/lineup.json");
  assert.equal(hub.answer(2, job.id, 200, "x", Readable.from(["no"])), false); // another agent cannot answer it
  assert.equal(hub.answer(1, job.id, 200, "application/json", Readable.from(["[1,", "2]"])), true);
  const r = await asked;
  assert.equal(await text(r.body), "[1,2]");
  await assert.rejects(hub.request(1, "/hdhr/late"), /did not answer/); // online (it just polled) but never takes the job
  assert.equal(await hub.poll(1, 10), undefined); // timed-out job was dropped from the queue
});

test("hdhrStreamUrl: bare device keeps port 5004, a relay path is streamed from under that path", () => {
  assert.equal(hdhrStreamUrl("http://192.168.1.50", "7.1"), "http://192.168.1.50:5004/auto/v7.1");
  assert.equal(hdhrStreamUrl("http://127.0.0.1:8080/agent-relay/k/3/hdhr", "7.1"), "http://127.0.0.1:8080/agent-relay/k/3/hdhr/auto/v7.1");
});

test("end to end: an agent that only dials out serves its HDHomeRun lineup and a stream through the relay route", async () => {
  const port = await new Promise<number>((res) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
  const tmp = mkdtempSync(join(tmpdir(), "hmp-agent-")); writeFileSync(join(tmp, "index.html"), "x");
  const db = openDb(":memory:");
  const { app } = await buildApp({ db, mediaRoot: tmp, webDir: tmp, dataDir: tmp, adminToken: "ADMIN", hls: new HlsManager({ baseDir: join(tmp, "hls"), encoder: "libx264", idleMs: 600_000, ffmpeg: undefined }), port });
  await app.listen({ host: "127.0.0.1", port });
  const ac = new AbortController();
  const base = `http://127.0.0.1:${port}`, adm = { authorization: "Bearer ADMIN", "content-type": "application/json" };
  try {
    const made = await (await fetch(`${base}/api/agents`, { method: "POST", headers: adm, body: JSON.stringify({ name: "Maria" }) })).json() as { id: number; token: string };
    assert.equal((await fetch(`${base}/api/agent/poll`, { headers: { authorization: "Bearer nope" } })).status, 401);

    const pages: Record<string, string> = {
      "/hdhr/discover.json": JSON.stringify({ FriendlyName: "HDHR", TunerCount: 2 }),
      "/hdhr/lineup.json": JSON.stringify([{ GuideNumber: "7.1", GuideName: "ABC" }, { GuideNumber: "9.1", GuideName: "NBC" }]),
      "/hdhr/auto/v7.1": "TSDATA",
    };
    const agentLoop = (async () => { // what the desktop app does
      while (!ac.signal.aborted) {
        const r = await fetch(`${base}/api/agent/poll`, { headers: { authorization: `Bearer ${made.token}` }, signal: ac.signal }).catch(() => undefined);
        if (!r || r.status !== 200) continue;
        const job = await r.json() as { id: string; path: string; method?: string; range?: string };
        const file = job.path === "/fs/Family/a%20b.mp4"; // a shared file: answers ranges and HEAD like the desktop app
        const body = file ? (job.method === "HEAD" ? "" : job.range ? "234" : "0123456789") : pages[job.path];
        const meta = file ? JSON.stringify({ length: job.method === "HEAD" ? 10 : job.range ? 3 : 10, range: job.range ? "bytes 2-4/10" : undefined, modified: "Wed, 01 Jan 2025 00:00:00 GMT" }) : undefined;
        await fetch(`${base}/api/agent/jobs/${job.id}`, { method: "POST", headers: { authorization: `Bearer ${made.token}`, "content-type": "application/octet-stream", "x-status": body !== undefined ? (job.range ? "206" : "200") : "404", "x-type": file ? "video/mp4" : "application/json", ...(meta ? { "x-meta": meta } : {}) }, body: body ?? "" }).catch(() => {}); // a HEAD answer is cancelled once the headers are out
      }
    })();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(((await (await fetch(`${base}/api/agents`, { headers: adm })).json()) as { online: boolean }[])[0].online, true);

    const added = await (await fetch(`${base}/api/agents/${made.id}/hdhomerun`, { method: "POST", headers: adm, body: "{}" })).json() as { source: number; channels: number };
    assert.equal(added.channels, 2, JSON.stringify(added));
    const key = getSetting(db, "agent_relay_key");
    assert.equal((await fetch(`${base}/agent-relay/wrong/${made.id}/hdhr/auto/v7.1`)).status, 404);
    assert.equal(await (await fetch(`${base}/agent-relay/${key}/${made.id}/hdhr/auto/v7.1`)).text(), "TSDATA");
    assert.equal((await fetch(`${base}/agent-relay/${key}/${made.id}/hdhr/../x`)).status, 400);
    assert.equal((await fetch(`${base}/agent-relay/${key}/${made.id}/fs/Family/..%2fx`)).status, 400);
    assert.equal((await fetch(`${base}/agent-relay/${key}/${made.id}/etc/passwd`)).status, 400); // only hdhr/ and fs/ are reachable
    const part = await fetch(`${base}/agent-relay/${key}/${made.id}/fs/Family/a%20b.mp4`, { headers: { range: "bytes=2-4" } });
    assert.deepEqual([part.status, part.headers.get("content-range"), part.headers.get("content-length"), await part.text()], [206, "bytes 2-4/10", "3", "234"]);
    const head = await fetch(`${base}/agent-relay/${key}/${made.id}/fs/Family/a%20b.mp4`, { method: "HEAD" });
    assert.deepEqual([head.status, head.headers.get("content-length"), head.headers.get("accept-ranges"), head.headers.get("content-type")], [200, "10", "bytes", "video/mp4"]);

    assert.equal((await fetch(`${base}/api/agents/${made.id}`, { method: "DELETE", headers: { authorization: "Bearer ADMIN" } })).status, 200);
    assert.equal((db.prepare("SELECT count(*) n FROM live_sources").get() as { n: number }).n, 0);
    ac.abort(); await agentLoop.catch(() => {});
  } finally { ac.abort(); await app.close(); }
});
