import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newDirectState, noteOutside, startPortMap } from "./directmap.js";

describe("direct access port mapping", () => {
  it("records a successful mapping and asks for the exact external port", () => {
    const st = newDirectState("https://m.example.com"); let asked: any;
    const open = ((port: number, opts: any, cb: any) => { asked = { port, opts }; cb(null, { via: "natpmp", externalIp: "1.2.3.4", externalPort: 443, close: (f: () => void) => f() }); }) as never;
    const stop = startPortMap(st, { externalPort: 443, internalPort: 443, gateway: "192.168.1.1", open, log: () => {} });
    assert.equal(st.mapped, true); assert.match(st.map, /ok via natpmp/);
    assert.equal(asked.opts.externalPort, 443); assert.equal(asked.opts.exact, true); assert.equal(asked.opts.gateway, "192.168.1.1");
    stop();
  });

  it("reports a refusal and retries later", async () => {
    const st = newDirectState("x"); let calls = 0; const protos: unknown[] = [];
    const open = ((_p: number, o: any, cb: any) => { calls++; protos.push(o.protocols); calls <= 2 ? cb(new Error("no gateway answered")) : cb(null, { via: "upnp", externalIp: "1.2.3.4", externalPort: 443 }); }) as never;
    const stop = startPortMap(st, { externalPort: 443, internalPort: 443, open, log: () => {}, retryMs: 20 });
    assert.equal(st.mapped, false); assert.match(st.map, /failed: no gateway answered/);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(st.mapped, true); stop();
    assert.deepEqual(protos.slice(0, 2), [undefined, ["natpmp", "upnp"]]); // first all three, then without PCP
  });

  it("counts only public addresses as proof of outside reachability", () => {
    const st = newDirectState("x");
    noteOutside(st, "192.168.1.5", 1); assert.equal(st.lastOutside, undefined);
    noteOutside(st, "::ffff:8.8.8.8", 2); assert.equal(st.lastOutside, 2);
  });
});
