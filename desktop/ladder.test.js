const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pickEndpoint, remember, advertised } = require("./ladder");

const fake = (up) => async (u) => { const host = u.replace("/api/health", ""); if (!up.includes(host)) throw new Error("down"); return { ok: true, json: async () => ({ ok: true }) }; };

test("pickEndpoint takes the first address that answers, in list order", async () => {
  const a = "http://192.168.1.20:8080", b = "https://media.example.com:8443";
  assert.equal(await pickEndpoint([a, b], { f: fake([a, b]) }), a);
  assert.equal(await pickEndpoint([a, b], { f: fake([b]) }), b);
  assert.equal(await pickEndpoint([a, b], { f: fake([]) }), undefined);
});

test("remember makes the working address primary and keeps the rest", () => {
  const cfg = remember({ url: "http://lan:8080", alt: [] }, "https://m.example.com:8443", ["http://lan:8080"]);
  assert.deepEqual(cfg, { url: "https://m.example.com:8443", alt: ["http://lan:8080"] });
  assert.deepEqual(remember(cfg, "http://lan:8080").alt, ["https://m.example.com:8443"]);
});

test("advertised keeps only http(s) origins", () => {
  assert.deepEqual(advertised({ lan: "http://192.168.1.20:8080", direct: "https://m.example.com:8443/x" }), ["http://192.168.1.20:8080", "https://m.example.com:8443"]);
  assert.deepEqual(advertised({ lan: "javascript:1", direct: null }), []);
});
