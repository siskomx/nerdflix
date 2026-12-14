import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";

const [archive, identity] = process.argv.slice(2);
assert.ok(archive && identity, "Specify a Docker archive and its recorded image identity");
const match = /^(sha256:[a-f0-9]{64}) (linux\/(?:amd64|arm64)) (\[.*\])\s*$/.exec(identity);
assert.ok(match, "Invalid staged image identity");
const [, imageId, platform, layersJson] = match;
const layers = JSON.parse(layersJson);
assert.ok(Array.isArray(layers), "Invalid recorded filesystem layers");

const runTar = (mode, ...entries) => execFileSync("tar", [mode, basename(archive), ...entries], { cwd: dirname(archive) });
const readMember = name => runTar("-xOzf", name);
const digest = data => "sha256:" + createHash("sha256").update(data).digest("hex");
const manifest = JSON.parse(readMember("manifest.json"));
assert.ok(Array.isArray(manifest) && manifest.length === 1, "The Docker archive must contain one runnable image");
const [saved] = manifest;
assert.match(saved.Config, /^(?:blobs\/sha256\/[a-f0-9]{64}|[a-f0-9]{64}\.json)$/);
const configBytes = readMember(saved.Config);
const configId = digest(configBytes);
assert.equal(saved.Config.split("/").at(-1).replace(/\.json$/, ""), configId.slice(7), "Saved config digest mismatch");
const config = JSON.parse(configBytes);
assert.equal(config.os + "/" + config.architecture, platform, "Saved platform differs from image inspection");
assert.equal(config.rootfs?.type, "layers", "Saved config must declare a layered filesystem");
assert.deepEqual(config.rootfs?.diff_ids ?? [], layers, "Saved filesystem layers differ from image inspection");
assert.ok(Array.isArray(saved.Layers), "The Docker manifest must list its layers");
assert.equal(saved.Layers.length, layers.length, "The Docker manifest and config have different layer counts");
const members = new Set(runTar("-tzf").toString().split(/\r?\n/));
assert.ok(saved.Layers.every(layer => members.has(layer)), "The archive is missing a layer referenced by its manifest");

// The classic Docker store uses the config digest as the ID. The containerd store uses
// an OCI descriptor digest, which must lead to the same runnable config and layers.
if (imageId !== configId) {
  const index = JSON.parse(readMember("index.json"));
  const referencesImage = (descriptor, matchedId = false) => {
    const entryPlatform = descriptor.platform;
    if (entryPlatform && entryPlatform.os + "/" + entryPlatform.architecture !== platform) return false;
    assert.match(descriptor.digest, /^sha256:[a-f0-9]{64}$/);
    const matched = matchedId || descriptor.digest === imageId;
    const bytes = readMember("blobs/sha256/" + descriptor.digest.slice(7));
    assert.equal(digest(bytes), descriptor.digest, "OCI descriptor digest mismatch");
    const entry = JSON.parse(bytes);
    if (entry.config) {
      return matched && entry.config.digest === configId
        && entry.layers.map(layer => "blobs/sha256/" + layer.digest.slice(7)).join("\n") === saved.Layers.join("\n");
    }
    return entry.manifests?.some(child => referencesImage(child, matched)) ?? false;
  };
  assert.ok(index.manifests.some(descriptor => referencesImage(descriptor)), "Saved OCI archive does not identify the recorded image");
}

console.log("Verified saved image identity and platform: " + imageId + " " + platform);
