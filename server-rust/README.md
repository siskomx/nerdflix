# Nerdflix Rust server

To advertise `nerdflix.local` and the server's HTTP port on a trusted LAN, see [mDNS for native, Docker and Unraid deployments](../docs/mdns.md).

See the [release checklist](../docs/rust-port/release.md) for the packaged checks, deployment sequence and rollback procedure. The [verification ledger](../docs/rust-port/progress.md) records the tested platforms and remaining environment checks.

The Rust binary serves the existing web client and API and opens the existing Nerdflix SQLite database. The compatibility suite runs both servers against copies of the same SQLite fixture. Starting with v0.2.0, Compose and the published image use Rust by default. The Rust override remains available for isolated test projects.

The server has its own Cargo manifest and lockfile. Its path dependency on the [shared wire and endpoint crate](../rust-client/Cargo.toml) requires a repository checkout or a Docker build from the repository root. The existing server target paths are used by the verification scripts.

## Run locally

Install a stable Rust toolchain with a C linker, FFmpeg, and FFprobe. From the repository root, choose a scratch database and media directory.

```powershell
$env:DB_PATH = ".localtest/nerdflix-rust.db"
$env:DATA_DIR = ".localtest/rust-data"
$env:WEB_DIR = "web"
$env:MEDIA_ROOT = "C:/Media"
$env:BIND = "127.0.0.1"
$env:PORT = "8090"
New-Item -ItemType Directory -Force .localtest | Out-Null
cargo run --locked --manifest-path server-rust/Cargo.toml
```

Open [Nerdflix on port 8090](http://127.0.0.1:8090). The binary prints an admin token on first run unless `ADMIN_TOKEN` is set. For migration testing, use a standalone SQLite backup of an existing installation and run the binary against that copy. Profile IDs, paired device credentials, and watch history use the existing database schema.

For an isolated Docker run, execute these commands from the repository root and replace the example media path.

```sh
docker build -f server-rust/Dockerfile -t nerdflix-rust .
docker run --rm -p 127.0.0.1:8090:8080 -v nerdflix-rust-preview:/data \
  --mount type=bind,src=/path/to/media,dst=/media,readonly nerdflix-rust
```

With `MEDIA_DIR` configured as for the existing Compose setup, use the override to test the full configuration. The distinct project name gives the test server its own data volume.

```sh
PORT=8090 DIRECT_PUBLIC_PORT=8444 docker compose -p nerdflix-rust-preview \
  -f docker-compose.yml -f docker-compose.rust.yml up -d --build server
```

## Coverage

- Versioned API aliases, static web assets, health, and OpenAPI for the registered routes.
- Pairing, invites, roles, profile restrictions, and PINs compatible with the TypeScript server.
- Local movie, show, and music scanning, library and category management, search and browsing, playlists, collections, watch history, and resume positions.
- Signed direct playback with byte ranges, HLS through FFmpeg, subtitle extraction, and album art. Hardware encoding is selected by a short FFmpeg test and falls back to software when unavailable.
- EPUB and PDF books, photo albums, CBZ comics, and game ROMs with per-profile save states.
- Local SQLite snapshots, offsite backup configuration, JSON backup and restore, storage information, cache maintenance, and sideloaded app downloads.
- TMDB lookup and edits, linear library TV, M3U, HDHomeRun and Xtream providers, XMLTV guides, DVR, and RSS podcasts.
- Sharing agent polling and range relay, remote mounts through rclone and FUSE, and remote-access settings for Cloudflare, Tailscale, Pangolin, and Direct HTTPS.
- Media downloads, trickplay and intro detection, ListenBrainz, webhooks, and CD ripping.

Refresh any signed podcast, photo, comic, ROM, download, or trickplay URLs issued before a switch. Both servers store the same device credentials and signing secret. The Rust server uses separate signature scopes for those resources.

The compatibility suite exercises live TV with a local provider and records media using FFmpeg. Real tuner and optical drives, GPU transcoding, internet tunnels, ACME certificate issuance, and router port mapping depend on the deployment environment. Direct HTTPS supports PCP, NAT-PMP, UPnP, and manual forwarding.

## Verify

```sh
cargo test --locked --manifest-path server-rust/Cargo.toml
cargo build --locked --manifest-path server-rust/Cargo.toml
cd server
npm ci
node --import tsx scripts/rust-parity.ts
node scripts/rust-replay.mjs
```

The replay check uses Rust Anything 5.3.1 on PATH or the absolute executable path in `RUST_ANYTHING_BIN`. It records deterministic HTTP cases on temporary TypeScript fixtures, replays them against the reference and Rust, then removes the temporary recordings. The parity script separately verifies stateful operations and restarts TypeScript on both the Rust-written database and a restored startup snapshot. All databases used by these scripts are disposable.

Node is used by the compatibility suite. The server runtime uses the Rust binary, web assets, SQLite, FFmpeg, and FFprobe. Optional integrations invoke the relevant tools from the image or the host's `PATH`.

## Local benchmark

From the repository root with the reference dependencies installed, run

```sh
cargo build --release --locked --manifest-path server-rust/Cargo.toml
cd server
node --import tsx scripts/rust-bench.ts
```

This compares three fresh processes per server using identical pre-indexed fixtures with 1,000 empty entries and one generated video. Each trial measures startup through health, idle server memory, 50 searches after five warmups, one standalone rescan and three concurrent HLS sessions with a rescan. The playback metric includes decoding the first frame with FFmpeg.

For sampled process-tree peak RSS and cumulative CPU during the workload, install Python with \`psutil\` and set \`NERDFLIX_BENCH_PYTHON\` to that Python executable. Very short processes can fall between samples. Startup includes tsx for the reference, and the two runtimes have different startup jobs. Sampled CPU subtracts the first sample's CPU totals for processes already running.

Set `NERDFLIX_BENCH_HIGH_BITRATE=1` before running the same command to generate a 30-second 1080p clip above 20 Mbit/s. Each trial decodes a frame from three successive segments in each of three concurrent software transcodes, starts another scan after the first frame, and checks that closed sessions are unavailable. The high-bitrate run exercises the local synthetic workload. Production media, GPUs and stalled network storage require separate staging measurements.
