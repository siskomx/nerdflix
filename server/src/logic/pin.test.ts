import test from "node:test";
import assert from "node:assert/strict";
import { checkPin, hashPin, validPin } from "./pin.js";
import { createLimiter } from "./ratelimit.js";

test("pin: hash verifies only the right pin, salted, format validated", async () => {
  const a = await hashPin("1234"), b = await hashPin("1234");
  assert.notEqual(a, b);
  assert.ok(await checkPin("1234", a)); assert.ok(!(await checkPin("1235", a))); assert.ok(!(await checkPin("1234", "junk")));
  assert.deepEqual(["123", "12345678", "123456789", "12a4", 1234, null].map(validPin), [false, true, false, false, false, false]);
});

test("limiter: blocks after max in the window, resets after it, keys are independent", () => {
  let t = 0; const l = createLimiter(3, 1000, () => t);
  assert.deepEqual([1, 2, 3, 4].map(() => l.hit("a")), [true, true, true, false]);
  assert.ok(l.blocked("a")); assert.ok(l.hit("b")); assert.ok(!l.blocked("b"));
  t = 1001; assert.ok(l.hit("a")); assert.ok(!l.blocked("a"));
});
