const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { createBrowserFilter } = require("./adblock");

const filter = createBrowserFilter(join(__dirname, "..", "web", "library-wasm"), "library_core.js");

test("the desktop filter loads hosts into Rust and respects domain boundaries", async () => {
  const policy = await filter;
  assert.ok(policy.install("# hosts\nads.example.com\n"));
  assert.ok(policy.blocked("https://cdn.ads.example.com/x.js"));
  assert.ok(policy.blocked("https://securepubads.g.doubleclick.net/a"));
  assert.ok(!policy.blocked("https://example.com/"));
  assert.ok(!policy.blocked("https://notdoubleclick.net/"));
});

test("the desktop filter distinguishes ad resources, pages and rejected redirects", async () => {
  const policy = await filter;
  assert.ok(policy.blocked("https://x.com/pagead/js"));
  assert.ok(!policy.blocked("https://x.com/pagead/js", true));
  assert.ok(!policy.blocked("https://x.com/watch?v=1"));
  assert.ok(!policy.blocked("file:///a/pagead"));
  assert.ok(!policy.blocked("not a url"));
  assert.equal(policy.navigation("https://x.com/", true, "https://y.com/", true), null);
  assert.equal(policy.navigation("https://x.com/", false, "https://y.com/", true), "https://x.com/");
});
