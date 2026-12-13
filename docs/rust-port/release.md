# Rust server release checklist

The default image remains TypeScript. Use a new image tag for the candidate and keep a copy of the exact previous image. Run from the repository root. These shell examples use POSIX syntax. No real account, tunnel or media share is needed for verification.

## Build and test

Install the dependencies in [the setup guide](../../server-rust/README.md). Run the native checks there first. For Docker use an engine with Linux containers. For an ARM64 target on AMD64, enable the buildx ARM64 emulator. The Dockerfile cross-compiles the server with the native builder. Package installation in the target stage still needs support for that architecture.

```sh
docker build -f server/Dockerfile -t nerdflix-node:previous .
docker build -f server-rust/Dockerfile -t nerdflix-rust:candidate .
docker buildx build --platform linux/arm64 --load -f server-rust/Dockerfile -t nerdflix-rust:arm64-candidate .
export NERDFLIX_NODE_IMAGE=nerdflix-node:previous
export NERDFLIX_TEST_IMAGE=nerdflix-rust:candidate
node server/scripts/rust-replay.mjs
node server/scripts/rust-rollback.mjs
NERDFLIX_TEST_FUSE=1 NERDFLIX_TEST_ROUNDS=30 node server/scripts/rust-load.mjs
docker run --rm -i --network none --entrypoint sh "$NERDFLIX_TEST_IMAGE" < server/scripts/rust-providers.sh
NERDFLIX_TEST_IMAGE=nerdflix-rust:arm64-candidate node server/scripts/rust-replay.mjs
NERDFLIX_TEST_IMAGE=nerdflix-rust:arm64-candidate node server/scripts/rust-rollback.mjs
```

The FUSE check grants the disposable container the mount privileges used by the existing Compose file. It serves a synthetic video over WebDAV on the container loopback interface. The provider script runs without external networking, uses a throwaway certificate and simulates both provider CLIs. Replay uses Rust Anything 5.3.1. The scripts delete only their generated fixtures, containers and trial volumes. Keep their exit codes and logs for the release record.

For the browser journey install Chrome and use an isolated copy of Playwright Core. The test signs into an ephemeral instance with a synthetic credential. It tests play, seek, saved position after reload, resume and logout. Clear the test image variable before running the native encoder check. Name only an encoder actually installed on the test machine.

```sh
browser=$(mktemp -d)
npm install --ignore-scripts --no-audit --no-fund --prefix "$browser" playwright-core@1.66.0
NODE_PATH="$browser/node_modules" NERDFLIX_TEST_WEB=only node server/scripts/rust-load.mjs
unset NERDFLIX_TEST_IMAGE
NERDFLIX_TEST_ENCODER=h264_qsv node server/scripts/rust-load.mjs
```

## Production change window

1. Record the deployed image ID, configuration, Compose project, media paths, ports, device mappings and the actual volume or bind mount at /data. Preserve the external configuration, certificates and credentials privately. Confirm the previous image can be started without pulling a changed tag.
2. Pause incoming writes and finish active recordings, ripping and uploads. Stop the old server before copying /data. Copy the entire closed data directory, including SQLite side files, remote credential keys and TLS material. Verify the copy can be opened in isolation. Keep a separate immutable backup. A database export alone cannot restore the complete service.
3. Rehearse using a separate copy and isolated networking. Do not run two schedulers against a writable volume or allow cloned provider state to reconnect to live services. Verify that UID 1000 can read the media and write /data. Enable write access to media only for features that need it.
4. Check the selected platform and devices, real clients, mounted libraries, playback, subtitles, progress after restart and DVR if used. Verify external providers only on an authorized test deployment. Block the switch for unknown database errors, lost progress, unavailable required shares or failed playback. Refresh signed links for the resource types listed in the setup guide.
5. When approved, use the same project and configured volume, applying docker-compose.rust.yml after docker-compose.yml. Run the checks below with the existing project environment. The override selects nerdflix-server-rust. Tag the verified local image first. Keep the regular Compose files for rollback. Do not use down -v.

```sh
docker image tag nerdflix-rust:candidate nerdflix-server-rust
docker compose -f docker-compose.yml -f docker-compose.rust.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.rust.yml up -d --no-deps --no-build --pull never server
docker compose ps server
curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health"
```

Adjust the health address to the actual bind and port. Watch the server logs, client-visible failures, memory, disk usage and backup status through a full backup cycle. Keep tokens and signed links out of shared logs.

## Roll back

Quiesce writes and stop Rust. Save the post-switch data separately. First try the pinned previous image on a verified copy of the updated volume so that newer progress can be retained. The rehearsal script checks both paths. If integrity or compatibility fails, restore the pre-switch snapshot into a fresh volume, point the service at that volume and confirm the actual mount before starting. That fallback loses changes since the snapshot. Keep the newer copy for reconciliation. The commands below assume the verified data mount is already selected.

```sh
docker compose -f docker-compose.yml -f docker-compose.rust.yml stop server
HMP_IMAGE=nerdflix-node:previous docker compose -f docker-compose.yml up -d --no-deps --no-build --pull never server
docker compose ps server
curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health"
```

Use the original deployment's saved image for a real rollback. The rebuilt TypeScript image in the verification example is for rehearsal. Check an existing paired device, profiles, watchlist, progress, signed playback, mounts and scheduled work before reopening writes.
