// Node 22, Git, no network. Inspect Git objects, never an unstaged replacement.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";

const git = (args, input) => execFileSync("git", args, { input, maxBuffer: 128 * 1024 * 1024 });
const out = (...args) => git(args).toString().trimEnd();
const escape = s => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const local = [hostname(), process.env.COMPUTERNAME, userInfo().username, process.env.USERNAME]
  .filter(v => v?.length >= 3 && !/^(admin|administrator|user|runner|root|developer|docker|ubuntu|github|test|node|build|guest)$/i.test(v));
const personal = local.length ? new RegExp("(?<![a-z0-9])(?:" + local.map(escape).join("|") + ")(?![a-z0-9])", "i") : null;
const patterns = [
  ["home path", /(?:[a-z]:[\\/]+users[\\/]+|(?<![\w/])\/(?:Users|home)\/)(?!runner\/|<|~|\$)[\w.-]+/i],
  ["machine name", /\b(?:desktop|laptop|pc|win)-(?!(?:native|preview|browser|release|windows|installer)\b)[a-z0-9]{6,15}\b(?=\s|[.:/\\'"]|$)/i],
  ["network share", /(?:^|\s|["'])\\\\[a-z0-9][\w.-]*\\[\w$]/i],
  ["hardware address", /\b(?:[\da-f]{2}:){5}[\da-f]{2}\b/i],
  ["private key or token", /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-(?:proj-)?)[\w-]{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["credential assignment", /(?:^|\s)(?:ADMIN_TOKEN|TMDB_API_KEY|TS_AUTHKEY|DIRECT_CF_TOKEN|ANDROID_KEYSTORE_PASSWORD)\s*=\s*(?!\s*process\.env\.)["']?[\w.+/-]{12,}/i],
  ["private tunnel", /\b[\w.-]+\.(?:ts\.net|trycloudflare\.com|ngrok-free\.app)\b/i],
];
const safeFile = /(?:^|\/)(?:\.env\.example|\.env\.sample)$/i;
const privateFile = /(?:^|\/)(?:\.env(?:\..*)?|(?:local|keystore|secrets)\.properties|id_(?:rsa|ed25519)|\.npmrc|credentials\.json|.*\.(?:db(?:-wal|-shm|-journal)?|sqlite\d*|keystore|jks|pem|key|pfx|p12|log|ovpn|rdp|dmp))$/i;
const safeIP = /^(?:127\.0\.0\.1|0\.0\.0\.0|255\.255\.255\.255|224\.0\.0\.251|::1|::|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+|2001:db8:.*)$/i;
export function issues(line) {
  const found = new Set();
  if (personal?.test(line)) found.add("local account or computer name");
  for (const [kind, pattern] of patterns) if (pattern.test(line)) found.add(kind);
  for (const [email] of line.matchAll(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi)) {
    if (!/^(?:this@|.*@(?:users\.noreply\.github\.com|noreply\.github\.com|(?:[\w.-]+\.)?example\.(?:org|net|com)|[\w.-]+\.(?:example|test|invalid))$)/i.test(email)) found.add("email address");
  }
  for (const [host] of line.matchAll(/\b[\w-]+\.local\b/gi)) {
    if (!/^(?:_tcp|nerdflix(?:-tv)?)\.local$/i.test(host)) found.add("local host");
  }
  for (const [ip] of line.matchAll(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)|(?<![\w:])(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\w:])/gi)) {
    if (isIP(ip) && !safeIP.test(ip)) found.add("IP address");
  }
  return [...found];
}

export function binaryIssues(bytes) {
  const found = new Set();
  // Native and Wasm panic strings are commonly NUL-separated. Also inspect
  // UTF-16LE strings at either byte alignment in Windows executables.
  for (const text of [bytes.toString("latin1"), bytes.toString("utf16le"), bytes.subarray(1).toString("utf16le")]) {
    for (const [str] of text.matchAll(/[ -~]{5,}/g)) {
      for (const kind of issues(str)) found.add(kind);
    }
  }
  return found;
}

function main() {
  const [mode, a, b] = process.argv.slice(2);
  const reviewed = new Set(readFileSync(new URL("./privacy-fixtures.sha256", import.meta.url), "utf8").trim().split(/\s+/));
  const checked = new Set();
  let failures = 0;
  function scan(text, path) {
    let n = 0;
    for (const line of text.split(/\r?\n/)) {
      n++;
      for (const kind of issues(line)) {
        if (reviewed.has(createHash("sha256").update([path, kind, line].join("\0")).digest("hex"))) continue;
        if (++failures <= 40) console.error(path + ":" + n + " — " + kind);
      }
    }
  }
  function tree(ref) {
    const records = ref ? out("ls-tree", "-r", "-z", ref) : out("ls-files", "--stage", "-z");
    const blobs = [];
    for (const record of records.split("\0").filter(Boolean)) {
      const i = record.indexOf("\t"), path = record.slice(i + 1);
      const hash = record.slice(0, i).split(" ")[ref ? 2 : 1];
      if (checked.has(path + hash)) continue;
      checked.add(path + hash);
      if ((!safeFile.test(path) && privateFile.test(path)) || issues(path).length) {
        console.error("Private filename or local identifier in Git tree (path withheld)");
        failures++;
        continue;
      }
      blobs.push({ path, hash });
    }
    if (!blobs.length) return;
    const data = git(["cat-file", "--batch"], blobs.map(f => f.hash + "\n").join(""));
    let offset = 0;
    for (const { path, hash } of blobs) {
      const end = data.indexOf(10, offset);
      const [id, type, length] = data.toString("ascii", offset, end).split(" ");
      if (id !== hash || type !== "blob") throw Error("Unable to verify Git object");
      const bytes = data.subarray(end + 1, end + 1 + Number(length));
      offset = end + 2 + Number(length);
      if (bytes[0] === 255 && bytes[1] === 254) scan(bytes.toString("utf16le"), path);
      else if (!bytes.includes(0)) scan(bytes.toString(), path);
      else for (const kind of binaryIssues(bytes)) {
        failures++;
        console.error(path + " — embedded " + kind);
      }
    }
  }
  function commit(id) {
    scan(out("show", "-s", "--format=%an%n%ae%n%cn%n%ce%n%B", id), "commit " + id.slice(0, 10));
    tree(id);
  }
  function range(args) {
    for (const id of out("rev-list", ...args).split("\n").filter(Boolean)) commit(id);
  }
  if (mode === "--staged") {
    tree();
    for (const key of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) scan(out("var", key), key);
  } else if (mode === "--message") scan(readFileSync(a, "utf8"), "commit message");
  else if (mode === "--tree") tree(a || "HEAD");
  else if (mode === "--range" && a && b) range([a + ".." + b]);
  else if (mode === "--push") {
    for (const line of readFileSync(0, "utf8").trim().split("\n").filter(Boolean)) {
      const [, id, ref, previous] = line.split(" ");
      if (/^0+$/.test(id)) continue;
      scan(ref, "outgoing reference");
      if (out("cat-file", "-t", id) === "tag") scan(out("cat-file", "tag", id), "annotated tag");
      tree(id);
      range(/^0+$/.test(previous) ? [id, "--not", "--remotes=" + a] : [previous + ".." + id]);
    }
  } else throw Error("Expected --staged, --message FILE, --tree REF, --range BASE HEAD or --push REMOTE");
  if (failures) {
    console.error("Privacy check blocked " + failures + " finding(s). See docs/privacy.md. Values withheld.");
    process.exitCode = 1;
  } else console.log("Privacy check passed.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
