# Rust port verification ledger

Local Windows worktree at 3b6fd63, with the server unchanged from the planning baseline before the port. Sol implemented the standalone server in server-rust before the plan was copied into this worktree. The implementation is under verification. TypeScript remains the default. Nothing has been published.

## Reproduce

Use [the setup guide](../../server-rust/README.md) and run from this worktree. Install the reference dependencies under server with npm ci. Use Node 22, FFmpeg, FFprobe, stable Rust and Rust Anything 5.3.1. The checked-in runners are server/scripts/rust-parity.ts, rust-replay.mjs, rust-reference.mjs and rust-bench.ts. They replace the proposed compat/run.mjs interface in the initial plan. Do not assume the presence of a route or a matching OpenAPI operation proves its behavior.

| Check | Evidence |
| --- | --- |
| Reference | TypeScript type check, 256 server tests and 22 desktop tests passed. The EPUB test fixture writes valid ZIP checksums and namespace declarations. |
| Rust | Locked debug and release builds, formatting, Clippy with warnings denied and 9 passing Rust tests. Includes pre-profile migration, concurrent scan sharing, DVR cancellation and all 364 protected method/prefix combinations with anonymous requests. |
| HTTP replay | 48 cases per prefix using two isolated recordings, each replayed against both original and candidate. Body key ordering normalized. All error bodies use exact mode. The temporary fixtures include only synthetic data. |
| API inventory | Compare all 205 API operations with routes.csv, then the full OpenAPI object and both GET and HEAD relay methods. |
| Playback and storage | Parity runner compares 93 responses plus flow assertions, generated video, HLS, file ranges, recorded video decode, SQLite integrity, foreign keys, restart with TypeScript on Rust-written state and on a separately restored Rust snapshot. |
| Deployment | Built both Linux images and ran 96 Rust Anything checks on each using the original as reference. ARM64 was emulated on AMD64. Both images passed the Docker volume upgrade and rollback drill. The AMD64 Compose override passed Docker health and HTTP health with an isolated project, fresh data and ephemeral loopback port. See the [release checklist](release.md). |
| Clients | Chrome completed login, browse, play, seek, save, reload, resume and logout on Windows and the AMD64 image. |
| Playback | Intel Arc QSV completed 5 rounds on Windows. The AMD64 software encoder completed 30 rounds, each with 3 HLS sessions decoded by FFmpeg, 8 byte comparisons, 3 scans and 10 health requests. Immediate cancellation, stale-session checks, SIGTERM during transcoding, restart and playback passed. |
| Storage | The original numeric UID image failed to mount WebDAV. Adding an account for UID 1000 fixed fusermount. Verified WebDAV via rclone and FUSE, file bytes before and after remount, then removal. |
| Remote access | Tested a local TLS 1.3 listener with a synthetic cached certificate. Simulated Cloudflare tunnel and Tailscale CLI processes inside a container without external networking. Checked persistence and clearing state on restart. |
| Rollback | The TypeScript volume started at 23 seconds, Rust saved 52 seconds, TypeScript reopened at 52 and saved 65. A fresh copy of the original showed 23. Pairing, profiles, watchlist and byte ranges were checked throughout. |

## Local benchmark

Windows x64, Node 22.23.2, optimized Rust build. Median of three alternating trials per implementation. The benchmark used the build immediately before the empty JSON request check. All benchmark requests use valid bodies. See the benchmark script for fixture generation.

| Metric | TypeScript | Rust |
| --- | ---: | ---: |
| Launch through first health response | 1078 ms | 107 ms |
| Idle server working set | 85.83 MiB | 28.31 MiB |
| Search median | 7.21 ms | 7.76 ms |
| Search p95 | 15.15 ms | 15.47 ms |
| Warm rescan | 279 ms | 70 ms |
| First HLS segment downloaded | 150 ms | 134 ms |

The fixture has 1,000 pre-indexed empty files plus one real synthetic clip. It isolates metadata work. Search used 50 sequential requests after five warmups per trial. No peak process-tree memory, image size or hardware acceleration figures were measured. Startup includes loading TypeScript through tsx. The servers have different startup jobs. Search results do not establish a Rust speed advantage.

## Candidate artifacts

The local Docker tags below were verified on December 12, 2026. They were not pushed to a registry. Record new image IDs if rebuilding.

| Local tag | Image ID |
| --- | --- |
| nerdflix-rust:verify-59a4 | `sha256:5c67f2afdcd05ba8708955af6499c69aae12e3b800b25e49ab47fd354279ff0f` |
| nerdflix-rust:arm64-59a4 | `sha256:0194400cf76f451dae6ef798ec69fac6850fba16c588ad7837bee6ca222259c5` |

## Still open

* F0–F2 and V1 are ACTIVE. Expand per-handler behavioral coverage beyond the sampled responses, reconcile the existing TypeScript assertions, exercise real client journeys and validate error and header parity. Keep the independent tests for stateful flows. No history of passes for the earlier 38 individual tasks is assumed.
* A1/P3/M1–M3/X2 have an intentional compatibility difference. Refresh old signed resource URLs for podcasts, photos, comics, games, downloads and trickplay across a switch. The legacy scopes overlap between resource types. Keep separate scopes in Rust.
* V2 staging checks remain for prolonged peak usage, stalled storage, representative high-bitrate media and full process-tree resource measurements. The concurrent tests used short synthetic files and the configured three-session limit.
* V3 remains conditional on the target environment. Hosted CI, physical ARM64 devices, real tuner and optical hardware, Android clients, live account authorization, public DNS, certificate issuance, router mappings and offsite providers were not exercised. Check the subset enabled at the deployment site before admitting users. No live cutover has been made.
* Use the [release checklist](release.md) to repeat verification on the exact image intended for deployment. Keep TypeScript available for rollback.
