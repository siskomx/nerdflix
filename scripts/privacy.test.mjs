import assert from "node:assert/strict";
import { binaryIssues, issues } from "./privacy.mjs";

const cases = [
  ["192", "168", "57", "29"].join("."),
  ["fd00", "", "abcd"].join(":"),
  ["DESKTOP", "A1B2C3D"].join("-"),
  ["private-box", "local"].join("."),
  ["C:", "Users", "someone", "Documents"].join("\\"),
  ["", "home", "someone", "Documents"].join("/"),
  ["private", "mail.org"].join("@"),
  "ghp_" + "x".repeat(36),
  "ADMIN_TOKEN=" + "a".repeat(24),
];
for (const [i, sample] of cases.entries()) assert.ok(issues(sample).length, "missed case " + i);
for (const encoding of ["utf8", "utf16le"]) {
  const binary = Buffer.concat([Buffer.from([0]), Buffer.from(cases[4], encoding), Buffer.from([0])]);
  assert.ok(binaryIssues(binary).has("home path"));
}
for (const safe of ["127.0.0.1", "192.0.2.3", "nerdflix.local", "user@example.org", "ADMIN_TOKEN=$TOKEN"]) {
  assert.deepEqual(issues(safe), []);
}
console.log("Privacy rules passed.");
