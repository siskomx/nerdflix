# Rust port verification ledger

The handoff worktree uses IQx/nerdflix-rust-server at baseline commit d9f379648ffeb01574dcfc2296bcc0d233105beb. The main checkout at 3b6fd63 held the earlier planning baseline. This ledger records verification of the implementation and follow-up changes in the handoff worktree. TypeScript remains the production default.

## Current verification

| Phase | Local evidence | Remaining acceptance |
| --- | --- | --- |
| S0 | Worktree, branch and handoff file hashes recorded. | Preserve existing changes as verification continues. |
| S1 | 1,048 paired HTTP responses on Windows and 1,052 against the rebuilt AMD64 Linux image with the long PGS fixture, plus 205 registered methods after the static asset MIME fix. Native Windows replay and exact AMD64 and ARM64 container rollback passed. | Full paired live-tune parity still needs native ARM64. The [coverage map](coverage.md) records other outstanding route, media, hardware and provider checks. |
| S2 | Both Android builds and the shared layout checks passed. Chrome, WebView2 and emulator runs exercised playback, signed asset renewal, focus, queues and the native TV visualizers. The installed TV APK passed the legacy Home fallback and server layout override. | Physical devices and remotes, Cast sender and receiver, and authorized YouTube account feeds. |
| S3 | The Rust server and standalone agent use the shared Rust client crate. The server builds independently for Windows and both Linux targets. | Track contract regressions through the existing gates. |
| S4 | The standalone agent, transfers, simulated tuner and simulated disc-import exchanges passed. The Windows native suite has 12 passing tests. | Optical hardware and real tuner acceptance. |
| S5 | The opt-in Windows installer and separate Electron reference passed isolated installer trials and the repeated renderer-aware comparison. The updated preview passed the paired WebView2 codec, native upload retry, installed playback and sharing power checks and disposable signature checks. | Physical sleep and resume, hardware codecs, optical devices and the published update channel. |
| S6 | The rebuilt MIME candidates passed archive reload, playback, recording, provider fixtures, WebDAV recovery, copied-volume rollback and independent replay on Linux AMD64 and emulated ARM64. The native ARM64 candidate gate is configured in CI. Chromium passed on both exact images, and AMD64 passed the 30-round soak and the CI parity recipe validation. | Hosted CI and applicable physical-device and provider checks in authorized staging remain open. ARM64 packaging and rehearsal ran under QEMU in isolated Alpine guests. |

The following table records the initial local baseline. Later checkpoints give the current counts and exact artifact IDs.

## Reproduce

Use [the setup guide](../../server-rust/README.md) and run from this worktree. Install the reference dependencies under server with npm ci. Use Node 22, FFmpeg, FFprobe, stable Rust and Rust Anything 5.3.1. The checked-in runners are server/scripts/rust-parity.ts, rust-replay.mjs, rust-reference.mjs and rust-bench.ts. They replace the proposed compat/run.mjs interface in the initial plan. Do not assume the presence of a route or a matching OpenAPI operation proves its behavior.

| Check | Evidence |
| --- | --- |
| Reference | TypeScript type check, 256 server tests and 22 desktop tests passed. The EPUB test fixture writes valid ZIP checksums and namespace declarations. |
| Rust | Locked debug and release builds, formatting, Clippy with warnings denied and 9 passing Rust tests. Includes pre-profile migration, concurrent scan sharing, DVR cancellation and all 364 protected method/prefix combinations with anonymous requests. |
| HTTP replay | 48 cases per prefix using two isolated recordings, each replayed against both original and candidate. Body key ordering normalized. All error bodies use exact mode. The temporary fixtures include only synthetic data. |
| API inventory | Compare all 205 API operations with routes.csv, then the full OpenAPI object and both GET and HEAD relay methods. |
| Playback and storage | Parity runner compares 93 responses plus flow assertions, generated video, HLS, file ranges, recorded video decode, SQLite integrity, foreign keys, restart with TypeScript on Rust-written state and on a separately restored Rust snapshot. |
| Deployment | Built both Linux images and ran 96 Rust Anything checks on each using the original as reference. ARM64 was emulated on AMD64. Both images passed the Docker volume upgrade and rollback drill. The ARM64 image passed three playback rounds with graceful restart under emulation. A slow readiness probe exposed an early Node exit during startup, so the health timer now keeps the fixture process alive through the deadline. Removed the abandoned disposable container from the failed attempt. The AMD64 package has no Node executable. The AMD64 Compose override passed Docker health and HTTP health with an isolated project, fresh data and ephemeral loopback port. See the [release checklist](release.md). |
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
* A1/P3/M1–M3/X2 have an intentional compatibility difference. Chrome now renews a rejected signed download link and preserves saved downloads during app-shell refreshes. Chrome and the Android TV emulator renew photo and comic links in open readers. Chrome renews a stale trickplay sheet while the player is open. Chrome and Android TV renew rejected podcast links. Chrome and the Android TV emulator renew rejected ROM links before launching an original NES test program. Physical-device acceptance, additional emulator cores and real podcast enclosures remain open. The legacy scopes overlap between resource types. Keep separate scopes in Rust.
* V2 staging checks remain for prolonged peak usage, representative production media and real stalled storage. The local high-bitrate run measured each server and its process tree while three generated-media transcodes and scans overlapped.
* V3 remains conditional on the target environment. Hosted CI, physical ARM64 and Android devices, real tuner and optical hardware, live account authorization, public DNS, certificate issuance, router mappings and offsite providers were not exercised. Check the subset enabled at the deployment site before admitting users. No live cutover has been made.
* Use the [release checklist](release.md) to repeat verification on the exact image intended for deployment. Keep TypeScript available for rollback.

## Sol continuation

All entries below use the December 12, 2026 Windows worktree on `IQx/nerdflix-rust-server` at `d9f3796` with the original pending changes plus the edits recorded here.

### S0 · PASS · December 12, 2026

Verified the actual worktree, branch, baseline SHA, staged and unstaged state, and all 22 normalized SHA-256 hashes. The README and handoff documentation were also present as pending edits. Read the shared-client notes, setup, release checklist, inventory, tasks and decisions. `git diff --check` and the locked debug server build passed. Node 22.23.2, Docker 29.8.2, JDK 17, FFmpeg and the Android SDK are available. Next, compare the Home payloads over HTTP on isolated fixtures.

### S1 · PASS for tested slices, open for full parity · December 12, 2026

Added Home response, asset, profile, Continue and collection assertions in `server/scripts/rust-parity.ts`, `server/scripts/rust-replay.mjs` and `server-rust/src/tests.rs`. The Windows replay reproduced extra disk statistics for a missing path. `server-rust/src/admin.rs` now checks path metadata on Windows before reading volume statistics. Rust tests passed 9/9, TypeScript passed 258/258 and type checking passed. The independent run compared 100 HTTP responses and exercised 205 registered API operations by inventory, then verified SQLite integrity, foreign keys, progress writes and TypeScript reopening Rust state and a Rust snapshot. Verified the Rust Anything Windows archive against the handoff checksum. Both servers passed 50/50 replay cases on each prefix after the fix. Five rounds of concurrent synthetic Windows software playback, scans, ranges and cleanup passed.

The route inventory and replay establish sampled behavior. Full per-handler mappings and signed-resource refresh across switches remain open, including subtitle and alternate audio selection, podcasts, photos, comics, ROMs, downloads and trickplay. The [private-library progress checkpoint](#s1-video-progress-after-making-a-library-private--december-13-2026) covers progress writes and watched flags. The earlier denial tests cover hidden playback and restricted history and collection mutations. The Windows load test did not measure process-tree CPU/RSS or exercise unavailable storage during playback. See S6 for packaged restart and rollback.

### S2 · PASS for shared Home and native builds · December 12, 2026

Kept the server layout and the TV APK fallback. Extended the web and TV adapters to tolerate malformed optional rows. The web caps the optional collections request, avoids it when the layout excludes collections, and can show reading or podcast Continue entries with no indexed video or music. Expanded `docs/shared-clients.md` with the screen and action inventory. Six focused JS tests passed. Chrome passed sign-in, play, seek, save, reload, resume, carousel keyboard and simulated swipe, missing artwork, legacy layout without collections, and sign-out. The TV unit suite and APK assembled on Windows with JDK 17 and SDK 36. The phone APK assembled and Gradle reported no phone unit-test sources. Electron's 22 reference tests passed.

Live casting, Android WebView, D-pad Back restoration, account-authorized YouTube, tuner and hardware decoding remain device checks. TV-only behavior stays in its native implementation. The older-server web test supplied the packaged static layout. TV continues to support older servers using its bundled resource.

### S3 · PASS · December 12, 2026

Extracted typed agent jobs, endpoint advertisements and ordered, timeout-bounded endpoint selection to `rust-client`. Rust server registration and polling use the wire types. The native agent and Tauri shell use the shared endpoint selector. Kept separate manifests and target directories, with the headless server free of GUI dependencies. Updated the locked server dependency and copied the crate into the Docker build context. Shared crate tests passed 2/2 and the independently built server passed 9/9. Linux AMD64 and ARM64 builds succeeded under separate local tags. ARM64 was cross-compiled and the packaged check uses emulation.

### S1 follow-up · PASS for signed-link, track and unavailable-share fixtures · December 12, 2026

Extended the route inventory with sampled static and implicit HEAD registrations and wrote the [behavior and worker map](coverage.md). The expanded independent runner passed 125 comparisons plus the stateful flows. The private-library fixture verified owner-only Home and media details through both API prefixes, even when the admin header selected a different profile. Both servers returned 503 when generated library roots were moved aside, kept the selected catalog item and rescanned after restoration. Both produced WebVTT from embedded subtitles and HLS with alternate audio on the requested seek timeline. Matching copies of the signing key proved that old scoped photo, comic, ROM, offline video, trickplay and podcast URLs return 401 on Rust. Fresh URLs served the test assets. The fresh podcast URL reached provider policy and returned 502 for its deliberately blocked enclosure. Reopening the detail route or requesting the asset issues a fresh URL. Cached-client behavior on physical devices and a real podcast enclosure remain open.

The final reference suite passed 259 tests. The Windows x64 benchmark used three alternating trials and generated clip playback, with three concurrent first-frame reads and a rescan per trial. All requests and decode assertions passed.

| Median | TypeScript | Rust |
| --- | ---: | ---: |
| Launch through health | 1,334 ms | 117 ms |
| Idle server working set | 87.68 MiB | 28.44 MiB |
| Search p50 / p95 | 15.44 / 16.69 ms | 15.42 / 16.70 ms |
| Sequential rescan | 295 ms | 80 ms |
| First decoded frame, earliest / latest session | 274 / 297 ms | 251 / 274 ms |
| Sampled process-tree peak RSS | 194 MiB | 143 MiB |
| Sampled process-tree CPU time | 2,891 ms | 766 ms |

The TypeScript reference uses tsx startup. The CPU and RSS sampler excludes startup and separately launched client decoders. Short-lived child processes can fall between samples. Physical staging still needs stalled shares and representative high-bitrate workloads.

### S4 · PASS for standalone agent and transfers · December 12, 2026

Built `desktop-native` on Windows and passed six Rust tests, locked Clippy and the loopback exchange in `server/scripts/rust-desktop.mjs`. The exchange exercised outbound failover, authorized folder index, HEAD, exact byte ranges, simulated tuner lineup, FFmpeg transcode/decode and agent restart. Two 24 MiB uploads had matching SHA-256, with no overwrite on collision. A denied upload left the library empty and an interrupted request removed its partial file. The binary uses streaming upload bodies and requires no Node runtime. The Windows tests covered paths with spaces, hidden and escaping path rejection, missing helpers and cleanup when publishing a rip fails. The later Linux run covered the Unix symlink assertion, which also runs in CI. Optical hardware, sustained large-transfer memory measurement and stopping a real active tuner stream still need acceptance.

### S5 · PASS for packaged preview smoke, desktop acceptance open · December 12, 2026

Built a separate Windows NSIS target with native setup, reconnect, tray, upload/file picker and sharing windows. The remote player has no local capability. Uploads and the agent reuse the native library. App settings and WebView2 storage use the preview identifier or a dedicated test directory. The packaged WebView2 smoke verified H.264 playback, fullscreen, connection, persisted fixture storage, remote command denial, upload library selection and agent start/stop using loopback HTTP only. The Electron reference tests and an isolated build of its Windows installer passed. Remaining desktop checks and integration differences are listed in [desktop acceptance](desktop.md).

### S2 follow-up · PASS · December 12, 2026

The TV and web tests now load the same partial Home fixture. Both preserve distinct titles with the same label and skip malformed optional items. Chrome reproduced an unhandled skipped view transition while routes changed quickly. The web app now guards against stale renders and observes the optional animation promises. Chrome passed the interrupted collections request, legacy layout, small cover set, swipe and playback on the rebuilt AMD64 image. TV passed all 17 unit tests and assembled again. ADB showed no connected devices. Inspection of the built TV APK confirmed the canonical Home asset is included and the test fixture is excluded.

### S4 follow-up · PASS · December 12, 2026

The six native tests also passed in a disposable Linux AMD64 Rust container, including the Unix symlink containment assertion. Verified the final agent binary again with the loopback server and expired upload connection. No service was installed.

### S5 candidate · PASS for executable and signatures · December 12, 2026

The exact preview NSIS installer is 3,900,234 bytes with SHA-256 `71d8502d5ece8f696ca9743b593be74baa8e31be7f41a3838f23112f4d5276a6`. The packaged executable is 16,519,168 bytes. WebView2 reached the debugging endpoint in 1,426 ms on first launch and 1,009 ms on restart. The reference Electron NSIS installer is 81,730,438 bytes. The signed-update fixture accepted the disposable version-bound signature and rejected both modified bytes and an incorrect announced version. The local preview has no update feed and the existing Electron update channel is unchanged.

### S6 · Local server candidate verified · December 12, 2026

The [cutover and rollback proposal](release.md) records the exact AMD64, ARM64 and TypeScript rehearsal image IDs. The Windows native load test passed five rounds. The exact Linux AMD64 image passed all 30 rounds with zero reported test failures, packaged Chrome, WebDAV/FUSE, simulated provider scripts and graceful restart during playback. Both architecture packages passed the pinned replay with 50/50 per prefix, and rollback preserved Rust-written progress. Restoring the immutable rehearsal snapshot recovered the prior value. The AMD64 Compose override passed Docker health and returned the same embedded and packaged Home layout without mounting the web source. CI now builds the phone, checks the shared crate and agent exchange, and builds and smoke-tests the opt-in Tauri artifact with test signatures. Hosted CI, device acceptance and production release remain open. No deployment or publication was performed.

### S6 offsite fixture · PASS · December 12, 2026

On native Windows, the local filesystem copy and a loopback HTTP PUT sink received byte-identical SQLite snapshots. Restoring the received file into a separate server preserved the synthetic 33-second resume position. SQLite integrity and foreign key checks passed. This simulated offsite path used neither external endpoints nor existing server data.

### S5 Windows Sandbox acceptance · PASS · December 12, 2026

Inside a network-disabled Windows Sandbox, installed Microsoft's signed standalone WebView2 prerequisite into the guest, then installed, launched and silently uninstalled both exact candidates. The first install attempt lacked WebView2. The first comparison observed the NSIS launcher exit before its child had removed the app, so the fixture now waits for the executable to disappear. The repeat verified removal of both executables. The guest shut down after the result was written.

| Single Windows Sandbox sample | Tauri preview | Electron reference |
| --- | ---: | ---: |
| NSIS installer | 3.72 MiB | 77.94 MiB |
| Installed app files | 15.83 MiB | 268.36 MiB |
| Launch through a visible setup window | 803 ms | 6,227 ms |
| Idle process-tree working set | 331.64 MiB | 360.10 MiB |

The installed Tauri size excludes the separately installed shared WebView2 prerequisite. Working sets sum each child process and can count shared pages more than once. This was one fresh guest sample. No installer ran on the host operating system.

### S6 interrupted recording fixture · PASS · December 12, 2026

In the exact AMD64 image, a rate-limited local rclone HTTP fixture kept a generated recording active long enough to confirm its FFmpeg process. Killed that disposable container and started it with the same disposable data. The recording returned as failed with the server-stopped reason and no stale FFmpeg process. This check simulates a process crash with generated media. Physical tuner and NAS acceptance remain open. The local release candidates remain opt-in.

### S4 tuner cancellation and slot reuse · PASS · December 12, 2026

The Windows standalone exchange in server/scripts/rust-desktop.mjs held a synthetic tuner stream open, verified a second viewer received HTTP 503 at the one-slot limit, closed the first viewer, observed teardown of its upstream and reused the released slot to receive media. The fixture allows five seconds for the agent to reap FFmpeg and release the slot. Ran the complete loopback exchange against the native Rust server, including the original upload, authorization and folder tests. Physical tuner acceptance remains open.

### S5 Windows settings, instance and pairing follow-up · PASS · December 12, 2026

The Tauri setup can explicitly import validated Electron server addresses. The preview keeps its own pairing credentials. A second invocation forwards maintenance actions or focuses the running app. Windows power requests follow audible WebView2 playback and sharing activity. Locked Cargo formatting, Clippy and tests passed. The disposable updater signature test passed. The opt-in NSIS installer built with Tauri CLI 2.13.1. The packaged WebView2 smoke passed upload forwarding, playback, fullscreen, data sharing, native pairing against a disposable Rust server and persistence of the same authenticated profile after restart. The Windows CI definition builds the fixture server for the same smoke. Hosted CI still needs a run.

The latest NSIS installer is 3,920,252 bytes with SHA-256 5d79e2f777445cfb34cf186710946cfc256a4a59ce8706201df77429644efded. In a single network-disabled Windows Sandbox repeat, both installers installed, opened a visible window and uninstalled. The Tauri and Electron installed sizes were 16,706,670 and 281,391,717 bytes. Window launch took 810 and 8,236 ms. Idle process-tree working sets were 349,372,416 and 335,155,200 bytes. The guest alone received the signed WebView2 prerequisite. Physical sleep, device codecs and integrated disc acceptance remain open.

### S2 native TV Continue and reader follow-up · PASS for build and unit tests · December 12, 2026

HomeLayout.kt, HomeScreen.kt and Api.kt accept typed book and podcast Continue cards, preserve their native activation and add native dismissal for stored entries. MainActivity.kt and Podcasts.kt open the saved episode. Reading.kt resumes the saved EPUB location or PDF page and records changes to the same profile-specific server progress used on the web. The Android TV Gradle test and debug APK build passed with assertions for route parsing and stored reading positions. The on-device reader and playback checks remain separate from this build evidence.

### S1 invite lifecycle and layout cache · PASS · December 12, 2026

Added paired checks in server/scripts/rust-parity.ts for layout Last-Modified revalidation and HTTP 304 with an empty body. Both API prefixes alternated between creating and redeeming a one-device invite. Two concurrent redeems yielded one device, restricted writes stayed denied, and revocation removed the invite and invalidated the device credential. TypeScript type checking passed, and the full Windows parity run passed with 141 HTTP response comparisons. The SQLite integrity, rollback and saved-progress checks also passed.

### S5 Windows upload shortcut · PASS for packaged executable · December 12, 2026

The Windows WebView2 host handles the existing Electron Control+U shortcut for the native upload window. It handles a physical key event in the host and keeps the remote page outside the upload capability scope. Formatting, Clippy and locked Cargo tests passed. The rebuilt NSIS installer is 3,916,925 bytes with SHA-256 364ba9634a3fcc0b2876e28604616e2f3ee9be531114c6dcbddabebdc626c2fa. The packaged WebView2 smoke passed Control+U, second-launch forwarding, playback, fullscreen, sharing and real fixture pairing across a restart. Previous Windows Sandbox measurements above are for earlier exact installers.

### S2 phone WebView pairing · PASS · December 12, 2026

A disposable Android 34 emulator installed the existing phone debug APK, entered an isolated Rust server address through the native screen, used the WebView pairing flow, showed signed-in Home, then restored signed-in Home after force-stop and relaunch. The emulator used an ADB reverse connection to the loopback fixture and was shut down afterward. Physical playback, casting and background audio remain open.

### S4 optical helper cancellation · PASS on Windows and Linux · December 12, 2026

The CLI now waits for an interrupted disc helper to exit before removing staging. A Windows PowerShell fixture held an exclusive file handle in the staging directory, then cancellation reaped the process and staging removal succeeded. The corresponding Linux fixture cancelled a sleeping helper. Seven locked native tests passed on Windows and in a disposable Debian Rust container. Formatting, Windows Clippy and the full native server exchange also passed. Actual optical media and installed proprietary tools remain device-dependent.

### S5 native disc selection · PASS for helper tests and packaged regression smoke · December 12, 2026

The Tauri tray opens a native drive or directory picker for DVD and Blu-ray playback. It uses the same Rust optical helpers as the CLI. Tests covered DVD and Blu-ray layouts, roots and nested folders, paths with spaces, and unsupported folders. Windows passed eight locked desktop-native tests, Tauri Clippy and Tauri unit tests. The rebuilt packaged executable passed the WebView2 regression suite, including the upload shortcut and fixture pairing. Its NSIS installer is 3,953,902 bytes with SHA-256 b685e942a223658c3bcf45f387af7bde7080338f584028f99158fe8e86bc25ce. Physical playback, automatic insert prompts, eject and ripping directly into a library remain open.

### S2 reader write coalescing · PASS for TV build and unit tests · December 12, 2026

Book progress now submits the first change without a debounce interval and coalesces movement during an active request. The TV build and all 19 Gradle unit tests passed.

### S2 Android TV Continue and EPUB on an emulator · PASS · December 12, 2026

Installed the debug APK on a disposable Android TV 36 emulator. A Rust fixture issued a temporary device credential for the isolated profile, which was seeded into the debug app. Native Home displayed a Continue card for a generated book. D-pad navigation opened its saved second chapter, advanced to chapter three, wrote the new chapter position to that profile in Rust, and returned to Continue. The TV pairing screen was exercised separately without completing approval in the automation. Physical focus and playback, podcast and PDF playback journeys, and account-backed casting remain open.

### S1 update distribution contracts · PASS · December 12, 2026

Published disposable manifest and package bytes into each fixture data directory. Both API prefixes returned the same JSON manifests, package bytes, content type, length and nosniff policy for TV, phone and desktop. HEAD returned the corresponding headers with an empty body. Both servers denied anonymous TV update requests and allowed public phone and desktop update fixtures. TypeScript type checking and the full paired suite passed with 163 HTTP comparisons. The production drop folder and distribution endpoints were untouched.

### S5 final Windows installer repeat · PASS · December 12, 2026

The network-disabled Windows Sandbox verified the exact b685e942a223658c3bcf45f387af7bde7080338f584028f99158fe8e86bc25ce preview installer and the Electron reference. Both installed, launched and uninstalled. The guest alone received the signed offline WebView2 prerequisite. This was one fresh guest sample. The shared WebView2 runtime is outside the preview's installed file total. Summed process-tree working sets can count shared pages more than once.

| Windows Sandbox sample | Tauri preview | Electron reference |
| --- | ---: | ---: |
| Installed app files | 16,843,886 bytes | 281,391,717 bytes |
| Launch through a visible window | 737 ms | 5,755 ms |
| Idle process-tree working set | 340,750,336 bytes | 390,492,160 bytes |

The disposable versioned updater signature test also passed. The local server image IDs, rollback and the remaining deployment gates are in release.md. Physical hardware, supported provider authorization and hosted CI remain separate acceptance checks.

### Local verification checkpoint · December 12, 2026

The latest native sources passed eight locked tests each on Windows and Linux. Windows formatting, Clippy and the loopback upload and tuner exchange passed. The original Electron suite passed all 22 tests again. The worktree diff check passed. The two existing preview containers remained running, and the recorded server and reference image IDs still matched. This checkpoint used synthetic data and credentials, Android emulators and Windows Sandbox. Hosted CI, physical devices, target-provider authorization and the desktop exceptions in desktop.md remain open. The cutover requires those checks and separate authorization.

### S1 recurring DVR, retention and device roles · PASS · December 12, 2026

Added recurring DVR coverage to server/scripts/rust-parity.ts. Both real background schedulers expanded the upcoming case-insensitive guide match with the configured padding and ignored an unrelated programme and a match outside seven days. Both accepted explicit cancellation and rule removal. The Rust retention test verified idempotent cleanup of old and watched recordings, library rows and associated progress, while preserving the newest unwatched recording. All ten Rust tests passed.

The paired account fixture verified that only the root token can change a device role, the same credential changes permissions when demoted, a manager can read DVR state, and a manager cannot export a backup. An expired invite consumed no redemptions and created no device. The complete paired suite and TypeScript type check passed with 182 HTTP comparisons. All databases and programme guide rows were disposable.

### S1 profile PIN on a reassigned device · PASS · December 12, 2026

The same paired device was demoted and reassigned to the restricted profile. Both servers returned the new profile and lock state, rejected the administrator PIN for that profile and accepted its own PIN through the versioned endpoint. The fixture cleared the profile PIN and restored the original device role after the check. TypeScript type checking and the complete paired suite passed with 189 HTTP comparisons.

### S5 server recovery · PASS in the Windows debug app · December 12, 2026

The native player now confirms health after a failed WebView2 navigation and reopens bundled setup when the server is unavailable. The initial smoke reproduced a disconnect with no recovery. The repeat closed the active loopback server, recovered to the saved alternate origin, and persisted that order. A separate relaunch started offline and the setup retry recovered when the fixture resumed answering health requests. Accepting and cancelling a browser prompt both passed. The final packaged recovery smoke and exact installer repeat are tracked separately.

### S1 rejected recurring bookings · PASS · December 12, 2026

The paired regression reproduced a TypeScript rule changing its retention settings after a duplicate response and an orphan rule being created for an unknown channel. TypeScript now creates the rule and its first recording in one transaction, rolling back both on rejection. Rust already preserved the original state. The complete suite passed with 192 paired responses and 259 TypeScript tests. The derived AMD64 TypeScript image nerdflix-node:sol-s6-59a4-r3 passed network-disabled checks for duplicate, tuner conflict and unknown-channel failures, and the disposable Docker rollback against the recorded AMD64 Rust candidate. The previous rehearsal images remain available.

### S5 packaged server recovery · PASS · December 12, 2026

The opt-in Windows package passed the native smoke, including prompt accept and cancel, a normal HTTP 404 on a healthy server, reconnecting to its saved alternate after the main navigation failed, retrying after an offline launch, and keeping its paired profile after restart. The first attempt at the optional foreground Ctrl+U check timed out. The repeat focused the fixture player before simulating the key and passed. Formatting, Clippy and locked Tauri unit tests passed.

### S5 exact Windows recovery installer · PASS · December 12, 2026

Windows Sandbox installed, launched and removed the 3,957,747-byte preview installer with SHA-256 5e65bc99e64a2a3900b641df4a34d013d1655585ed1bd5d0e5746661827f823e and the same Electron reference. The guest installed the signed offline WebView2 prerequisite. In this one guest sample, the preview and reference used 16,889,966 and 281,391,717 installed bytes. The visible windows opened in 703 and 6,273 ms. Idle process-tree working sets were 348,397,568 and 381,906,944 bytes. The preview installed-file total excludes the shared WebView2 runtime. Production, existing previews and distribution were untouched.

### S4 sustained desktop upload · PASS · December 12, 2026

The opt-in rust-desktop.mjs fixture uploaded 268,435,456 bytes through a throttled loopback proxy. It checked the final progress value, destination size and SHA-256, then confirmed that the uploader requested a scan after successful completion. The repeat took 34.9 seconds from sampler readiness. Sampled process-tree working-set peaks were 10.03 MiB for the native uploader and 39.17 MiB for the Rust server, from 618 and 600 samples. Stopping a separate transfer after at least 4 MiB removed its staging file, published no new file and requested no scan. The original agent, transfer authorization, collision and tuner fixture checks passed in the same run.

### S4 and S5 HDHomeRun discovery · PASS for loopback and packaged control · December 12, 2026

Added discover-tuners to the standalone agent and a scoped finder to the Tauri sharing window. Discovery is started by the user. It lists deduplicated private and link-local IPv4 results and leaves the selected address editable. The HTTP fixture verified the GET request, absence of credentials, and filtering of malformed, duplicate and public addresses. Native tests passed 9/9 on Windows and Linux, and locked Clippy passed. The packaged WebView2 smoke confirmed the local finder control and remote command isolation along with the existing sharing and recovery checks. The real discovery service and physical tuners remain unexercised.

### S6 offsite retry, retention and heartbeat fixture · PASS · December 12, 2026

The new rust-backup.mjs fixture verified the startup heartbeat and rotation to seven daily snapshot files. It then rejected the first PUT with HTTP 503, checked that the server displayed failure and kept the snapshot, updated the live database and restarted. The retry sent byte-identical SQLite content and recorded offsite success. The restored snapshot passed SQLite integrity and foreign-key checks and reflected the database before the intervening write. The fixture passed on native Windows and with the exact AMD64 Rust candidate binary copied into a disposable network-disabled Docker harness. The Linux CI definition includes the fixture. Hosted execution and external provider restore remain open.

### S5 exact Windows discovery installer · PASS · December 12, 2026

The 3,950,506-byte preview installer with SHA-256 7f41d5c81f0633b49b71c2520681fa891da8e3321929f5ed60ca3029dc2df356 and the prior Electron reference both installed, opened a window and uninstalled in network-disabled Windows Sandbox. After the guest installed the signed offline WebView2 prerequisite, the preview and reference used 16,895,598 and 281,391,717 installed bytes. One visible-window sample measured 734 and 6,264 ms, with idle process-tree working sets of 348,114,944 and 358,617,088 bytes. The preview byte total excludes the shared WebView2 runtime.

### S1 emulator save isolation · PASS · December 12, 2026

The versioned HTTP fixture used two adult profiles and a restricted child profile. Both servers showed the second adult had no save before writing, stored distinct byte sequences for the two adults, preserved the second save after an invalid update, and denied read and write requests for the child profile. TypeScript type checking and the full parity run passed with 201 HTTP comparisons.

### S5 protected sharing resume · PASS in the Windows debug app · December 12, 2026

Added opt-in sharing resume on app launch. Only the local sharing window can start, inspect or stop the worker. Windows Data Protection encrypts the saved configuration for the current user, and the protected file binds the key to the chosen sharing server. The restart fixture changed the player server and observed authenticated sharing resume on the original server alone. Stop removed the saved configuration and disabled the next launch. The fixture also recovered from a corrupt protected file. Five Tauri tests and the disposable updater signature test passed. Neither OS sign-in settings nor any shared server or real tuner was used.

### S1 HLS least-recently-used eviction · PASS · December 12, 2026

The new fixture opened three sessions and refreshed the first playlist before opening a fourth. The second session became unavailable and the refreshed first, third and fourth playlists remained usable. The check passed on the exact recorded AMD64 and emulated ARM64 Rust images alongside one playback, scan, range, health and cleanup load round each. TypeScript type checking and all 68 application tests passed with the corresponding refreshed-session assertion.

### S1 profile playback limits · PASS · December 12, 2026

Both isolated servers rejected incomplete viewing hours and a zero stream limit. A two-device invite then verified that a profile capped at one device admits the first device, denies a second, and lets the original device start again. Both enforced the configured hours and admitted the second device after the limits were removed. The fixture removed the invite and profile afterward. TypeScript type checking and the entire paired run passed with 217 HTTP comparisons.

### S1 combined live and on-demand HLS limit · PASS · December 12, 2026

In each server, the paired fixture opened three on-demand sessions, refreshed the first playlist and then opened the simulated live channel. The least recently used on-demand session was evicted. Both remaining on-demand sessions and the live playlist returned media segments. The fixture deleted all four session identifiers. Type checking and the full paired run passed with 230 HTTP comparisons.

### S5 exact Windows installer with protected sharing · PASS · December 12, 2026

The packaged WebView2 smoke passed normal sharing, opted-in resume to the original server after switching the player, stopping and clearing the saved file, and recovery from a damaged protected file. The paired user profile survived a separate restart. The exact 4,011,395-byte preview installer with SHA-256 999830cc2788a194c7b432d0d062dd836da0a44d7ed8087a83da7e14ede013e9 and the recorded Electron reference both installed, launched and uninstalled in network-disabled Windows Sandbox. The preview and reference used 17,124,974 and 281,391,717 installed bytes. One visible-window sample measured 868 and 6,880 ms, with idle process-tree working sets of 351,129,600 and 372,707,328 bytes. The preview file total excludes the shared WebView2 runtime. Existing previews, production and distribution were untouched.

### S4 and S5 direct optical library import · PASS for Windows and Linux simulated helpers · December 12, 2026

The native import-disc command and the Tauri Add to library window stage selected titles or tracks before starting a transfer. The preview offers a native insertion prompt, drive selection, video title and episode naming, and optional audio CD ejection. The Rust drive-state test covers insertion, replacement, removal and reinsertion. Windows and Debian Linux passed locked desktop-native Clippy and all ten native tests. Windows formatting also passed. With NERDFLIX_TEST_DISC_IMPORT enabled, server/scripts/rust-desktop.mjs passed on Windows and in a network-disabled Linux container using the exact AMD64 Rust server binary. The fixture rejects a non-admin key before helpers run, rejects an unknown title, publishes nothing after a later title fails, retries unavailable CD metadata, checks the audio eject argument, and matches the bytes and index entries for two video titles and one audio track. Linux also cancels a slow helper with SIGINT and verifies scratch cleanup. A disposable Chrome renderer fixture covered preferred drive selection, validation of selected video titles, episode naming fields, audio eject selection, progress and cancellation. CI now enables the simulated disc import in the Linux server job. The workflow parses locally. Physical disc I/O and hosted CI still need acceptance.

### S4 and S5 desktop server discovery · PASS for native and renderer fixtures · December 12, 2026

The local Tauri setup window now uses the standalone desktop-native private IPv4 finder. It probes the two existing ports without credentials, proxies or redirects. Discovery starts on request, fills the selected address and lets the user confirm with Connect. The loopback health fixture rejected an unhealthy response and a redirect with a healthy-looking body. Windows and Debian Linux passed locked native Clippy, all eleven native tests and the full desktop server exchange with disc import enabled. A disposable Chrome renderer fixture verified requesting discovery, keeping manual entry after an empty result, selecting a result and explicitly connecting. No scan was run against the host LAN or the existing previews.

### S5 first rebuilt optical installer · PASS for WebView2 smoke, FAIL for Sandbox comparison · December 12, 2026

The 4,108,172-byte disc-import installer with SHA-256 d8d0927b3622c41a10fd72cdf4ea93f8f435625a08e6ba4693dac38659e45977 passed the packaged WebView2 smoke. Windows Sandbox installed, opened a window and removed the Tauri app. The guest's offline WebView2 prerequisite hit its 240-second timeout and its Electron comparison installer exited with Windows access violation 0xC0000005. The guest log showed blocked Microsoft updater configuration requests with networking disabled. No comparison metrics were accepted from this run. Retest the newer build containing LAN setup discovery after the build and Docker checks finish, using the same isolated comparison and signed offline runtime.

### S5 and S6 rebuilt Windows preview with local-server discovery · PASS · December 12, 2026

The 4,131,295-byte NSIS candidate has SHA-256 89d5029e1c76f4f23a7a3ceb0d9ad63b16b1c5806e365040d47823a49ddf616f. Locked Tauri Clippy, five unit tests and the disposable versioned signature fixture passed. Packaged WebView2 covered the local finder control, denial from the server-hosted renderer, playback and fullscreen, prompts, uploads and sharing, saved alternate recovery, and paired-profile persistence. The existing Electron reference tests passed 22/22. The two Docker previews stayed healthy. The exact candidate and the same Electron reference both installed, opened and uninstalled in network-disabled Windows Sandbox after the signed offline WebView2 prerequisite completed. The installer and the guest's staged copy had matching hashes. In this single sample, the preview and reference used 17,727,086 and 281,391,717 installed bytes, opened visible windows in 693 and 6,021 ms, and had idle process-tree working sets of 431,083,520 and 367,378,432 bytes. The preview installed-file total excludes the shared WebView2 runtime. Physical optical, sleep and device checks and hosted execution remain open. Production, existing previews and distribution were untouched.

### S1 profile history, Continue and watchlist lifecycle · PASS · December 12, 2026

The paired HTTP fixture exercises video progress, marking watched and unwatched, single-item dismissal, clearing the active profile's history, watchlist removal and repeated deletion across both API prefixes. It checks that dismissing Continue leaves the watchlist intact and that the original profile's history and watchlist survive every mutation of the second profile. TypeScript type checking passed. The full paired suite matched 258 HTTP responses on Windows and in a network-disabled Linux harness using the exact recorded AMD64 Rust and TypeScript reference binaries. SQLite integrity, foreign keys and TypeScript reopening Rust-written progress passed in both runs.

### S1 static cache and protected HEAD behavior · PASS · December 12, 2026

Paired tests verify that the web entry point, JavaScript, stylesheet, service worker and shared Home layout match in bytes. Unconditional HEAD returns matching metadata and no body. Conditional GET and HEAD return 304 with no body under each server's Last-Modified validator. On both API prefixes, HEAD for media details, history, Continue and watchlist returns 200 with an admin credential and 401 without credentials. The tests check the JSON content type and empty bodies for both responses. TypeScript type checking passed. The full paired suite matched 293 HTTP responses on Windows and again in a network-disabled Linux harness using the exact recorded AMD64 candidate artifacts. No runtime sources or release artifacts changed in either S1 coverage slice.

### S4 and S5 Windows media helpers · PASS for native and renderer fixtures · December 12, 2026

The Add to library window reports the same five executable families as the standalone tools command. Sharing only offers FFmpeg and can resolve an installed helper from the usual WinGet locations. A native confirmation names the requested package and its agreements. The installer uses the Windows App Installer alias, an exact allowlisted package ID and the community source, with existing versions preserved. The five IDs were checked against Microsoft's public manifest repository. [WinGet manifests](https://github.com/microsoft/winget-pkgs/tree/master/manifests) Windows formatting passed. Locked Clippy, 12 native Rust tests and the complete desktop exchange with simulated disc import passed on Windows and Debian Linux. The disposable Chrome renderer fixture verified opening inventory, cancellation and refresh after a simulated success. The packaged WebView2 smoke verified the five-item upload inventory, the FFmpeg-only sharing inventory and denial of the installer from the server renderer. In a separate packaged run, the app inherited a temporary LOCALAPPDATA and a system-only PATH. Native UI Automation cancelled the first confirmation without creating a marker. Confirming the second prompt invoked only the compiled fixture WinGet alias, recorded the exact cyanrip argument vector and refreshed the installed status. Verification used no live package installs.

### S5 and S6 media helper preview installer · PASS · December 12, 2026

The rebuilt NSIS installer is 4,153,409 bytes and has SHA-256 c9567b9c93a24de6a5a0d37d12648a28e5fb5b07f05c3a65d0ec6098a7962157. Locked Tauri Clippy, five unit tests, the disposable update signature check, the full packaged WebView2 smoke and all 22 Electron reference tests passed. The staged installer matched the candidate's hash. In a network-disabled Windows Sandbox, the signed offline WebView2 prerequisite completed and both the preview and the Electron reference installed, opened and uninstalled. The preview and Electron used 17,853,550 and 281,391,717 installed bytes, 717 and 6,636 ms to a visible window, and 425,353,216 and 352,301,056 idle process-tree working-set bytes in this one guest sample. The preview file total excludes the shared WebView2 runtime. Real helper downloads and physical devices remain unexercised. Production, existing previews and distribution were untouched.

### S1 live lineup and guide recovery · PASS · December 12, 2026

The paired HTTP fixture now fetches M3U, gzip-compressed XMLTV and MPEG-TS from a disposable loopback provider. An HTTP 503 from the lineup returned 502 and preserved channels and guide slots. An HTTP 503 from the guide returned a guide error with a successful lineup and kept the previous schedule. Returning the upstream to service replaced the guide slot. Verified both API prefixes and retained the end-to-end playback and DVR checks. The servers use different wording in provider errors, so the comparison checks the status, upstream code and persisted results. TypeScript type checking passed. The full suite matched 300 HTTP comparisons on Windows and in a network-disabled Linux harness using the exact recorded AMD64 Rust and TypeScript binaries.

### S1 hourly Rust live refresh · PASS · December 12, 2026

The Rust unit fixture starts the real background refresher and advances Tokio time. No request occurred before the first hour. The worker tried an unavailable stale provider, left it eligible for retry, and continued to import the next stale provider. Fresh and disabled entries kept their previous timestamps. The fixture uses a disposable database and loopback HTTP. Windows formatting and locked Clippy passed, and all 11 Rust tests passed on Windows and in the network-disabled Linux build stage. The clock controls are test-only and the release binaries were unchanged.

### S1 and S6 packaged WebDAV stall and recovery · PASS on AMD64 and emulated ARM64 · December 12, 2026

The packaged FUSE fixture now indexes generated media in a separate remote library. It pauses only its disposable loopback WebDAV provider, checks that a cold FUSE read stays pending, then decodes a local HLS frame, runs a scan and reads the indexed remote item's catalog record during the stall. The mount directory metadata is already cached, while the pending file contents are cold. Resuming the provider completes the pending read with byte-for-byte equality. The fixture also verifies remount and removal, including unregistering the remote library and hiding its item from Home while the local item stays available. The exact recorded candidates passed with two AMD64 rounds and one emulated ARM64 round, including clean restarts. This simulates a short provider stall. Physical NAS failure and a prolonged outage remain separate acceptance checks.

### S1 playlist and collection mutations · PASS · December 12, 2026

The paired fixture now verifies playlist rename, partial reorder with duplicate and unknown IDs, item removal and deletion. A second adult profile received 404 for access and mutations, and the owner retained the same order and name. Shared collection reads showed the private library item only to its owner. Case-insensitive name collision and restricted-profile mutations left the collection unchanged. Item removal and deletion preserved the original collection. Both API prefixes were exercised. Type checking passed, and the paired suite reached 335 HTTP comparisons on Windows and against the exact AMD64 candidate in a network-disabled Linux harness.

### S1 episode grouping and metadata reset · PASS · December 12, 2026

The paired fixture scans two generated episodes with distinct show keys. A restricted profile, a self-merge and a missing destination leave the source group and edits unchanged. A valid merge uses the target key and year, keeps both episodes in season order, and survives a rescan. Splitting produces a separate durable group. Clearing the overrides and rescanning restores filename-derived grouping. The first comparison exposed unequal fixture state from the preceding Rust-only DVR capture. The fixture now verifies that both databases have indexed and probed that recording before comparing the two episode scans. Type checking and all 358 paired HTTP comparisons passed on Windows and in a network-disabled Linux harness using the exact recorded AMD64 artifacts. No runtime source or candidate artifact changed in these catalog verification slices.

### S1 media removal and sidecar preservation · PASS · December 12, 2026

The paired suite uses separate generated media files for the two servers. A denied profile request kept the video, subtitle and related rows intact. An administrator's successful request removed the video and its subtitle and cascaded progress, watchlist, playlist and collection entries. It preserved an indexed same-stem sibling and an unrelated subtitle. Removing a catalog entry for an already-missing file also succeeded, and subsequent requests returned 404. TypeScript type checking and 369 paired HTTP comparisons passed on Windows and in a network-disabled Linux harness using the exact recorded AMD64 binaries. The original library and both previews were untouched.

### S1 and S6 read-only remote deletion · PASS on AMD64 and emulated ARM64 · December 12, 2026

The packaged WebDAV/FUSE fixture attempted to remove an indexed item from the remounted read-only share. Both exact candidates returned 409, kept the catalog entry available and preserved the original bytes. One load round and a restart passed on each architecture, along with the existing stall, recovery and detach checks.

### S2 TV emulator playback, tracks and Back focus · PASS · December 12, 2026

The Android TV 36 emulator ran the debug APK against a disposable loopback Rust server. The fixture paired a temporary device through the API and seeded that credential into the debug app. D-pad navigation selected a Continue poster with 18 seconds saved. The player advanced and wrote 40.687 seconds to the same profile. The native audio menu switched from English to Spanish and showed the Spanish track selected when reopened. Back returned focus to the original Continue poster. A second fixture used embedded English subtitles. The D-pad menu selected the track and the generated caption was visible on the paused video. Back again returned focus to Continue and retained the saved position at 23.131 seconds. The TV debug build and all 19 Kotlin tests passed. The emulator used generated audio and artwork and an ADB reverse connection, so physical remote, decoder, audio output and casting acceptance remain open.

### S2 Android TV album queue and mini-player · PASS · December 12, 2026

The previous APK reproduced a queue regression. The generated first track finished while minimized and the second never received progress. Android TV now starts the playback queue from the album track list returned by the server, both from the Music carousel Play button and from an individual track in the album screen. A standalone playback action replaces any prior queue. On a disposable Android TV 36 emulator paired to a loopback Rust fixture, both album entry points advanced to the second track without foregrounding the player. The album-screen path continued across navigation to Home and removed Now playing at the end of the second track. Rust stored both completed positions. The carousel path independently saved progress for the second track. The debug APK and all 19 Kotlin tests passed. Physical output, wake behavior and individual visualizers remain open.

### S2 TV profile switching during playback · PASS for the unlocked profile path · December 12, 2026

The baseline emulator exposed a profile picker with no D-pad focus when opened over minimized playback. Code inspection also found that asynchronous progress and HLS cleanup used the mutable active credential. The picker now focuses the first account. Account changes stop playback, clear the queue and profile-specific views, and use the original playback credential and server addresses for final progress and session cleanup. The first repeat exposed an unlocked-account handler that still bypassed cleanup. Both switch paths now use the same handler. On a disposable Android TV 36 emulator with two actual Rust fixture profiles, switching via D-pad cleared Now playing and returned to Home. The first profile kept its final 76.235-second position, the second had no progress entry, and both results remained unchanged after a further wait and app restart. The restarted chooser showed the second profile as current. All 19 Kotlin tests and the debug APK build passed. A PIN-locked switch during playback and physical-device acceptance remain open.


### S2 Android TV PIN switch during playback · PASS on emulator · December 12, 2026

The Android TV 36 emulator reproduced a PIN screen with no focused digit. The keypad now focuses the first digit when it opens. After the debug APK rebuild, a disposable Rust fixture paired two profiles and set a PIN through the account API. A generated track kept playing in the mini-player while the D-pad entered an incorrect PIN. The keypad stayed open and displayed the error. The D-pad then entered the correct PIN while playback was active. Android TV returned to Home and cleared Now playing. The original profile retained 56.116 of 95 seconds, and the second profile had no entry. After restart the second profile still showed as current and both database results were unchanged. The debug APK build and all 19 Kotlin tests passed. Physical-device acceptance remains open.


### S2 live TV remote and guide return · PASS on emulator · December 12, 2026

The Android TV 36 emulator used a disposable Rust server, a four-channel loopback M3U/XMLTV source in two groups and generated H.264/AAC transport streams. The baseline received the correct channel for numeric entry and the previous-channel shortcut, but Back lost programme focus and Guide favourites did not reach the player. Guide and player now share the profile's favourites. The guide retains its filters and restores the programme that opened playback. The final APK starred channels 12 and 42 in the guide, tuned from 12 to 42 in Favourites mode and removed 42 with the player's Green key. The guide immediately showed only 12 starred, matching SQLite, and Back restored focus to 12 with the Live TV filter selected. With the Documentary group selected, channel up tuned 12 → 42 → 12. The 0 key returned to 42 and digits 2 then 1 tuned 21 outside the group. Tuner requests verified the selected channels and an emulator screenshot showed the generated video. The debug APK build and all 19 Kotlin tests passed. Physical remote, real tuner, receiver and staging acceptance remain open.


### S2 phone fullscreen Back and background album playback · PASS on Android 34 and 37 emulators · December 12, 2026

The phone debug APK used a disposable loopback Rust server with generated H.264/AAC video and a two-track MP3 album. On both Android 34 and Android 37, the WebView decoded video, entered native fullscreen with the window wake flag, and returned to inline playback on Back without pausing. In a separate run on each version, sending Nerdflix to the background kept audio advancing and the media foreground service active through the transition to the next album track. Pausing after returning to the same WebView released the service. The test separately checked the service state, background visibility and media time. Android 34's first fullscreen tutorial and an Android 37 System UI timeout intercepted earlier attempts. The original APK passed after the app window regained focus, so the trial Back-handler changes were removed. The phone debug build passed. The phone module has no JVM test sources. Physical-device audio, screen-off behavior, casting and the separate browser overlay remain open.


### S1 and S2 browser download renewal and cache upgrade · PASS · December 12, 2026

Chrome reproduced the service worker deleting an existing offline download on activation. The worker and reload control now clear only app-shell caches. The test seeds an older shell and a saved download, then verifies that the old shell is removed and the download survives. Rust rejected a deliberately stale download signature with HTTP 401. The browser requested a fresh link once, received HTTP 200, and saved the complete file. Switching profiles before a second renewal aborted the transfer and left no copy under the new profile. The browser cleared the app shell again, disconnected from the network, and played the preserved copy from Downloads. The initial parallel TypeScript run had one failure. A serial repeat passed all 259 tests, type checking passed, and the paired suite passed all 369 HTTP comparisons.

### S6 packaged offline browser checks · PASS on AMD64 and emulated ARM64 · December 12, 2026

The new local image IDs are recorded in the [release checklist](release.md). Layer inspection verified that the web assets are the only image-layer difference from each prior r2 candidate. The exact images passed the browser journey with three AMD64 playback and scan rounds and one under ARM64 emulation. The ARM64 video preparation exceeded the initial 30-second browser wait, then passed with a 90-second upper bound. Both exact images passed the disposable rollback with the r3 TypeScript reference. The reference reopened Rust's 52-second position, wrote 65 seconds, and restored the immutable 23-second snapshot to a separate volume. Physical offline playback and client renewal for the other signed asset types remain open.


### S1 and S2 signed photo and comic links in open readers · PASS in Chrome · December 12, 2026

The fixture creates two PNGs and a two-page CBZ in disposable libraries. Chrome reproduced the broken photo when Rust rejected its stale signature. An image error now requests renewed metadata once. The photo viewer decoded the replacement image and reused the fresh album links for the next photo. The comic reader received 401 for page 1, then turned to page 2 while the renewal response was held. It displayed page 2 with HTTP 200 without issuing a second metadata refresh or letting page 1 replace the selected page. Turning back reused the renewed comic base. The renewal handler checks the current view and profile before applying the image. The Windows browser suite, TypeScript type checking and all 369 paired HTTP comparisons passed. Native readers and physical devices still need renewal checks.


### S6 packaged photo and comic renewal · PASS on AMD64 and emulated ARM64 · December 12, 2026

Both [local reader candidates](release.md) passed the full Chrome journey, including offline downloads and signed reader renewal, and one load round with playback, scans, ranges, health, restart and session cleanup. The final web layer is the only changed image layer compared with the preceding offline candidates.


### S2 Android TV reading navigation and signed images · PASS on Android TV 36 emulator · December 12, 2026

D-pad selection of Photos from an empty Books shelf previously fell back to Home when the selected button disappeared during loading. The reading sections now stay mounted above the changing shelf. Back keeps the current section and focuses its button. With that navigation fixed, both native readers reproduced a black image when a disposable loopback Rust fixture rejected a stale signature. The final APK renewed the photo album metadata once, decoded the red first image and used the renewed list for the blue second image. The comic fixture delayed the renewal response while the D-pad turned to page 2. Both old page URLs returned 401. The reader issued one metadata renewal, displayed the blue second page on HTTP 200 and saved page 2 in the original profile. Back focused Comics, and reopening resumed page 2. Emulator screenshots independently showed the expected colors. Both implementation phases passed Android TV debug assembly and unit tests. The final output reported 19 tests with zero failures. Physical remote, display and provider acceptance remain open.


### S1 and S2 seek preview link renewal · PASS in Chrome · December 12, 2026

The web player previously put the signed seek sprite in a CSS background, where a rejected URL left the timestamp without a thumbnail. It now loads the image on demand and renews the sheet link once after 401. A synthetic pending response exercised polling while the replacement sheet was prepared. Rust then served the new JPEG with HTTP 200, Chrome decoded it, and the thumbnail appeared under the stationary pointer. Another hover reused the same sheet. Closing playback revoked its object URL. Preview fetching and polling belong to the active playback item and account, and closing or replacing the item cancels pending work. The Windows browser suite, all four web player logic tests and JavaScript syntax checks passed.


### S6 packaged seek preview · PASS on AMD64 and emulated ARM64 · December 12, 2026

The exact [seek-preview candidates](release.md) passed the full Chrome journey and a playback, scan, range, health, restart and session cleanup round on each architecture. Layer inspection showed only the web layer changed from the prior reader images. Both Docker previews stayed healthy. Physical client, provider and deployment checks remain open.


### S1 and S2 rejected podcast links and resume · PASS in Chrome and on Android TV 36 emulator · December 12, 2026

The original browser and Media3 clients stopped on a stale episode URL. The browser now renews episode metadata once, then restores position and playback speed. A real Rust 401 triggered renewal in Chrome. Generated MP3 bytes stood in for the enclosure, and the browser resumed at 12 seconds at 1.25×, saved the position after seeking and pausing, and aborted a pending renewal when the listener selected another episode. On Android TV the original client retried the same 401 four times. The rebuilt debug APK made one rejected request, fetched new metadata and resumed via Media3, using full and range responses from a disposable enclosure relay after Rust accepted the fresh signature. The 12-second fixture first wrote 20.534 seconds and then saved 35.361 seconds to profile 1 after Back. The progress API keeps the playback owner's credential for periodic and final saves. The debug APK build, all 19 Kotlin tests, the Windows browser suite and all 369 paired HTTP comparisons passed. Real podcast providers and physical-device acceptance remain open.

### S6 packaged web podcast renewal · PASS on AMD64 and emulated ARM64 · December 12, 2026

Both [local podcast candidates](release.md) passed the full Chrome journey and a load round with playback, scans, ranges, health, restart and session cleanup. The Rust backend and runtime layers match the preceding seek-preview packages. Production and both existing previews were untouched.


### S1 and S2 rejected ROM links and game saves · PASS with local EmulatorJS cores · December 12, 2026

Nerdflix now checks the signed ROM resource before invoking the optional loader and requests fresh metadata once after HTTP 401. EmulatorJS 4.1.1 and later receive a named File containing the verified bytes. Older loaders receive the renewed URL. The Chrome suite verified both branches against Rust, matched the ROM checksum and exercised save and restore through the profile API. A second test ran the actual optional EmulatorJS 4.2.3 FCEUmm core on Chrome and the Android TV 36 emulator. Both started an original test program after a rejected signature and saved a 21,952-byte state. Chrome reopened the game and Android TV Back returned to the Games list. An independent Chrome repeat ran the actual 4.0.12 loader using the renewed URL and saved and reopened the same-sized state. Emulator files stayed in temporary directories and the clients ran against a loopback fixture. The Windows browser check and TV debug build and test task passed. Other cores, physical controllers and devices remain open. [EmulatorJS compatibility changelog](https://emulatorjs.org/docs/changelog/)


### S6 packaged ROM renewal · PASS on AMD64 and emulated ARM64 · December 12, 2026

Both [local ROM candidates](release.md) passed the Chrome journey with a simulated loader, including File and URL handoffs, checksum verification, and saved state. Each exact package also passed a playback, scan, range, health, restart and cleanup round. The only image layer that changed from the podcast candidates was the web layer. Actual EmulatorJS core checks used the separate loopback fixture.

### S1 game save limits and library visibility · PASS · December 12, 2026

The TypeScript and Rust APIs accepted exactly 32 MiB of decoded state through the legacy route. The versioned route rejected 32 MiB plus one byte with HTTP 400, and the legacy route rejected a body over 48 MiB with HTTP 413. Downloading through the versioned route retained the exact SHA-256 of the last accepted state and a second profile's save remained unchanged. Narrowing a game library to its owner exposed stale save access. Rust already applied library visibility when writing. Both servers now apply that visibility when reading and writing. The two APIs returned 404 to the excluded profile, allowed the owner to save, and returned each profile's own saved bytes when the library became public again.

The Windows parity run matched 205 registered API methods and 385 HTTP responses and verified integrity and TypeScript reopening of Rust-written state. All 259 TypeScript tests and 11 Rust tests passed. The TypeScript type check, Rust formatting check and locked Clippy check passed.

### S6 packaged game save update · PASS on AMD64 and emulated ARM64 · December 12, 2026

Both [local game-save candidates](release.md) passed the Chrome ROM launch and server save journey, one concurrent playback and scan round, range and health checks, restart and session cleanup. Both completed a separate disposable Docker volume upgrade and rollback against the existing TypeScript r3 reference. The reference stored 23 seconds, Rust advanced it to 52, the reference reopened the Rust-written database at 52 and wrote 65, and a clone of the original returned 23. The maximum-size and private-library assertions ran against the native Windows parity fixtures. The two existing preview containers stayed healthy.

### S1 photo thumbnail transform and cache · PASS on Windows and Linux · December 12, 2026

Both servers delivered the original PNG byte-for-byte, produced a 480×270 JPEG from a 960×540 landscape, and kept a small image at 160×90. Replacing the landscape with a 600×900 portrait regenerated it as a 480×720 JPEG. Decoded pixels matched the expected colors. Three concurrent cold reads and a warm read returned identical JPEGs. Replacing the source with invalid PNG bytes returned those original bytes and the original MIME type. The fixture also checked the private cache header and nosniff. Other image formats and physical reader behavior remain open.

The paired suite reached 395 HTTP comparisons on native Windows and in a network-disabled Linux harness using the exact local AMD64 Rust candidate binary. TypeScript type checking and the worktree diff check passed. This slice added regression coverage without changing runtime sources or release artifacts.

### S1 podcast RSS metadata and refresh · PASS for local fixtures · December 12, 2026

Rust previously stopped an RSS description at its first inline tag and picked standard RSS artwork when it appeared before iTunes artwork. It now collects the description's text across inline XML and CDATA and gives iTunes artwork priority. Both parsers passed fixtures for those cases.

A Rust loopback provider served an initial feed, a refreshed feed, an invalid document and HTTP 503. The normal response parser and database writer preserved the subscription ID, kept the original episode and its saved position when the GUID reappeared, and appended the new episode. The paired HTTP suite verified that both API prefixes returned 502 for a feed blocked by the public URL policy and preserved the existing subscription, episode and progress. Positive parsing and storage used loopback independently of the URL policy. A successful guarded fetch from an authorized real provider remains open.

All 13 Rust and 259 TypeScript tests passed. The paired suite matched 398 HTTP responses on Windows and with the exact AMD64 Rust binary in a network-disabled Linux harness. TypeScript type checking, Rust formatting and locked Clippy passed.

### S6 packaged RSS update · PASS on AMD64 and emulated ARM64 · December 12, 2026

Both [local RSS candidates](release.md) passed Chrome podcast link renewal, resume, playback speed and saved progress. They each passed one concurrent playback and scan round, byte ranges, health checks, restart and session cleanup. A separate disposable upgrade and rollback against the recorded TypeScript r3 image passed on each architecture, with progress retained by TypeScript after reopening Rust-written data and by the original clone on restore. The two existing previews remained healthy.

### S1 high-bitrate playback under concurrent scans · PASS on Windows · December 12, 2026

The opt-in comparison used a generated 30-second 1920×1080 clip with AAC audio, measured at 24,364,721 bits per second and 91,367,704 bytes. Each trial opened three software HLS transcodes at 0, 6 and 12 seconds and decoded one frame from each of the first three segments. One scan overlapped session creation and a second ran after the first frame of the zero-offset session. Each scan found all 1,001 entries. Each closed session returned 404. Across three alternating trials per server, all 54 segment checks and 12 concurrent scans passed.

| Median across three runs | TypeScript | Rust |
| --- | ---: | ---: |
| Startup through health | 1.37 s | 0.77 s |
| Idle server working set | 84.10 MiB | 28.46 MiB |
| Standalone scan | 307.46 ms | 71.07 ms |
| Earliest first frame of three sessions | 5.68 s | 5.16 s |
| Last first frame of three sessions | 5.99 s | 5.72 s |
| Concurrent workload wall time | 7.49 s | 7.57 s |
| Sampled peak process-tree working set | 2,835.47 MiB | 2,756.61 MiB |
| Sampled process-tree CPU time | 116.17 s | 120.30 s |

The workload used Windows x64, 22 logical CPUs, Node 22.23.2 and a locked optimized Rust build. The process sampler subtracts the first sample's CPU totals for processes already running. It covers the timed search, scan and playback work and excludes fixture generation, startup and the separately launched client decoders. Working sets may count shared pages more than once and short-lived processes can fall between samples. The default short-clip benchmark and explicit TypeScript checking of the benchmark script also passed. The shared sampler also passed its 256 MiB throttled native-upload regression, including file hashes, interrupted-upload cleanup and the agent, tuner and restart checks in the same run. This slice changed verification tooling only. Prolonged load with representative production media and hardware remains a staging check.

### S2 Android TV Browser fullscreen and Back · PASS on emulator · December 12, 2026

The original Android TV Browser expanded and played the generated video, but the progress overlay had no reference to that video. It also reset the scroll position on exit. Fullscreen now tracks the active video, preserves the original page styles and scroll, and releases its resize handler when Back returns to the inline page. Finite-duration videos provide the progress overlay. The iframe path keeps the embedded player's own controls.

The final debug APK passed on a disposable Android TV 36 emulator paired with a loopback Rust fixture. DevTools opened the generated video page. The D-pad entered fullscreen, sought forward by ten seconds, switched to 1.25×, displayed the control overlay and paused the video. Back restored the original width, inline styles and 64-pixel scroll position. In link mode, Back returned to the previous page. Chrome separately exercised the exact injected JavaScript, including repeated fullscreen activation, resizing and restoring an iframe. The debug build and all 19 TV unit tests passed. Physical devices and site-specific playback remain open.

### S5 Tauri local window navigation · PASS in WebView2 · December 12, 2026

The previous preview let the setup window load an ordinary HTTP page. Setup, upload and sharing now stay on their respective bundled documents and deny new WebViews. Debug and optimized WebView2 smoke tests checked all three windows, verified that the player can navigate within its server, and retained command isolation, setup, playback, native prompts, sharing, reconnection and paired-profile persistence. A blocked navigation in the fixture could reach the HTTP server before WebView2 cancelled it. The smoke test checks that the bundled document remains loaded and the remote document never replaces it.

The locked build, format check, locked Clippy, six unit tests and the separate disposable signature fixture passed. The new installer was built in a separate target directory. The previous installer retained its recorded hash.

### S6 staged Windows installer with local window isolation · PASS for installation and removal · December 12, 2026

The separately staged 4,164,114-byte NSIS installer has SHA-256 55bf0cbd0bd56d6ef42b98d4ff8f3d1867d80274f29bb98b9484e1c53323d2e1. Its optimized WebView2 smoke passed and all 22 Electron reference tests passed. A network-disabled Windows Sandbox installed, launched and removed both the new preview and the original Electron reference. It used the verified offline WebView2 prerequisite. The previous installer retained its recorded hash. A separate installed-app test used keyboard input to follow an external HTTP link to another loopback origin. The destination received a separate browser navigation, and the original player kept sending its heartbeat. The first guest run could not expose WebView2's debugging endpoint, so external links were exercised through the UI. A fresh guest separately observed the new-tab link reach the system browser and the player heartbeat continue. That run logged both new-tab assertions before its optional navigation wrapper reported FAIL without an error message. The guest separately reported successful installation and removal of both installers.

| Single Sandbox sample | Preview | Electron |
| --- | ---: | ---: |
| Installed bytes | 17,863,790 | 281,391,717 |
| Cold launch to visible window | 694 ms | 7,140 ms |
| Idle process-tree working set | 430,403,584 bytes | 397,746,176 bytes |

### S1 ASS text extraction and PGS picture subtitles · PASS for paired fixtures · December 13, 2026

A generated Matroska file carries an ASS text track and a PGS track with an initial empty display and a timed white rectangle. Both servers returned distinct track lists, extracted the ASS cue as WebVTT within the fixture's AAC priming tolerance and denied serving the picture track as text. A text track could not trigger burn-in. A paired HLS request starting at three seconds decoded blue video before the cue and a white rectangle during it. An unknown track index kept the decoded video blue. Sessions were explicitly stopped. The paired suite matched 411 HTTP responses on native Windows and in a network-disabled Linux harness using the exact local AMD64 Rust binary. [FFmpeg PGS decoder](https://ffmpeg.org/doxygen/trunk/pgssubdec_8c_source.html)

### S2 Android TV on-demand picture subtitles · PASS for selection and removal · December 13, 2026

Native TV reads the server's picture-subtitle list and offers the tracks in the existing D-pad menu. Selecting one reloads at the current position with burn-in enabled. Turning subtitles off clears that choice. When available, TV uses the server's returned HLS start for its playback clock. On the Android TV 36 emulator, selecting the generated PGS track launched HLS and displayed the rectangle. The menu marked the track selected. Turning it off resumed direct playback at 15.386 seconds, removed the rectangle and deleted the old HLS session. The debug APK and all 19 TV unit tests passed.

Starting a Rust transcode inside an already active PGS cue skipped that cue in the emulator fixture. A separate FFmpeg probe also showed an early overlay with a sparse track that omitted the initial empty display. The following checkpoint resolves the mid-cue seek and identifies the cause of the early-overlay observation. Other bitmap codecs, physical devices and casting remain open.

### S1 and S2 seeking into an active PGS cue · PASS · December 13, 2026

Both servers now read the selected bitmap subtitle stream from the beginning when starting HLS at a nonzero position. Audio and video still seek on the first input with their original timestamps. Ordinary playback and zero-position burn-in still use one input. The paired fixture starts before and inside a cue and verifies that it disappears at the scheduled time, with audio and video timestamps checked alongside the decoded pixels. Android TV's emulator resumed at 30.252 seconds with the already active picture cue visible.

The earlier apparent early overlay came from FFmpeg rebasing the fixture's separate SUP input while muxing. The new fixture preserves the authored timestamps and checks the actual packet times before playback. The Windows run and the isolated Linux run with the exact AMD64 Rust candidate matched 419 HTTP responses. All 259 TypeScript and 13 Rust tests passed. The second input skips decoding the other streams, but can still read additional source data. The later long-file fixture measured generated local media. Real network storage remains a staging check. [FFmpeg input seek documentation](https://ffmpeg.org/ffmpeg.html)

### S6 packaged PGS seek · PASS on AMD64 and emulated ARM64 · December 13, 2026

Both [local PGS candidates](release.md) preserved an already active cue and cleared it at the authored end in a network-disabled test using each package's own FFmpeg. Chrome playback and signed-link checks, concurrent playback and scans, ranges, restart and session cleanup passed on both architectures. Both disposable Docker rollback rehearsals also passed against the recorded TypeScript r3 reference. TypeScript type checking, Rust formatting and locked Clippy passed. The existing preview containers stayed healthy.

### S2 Android TV text subtitles after an HLS resume · PASS on emulator · December 13, 2026

The original Android TV APK showed a selected WebVTT cue in direct playback and lost it when changing audio forced HLS at a nonzero position. Media3 now shifts only the selected side-loaded WebVTT track into that session's timeline. Cues that ended before the start are dropped. A cue already in progress appears immediately for its remaining duration, and later cues retain their spacing. Direct playback uses the original cue times. [Media3 1.8 subtitle extraction](https://github.com/androidx/media/blob/1.8.0/libraries/exoplayer/src/main/java/androidx/media3/exoplayer/source/DefaultMediaSourceFactory.java)

A disposable Android TV 36 emulator paired with a loopback Rust server and played a generated file with English and Spanish audio. The final APK showed the same caption in direct playback and immediately after switching to Spanish HLS at 24.778 seconds. The subtitle region was blank in the baseline HLS capture. Switching back to English returned to direct playback at 56.36 seconds, kept the displayed caption and deleted the HLS session. The debug APK and all 21 Kotlin unit tests passed, including cue clipping and seek translation. Server sources and release artifacts were unchanged.

### S1 video progress after making a library private · December 13, 2026

The original paired fixture accepted a progress update after library ownership excluded the current profile. Both servers now check profile visibility before saving a position or marking a title watched or unwatched. A rejected request leaves the stored position intact. The owner can still save and clear progress. Making the library public again exposes each profile's original independent state. The Windows and network-disabled Linux paired suites each matched 427 HTTP responses and 205 registered methods. The Linux suite used the binary and web assets from the exact AMD64 candidate. The new fixture exercises both API prefixes with generated media. All 259 TypeScript tests and 13 Rust tests passed, along with TypeScript type checking, Rust formatting and locked Clippy.

### S6 packaged private-library progress · December 13, 2026

Network-disabled containers from the recorded [AMD64 and ARM64 candidates](release.md) denied progress and watched-state writes through both API prefixes after the library became private. Both images kept the original position and the owner's new position independent after it became public again. ARM64 ran under emulation. The full Chrome journey and a playback, scan, range, health, restart and cleanup round passed on each image. The software-transcoding rounds took 1,393 ms on AMD64 and 4,891 ms on emulated ARM64. The disposable rollback on each image advanced the original 23-second position to 52 seconds in Rust. TypeScript reopened the same database at 52 seconds and advanced it to 65 seconds. Restoring the cloned original returned it to 23 seconds.

### S1 signed playback-stop webhooks · December 13, 2026

The Rust test starts playback through the original API and refreshes it through the versioned progress route. A simulated clock keeps it active past the first timeout and then lets it expire. The fixture drains one stop event, checks its media and profile payload, verifies the signature over the transmitted JSON, and checks that the two subscribed hooks record 204 and 503 while the unrelated hook stays untouched. The real sender also rejected a loopback destination before sending. The signed delivery used an in-process sender and never contacted an external receiver. All 15 Rust tests and the three TypeScript webhook reference tests passed. Windows and network-disabled Linux replay each matched 431 HTTP responses and 205 registered methods, including matching subscription lists after creation and deletion through both API prefixes.

### S6 packaged playback-stop timer · December 13, 2026

The recorded [AMD64 and emulated ARM64 images](release.md) ran in disposable containers with networking disabled. After playback expired, the background reaper recorded a blocked destination for the subscribed webhook and left the unrelated subscription untouched. Both images also preserved private-library progress and passed Chrome playback and offline downloads, a playback/scan/range/restart round, and the TypeScript rollback rehearsal. The first build's paired replay caught damaged UTF-8 audio labels. The recorded builds restore the original labels and passed the replay. The rollback script now keeps its startup timeout alive while waiting for container health. Authorized external webhook receipt still needs staging.

### S1 private-library watchlists · December 13, 2026

The baseline accepted a watchlist addition from an excluded profile after a library became private. Both servers now apply the profile's library and content visibility before adding or removing an entry. The paired fixture checks both prefixes for 404 on excluded mutations, verifies that the owner can add and remove the title on their own list, and confirms that the earlier entry returns when the library becomes public again. Windows and network-disabled Linux replay each matched 440 HTTP responses and 205 registered methods. All 259 TypeScript tests and 15 Rust tests passed, along with TypeScript type checking, Rust formatting and locked Clippy.

### S6 packaged private-library watchlists · December 13, 2026

Disposable, network-disabled containers from the recorded [AMD64 and emulated ARM64 candidates](release.md) denied excluded watchlist changes through both API prefixes and retained separate watchlists and playback positions after the library became public again. Chrome added a title from its detail page, reopened it from Watchlist, removed it and verified the empty list on both images. The playback, scan, range, health, restart and session cleanup round also passed on each architecture. Both images passed the verified database rollback to TypeScript, including restoration of the pre-rehearsal state from a copy.

### S1 private playback metadata · December 13, 2026

The previous Rust image returned an intro marker from a private fixture library to an excluded profile. Both servers now gate marker and next-episode reads on visibility. TypeScript checks profile visibility before probing embedded chapters, matching Rust. The fixture creates three consecutive episodes with the middle one in a private library. It checks GET and HEAD through both prefixes when either the current episode or the next episode is inaccessible. The owner can still read the marker, authored chapter and both episode transitions. Returning the library to public access restores the original values.

The Windows parity run also caught an empty JPEG from concurrent cold reads of one TypeScript thumbnail. FFmpeg now writes to a per-request temporary file, and the route publishes the complete thumbnail by renaming it into place. The existing portrait regeneration fixture checks that simultaneous requests receive the same bytes and the original-image fallback still works. The completed Windows and network-disabled Linux replays matched 454 HTTP responses and 205 registered methods each. All 259 TypeScript tests and 15 Rust tests passed. TypeScript type checking, Rust formatting and locked Clippy passed.

### S6 packaged playback metadata · December 13, 2026

The recorded [AMD64 and emulated ARM64 candidates](release.md) denied private marker and chapter reads on both API prefixes in network-disabled containers. The owner still received the fixture metadata. The exact AMD64 binary also passed the paired mixed-library next-episode cases. Both images passed Chrome playback and watchlist flows, download and signed-link renewal, a playback/scan/range/restart and cleanup round, and the TypeScript rollback rehearsal on disposable data.

### S2 Android TV playlists and collections focus · December 13, 2026

The baseline Android TV 36 emulator left playlist detail and the returned shelf without a focused row. The updated debug APK focuses the first item on entry, returns to the activated row after movie details or mini-player navigation, and restores the opened playlist or collection on Back. An empty playlist still reselected its row after Back. The collection fixture opened row 13 of 16 by D-pad and restored that row after its movie detail page closed. Starting the second track wrote progress and advanced to the third while minimized, with the third appearing in Now playing. The emulator used generated local clips and a disposable paired Rust server. Debug assembly and all 21 Kotlin unit tests passed. Physical remote acceptance remains open.

### S1 long-file picture-subtitle seeks · December 13, 2026

Set NERDFLIX_TEST_LONG_PGS=1 when running the paired parity script. The fixture generates a 90-minute Matroska file, compares three transcodes with and without PGS burn-in on each server, and decodes pixels from the first returned HLS segment. A seek to 85 minutes started inside the authored cue. The burned rectangle was visible after the seek and cleared when due. Control sessions stayed blue. Each session was deleted after verification.

| Environment | Server | File | First segment without burn-in | First segment with burn-in |
| --- | --- | ---: | ---: | ---: |
| Windows | TypeScript | 193 MiB | 254–285 ms | 377–473 ms |
| Windows | Rust | 193 MiB | 266–270 ms | 369–380 ms |
| Linux | TypeScript | 195 MiB | 312–318 ms | 413–517 ms |
| Linux | Rust | 195 MiB | 316–365 ms | 416–566 ms |

On Linux, FFmpeg had issued about 0.8 MiB of logical reads at first-segment delivery without burn-in and about 195 MiB with burn-in on each server. These process counters include cached reads. The test uses local storage and the exact recorded [AMD64 Rust binary](release.md). The near-full-file reads make the local timings a poor predictor for representative high-bitrate files or a constrained NAS. The paired replays each matched 456 HTTP responses and 205 registered methods.

### S1 stalled picture-subtitle playback cancellation · December 13, 2026

The previous AMD64 image removed the cancelled session from the registry while an in-flight playlist request kept ownership of its encoder. The request stayed pending past the fixture's 3.5-second limit. Rust now explicitly cancels the session and signals the child during DELETE, idle expiry and capacity eviction. The playlist waiter checks that cancellation and returns 404. The fixture pauses a disposable WebDAV provider while an 85-minute seek on the PGS file is pending, completes unrelated local playback, then checks prompt cancellation and that the HLS directory is empty. The patched AMD64 and emulated ARM64 runs returned in 117 ms and 40 ms respectively.

### S6 picture subtitles over throttled WebDAV · December 13, 2026

For a packaged image, set NERDFLIX_TEST_THROTTLED_PGS=1 and NERDFLIX_TEST_ROUNDS=1 when running server/scripts/rust-load.mjs. The disposable provider is capped at 8 MiB/s and a 32 MiB range verifies that the cap is active. The unburned seek delivered the first segment in 649 ms on AMD64 and 4,018 ms on emulated ARM64. With burn-in the first playlist request returned 404 at the 20-second deadline on both images. A second request against the same session delivered the first segment after 22.283 seconds on AMD64 and 23.754 seconds on emulated ARM64. Decoded frames showed the expected cue and its removal. This fixture explicitly retries the request. Real client recovery from the timeout and physical NAS acceptance remain open.

Both recorded [AMD64 and emulated ARM64 images](release.md) passed the WebDAV remount, local playback and scanning during a stall, HLS restart and cleanup, and TypeScript rollback on disposable data. Windows and network-disabled Linux replay each matched 456 HTTP responses and 205 registered methods. The Rust unit suite, locked Clippy and formatting passed.

### S1 and S2 retryable picture-subtitle playlists · December 13, 2026

Both servers return 503 with Retry-After when an active on-demand encoder has yet to publish its initial playlist at the normal deadline. Absent and cancelled sessions return 404. Chrome waits for a picture-subtitle session before attaching its media, retries the existing playlist, and stops that session when the viewer closes it. Android TV allows Media3 to receive the server response and retry the same playlist. The first TV fixture exposed a null status-line key in the Android header map. The corrected debug APK handled it and passed all 21 Kotlin tests. The emulator received 503 after 20 seconds, then one 200 playlist and playable segments for the same session. It issued one burn-in POST, displayed the white cue on the blue fixture at a 13.832-second seek, and deleted the session on Back.

### S6 packaged picture-subtitle recovery · December 13, 2026

Both [recorded packaged images](release.md) returned retryable 503 over the 8 MiB/s WebDAV mount. A second request received the authored PGS frames after about 22.5 seconds on AMD64 and 27.8 seconds on emulated ARM64. Chrome on the AMD64 image retried automatically against a separate cold file, played it on the original session and deleted it with the Close control. The same build passed the app-shell upgrade and the full Chrome fixture. Both images passed mount recovery, local playback and scanning, HLS restart and cleanup, and the disposable TypeScript rollback. Network-disabled Linux replay matched 456 HTTP responses with the long PGS option and native Windows replay matched 454 with the standard suite. All 260 TypeScript and 15 Rust tests passed, along with type checking, locked Clippy and Rust formatting. Physical NAS, mobile hardware and Cast acceptance remain open.

### S6 manual candidate artifacts and regression gates · December 13, 2026

The CI definition now runs the generated long-file PGS replay and exercises delayed picture-subtitle recovery through packaged Chrome and WebDAV. A manual stage_candidates input adds separate artifacts for the tested AMD64 image, a tested ARM64 image and the Windows installer. The ARM64 job requires the native and packaged server gate to pass and checks its own image before export. The tag-based production release workflow is unchanged. GitHub dispatch becomes available when the workflow is on the default branch. [GitHub workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_dispatch)

Actionlint accepted both workflows. The local staging script rejected an AMD64 image passed to the ARM64 stage before creating files. The exact PGS retry images exported to 295,778,466-byte AMD64 and 273,835,444-byte ARM64 archives. Both archives passed checksum verification and reloaded with the original image ID, architecture and filesystem layers. The recorded Windows installer with SHA-256 55bf0cbd0bd56d6ef42b98d4ff8f3d1867d80274f29bb98b9484e1c53323d2e1 also passed the staged checksum check. The reloaded AMD64 image passed five playback and scan rounds, the full Chrome fixture with delayed PGS recovery, and the WebDAV restart and cancellation checks. The reloaded ARM64 image passed the same WebDAV checks and its playback and restart round. Both passed the disposable TypeScript rollback again. Hosted execution remains pending. See the [artifact and cutover instructions](release.md).

### S5 disposable desktop update feed · December 13, 2026

The Windows signing fixture generated and removed a disposable key and served metadata and payloads on an ephemeral loopback port. The same Tauri updater plugin used by the tray reported version 9.8.7 and returned the verified bytes. It rejected altered bytes and a valid artifact relabeled as 9.8.8. An HTTP 204 response returned no available update, and malformed JSON returned a feed error. The fixture also verifies restored metadata and never launches an installer. The ordinary Windows Tauri suite passed all six tests, and the signing script passed the seventh test separately. Locked Clippy and formatting passed. The published update channel and signing and physical sleep acceptance remain open.

### S2 Android TV native visualizers · December 13, 2026

An Android TV 36 emulator used the debug APK, a loopback Rust server and generated MP3 tracks. Denying the Android audio permission left playback advancing and kept the Visualizer effect absent. Granting it on the disposable emulator attached a Visualizer to the player audio session. The D-pad opened the playback menu and cycled its Visualiser control.

The first APK rendered static Night stars. Screenshots captured 400 ms apart had identical pixels in the animation region. Night now uses the same monotonic elapsed time as the other styles, preserving the precision needed for animation. The first rebuild redrew Night and then reproduced a Hearts crash also present in the first APK. Android logged a hue above the supported 360-degree limit. Hearts now wraps its randomized hue at 360 degrees while retaining the original saturation, brightness and opacity.

The final debug APK with SHA-256 31ba5995bd87e363947c39a9f8fb9c9b6ffe32d35704316288ca7094c6341b0f advanced through all 17 options and wrapped to Auto. Every option produced distinct, changing frames. Night changed 1,341 pixels in the same sampled region, Hearts kept drawing, and Android recorded no new app crash. Rust continued accepting playback progress. The TV debug build and all 21 Kotlin tests passed. Physical TV rendering, audio output and wake behavior remain open.

### S1 signed byte-range GET and HEAD · December 13, 2026

Both direct-playback handlers now return the trailing bytes for a suffix range. A suffix larger than the file returns the whole file with 206, and a zero suffix, reversed interval or start beyond the file returns 416. An empty range is ignored. The new load check reproduced the defect against the prior Windows binary, which returned 4,097 leading bytes for a request for the final 4,096.

The paired Windows replay tested nine ranges and an altered signature with GET and HEAD on both API prefixes. It checked exact file slices, empty HEAD responses, status, length and range headers. The full replay matched 492 responses and 205 registered methods. The rebuilt Windows Rust server passed the suffix and concurrent playback/scan checks. All 260 TypeScript and 15 Rust tests passed, along with TypeScript type checking, Rust formatting and locked Clippy.

### S6 packaged signed byte ranges · December 13, 2026

The rebuilt [AMD64 and emulated ARM64 images](release.md) passed suffix GET and HEAD, including exact content length and trailing bytes. AMD64 passed five playback and scan rounds, the Chrome playback and offline suite, and Chrome recovery from the delayed picture-subtitle playlist. ARM64 passed one playback and scan round. Both passed the throttled WebDAV burn-in, mount recovery, session cleanup and rollback to the preserved TypeScript reference on disposable volumes. Rust Anything 5.3.1 passed 50 cases per API prefix on native Windows and both images. The network-disabled Linux paired fixture replayed 494 responses, including its long picture-subtitle cases, and matched all 205 registered methods.

The staging script exported 295,780,774-byte AMD64 and 273,838,569-byte ARM64 archives under the local temporary directory nerdflix-stage-byte-ranges-59a4. Both archives and their image records passed SHA-256 verification and gzip integrity checks. Docker loaded both archives with the original image IDs, architectures and filesystem layers. Both existing previews remained healthy.

### S5 packaged WebView2 codec playback · December 13, 2026

The expanded CI smoke uses the normal paired Nerdflix web player and generated media scanned by a disposable Rust server. WebView2 directly decoded H.264/AAC from MP4 and VP9/Opus from WebM. For a Matroska fixture with MPEG-2 and AC-3, the server selected HLS, WebView2 decoded the resulting audio and video, and Close deleted the session. Each case verified playback advancement, decoded video frames and decoded audio bytes. The same smoke passed setup, isolation, sharing, reconnect and paired-profile persistence.

The default executable in the worktree's release target predated the navigation restriction and failed that check. The full suite passed using the executable extracted from the recorded NSIS installer with SHA-256 55bf0cbd0bd56d6ef42b98d4ff8f3d1867d80274f29bb98b9484e1c53323d2e1. No installer ran on the host. The six ordinary Tauri tests passed. Device-dependent codecs, hardware decoding and physical sleep and resume remain open.

### S4 and S5 desktop status text · December 13, 2026

Corrected corrupted ellipses and separators in the Tauri disc tray item, sharing and upload windows, and the native optical helper progress messages. The Windows standalone exchange passed simulated disc imports and the original agent, tuner and transfer checks. The 12 native tests, six ordinary Tauri tests and separate disposable update signature test passed. Rust formatting and JavaScript syntax checks passed.

The executable extracted from the rebuilt 4,161,859-byte x64 NSIS candidate passed the complete WebView2 smoke, including direct codec playback, HLS fallback, reconnect and paired-profile persistence. Locked Clippy passed for both desktop crates. The staged installer checksum matched the build output at SHA-256 075c4e2c9d80a6d58b46b30d874e9d84a99b376c5904bc06fb09d274ed1157a3. The previously verified installer is retained.

The exact staged installer installed, reached its loopback playback page, and uninstalled in network-disabled Windows Sandbox. The guest's power query reported no Nerdflix system request before playback. WebView2 remote debugging was unavailable in the guest. The keyboard fallback reached the playback page but did not establish audible playback together with a system request, so the power check failed independently of the installer and uninstaller. Acquisition and release during real playback, muted playback, sharing, and sleep and resume remain open. The native Windows power request unit test passed.

### S1 metadata refresh recovery · December 13, 2026

A synthetic provider matched one film, then returned an error for the next. The previous TypeScript implementation replaced the earlier film's pinned overview and poster before propagating the failure. Both servers now apply provider metadata and the current manual edits in one SQLite update per match. A failed later lookup leaves the completed match and edited display fields intact. Retry visits the pending film and keeps the first match.

The TypeScript and Rust regression fixtures verify the saved provider title, pinned display title, overview and poster, the pending row, and the result after retry. All 261 TypeScript and 16 Rust tests passed, along with TypeScript type checking, locked Clippy and formatting. The fixture supplied synthetic provider responses in process. Real provider-backed metadata acceptance remains open.

The Windows paired replay matched 492 responses and 205 registered methods. The network-disabled Linux replay used the exact new AMD64 server binary and matched 494 responses with the long PGS option. Both [rebuilt candidate images](release.md) passed 50 independent cases per API prefix, concurrent playback and scanning, WebDAV stall and remount, HLS restart and cleanup, and rollback against the preserved TypeScript reference on disposable volumes.

The 295,786,392-byte AMD64 and 273,830,568-byte ARM64 archives passed SHA-256 and gzip verification in the local staging directory nerdflix-stage-metadata-refresh-59a4. Docker reloaded each archive with its original image ID, platform and filesystem layers.

### S2 web Cast handoff and cleanup · December 13, 2026

The previous web player resumed at the Cast playlist's clamped offset when a viewer dismissed the picker near the end of a title. Chrome reproduced the position regression with a simulated Remote Playback picker and a real local Rust HLS session. The corrected sender keeps the original local position and pause state until handoff succeeds. It reuses the prepared offer after a user-activation refusal, sends subsequent seeks through the Cast playback path, and resumes locally from the receiver timeline on disconnect. Close invalidates pending playback responses so a late offer is released and cannot reopen the closed player.

The browser fixture exercised all four transitions without a receiver or account. It also passed the full Chrome playback and offline suite. All 261 TypeScript tests passed, including the web player tests. Android TV's native Cast implementation stays separate and actual receiver acceptance remains open.

The [AMD64 and emulated ARM64 packages](release.md) preserve all six metadata-refresh base layers and add only the updated web files. Both ran the simulated Cast workflow and the full browser, playback and WebDAV/FUSE checks. The first concurrent ARM64 run passed the Cast cases and timed out during offline download preparation. The isolated rerun completed the full browser flow without changing the timeout or fixture.

Both packages passed rollback to the preserved TypeScript reference. The local nerdflix-stage-web-cast-59a4 directory contains the 295,801,460-byte AMD64 and 273,846,747-byte ARM64 archives. Both passed SHA-256 and gzip verification and reloaded with their original image IDs, platforms and filesystem layers. Both existing previews remained healthy.

### S1 and S2 native TV Cast handoff · December 13, 2026

The native sender now ties a connection to the requested route and checks the Cast device ID when the SDK provides it. It removes its connection listener after a result, timeout or cancellation. It waits for receiver acceptance before pausing the local player. The Cast playlist session uses the active profile's credential for cleanup, and the sender uses the server's actual HLS start offset to translate the receiver clock. A rejected handoff releases the prepared session. Ending the receiver session, stopping from the menu or closing playback releases the Cast playlist. The sender keeps the last known receiver position if its media session goes away.

The Windows paired replay matched 504 responses and 205 registered methods. Both servers offered the clamped near-end position through both API prefixes and supplied receiver-compatible H.264/AAC, CORS-enabled playlist and segment responses, and signed WebVTT without the sender's bearer token. Both released the playlist on DELETE. The Android TV debug APK built and passed all 23 Kotlin tests, including direct and HLS clock mapping. The disposable Android TV 36 emulator opened audio options with D-pad, continued playing with no Cast receiver, went to the native mini-player on Back and saved two more accepted progress updates while minimized. APK SHA-256 was 01703b8ada263425e67b9138252ff487ed569fb56c01920c2222ac485c96c386. Real route selection, load acknowledgements and receiver disconnect still need device acceptance.

The network-disabled Linux replay used the recorded AMD64 web Cast package as the Rust binary source and matched 506 HTTP responses, including the long PGS checks and the new Cast receiver cases. TypeScript type checking passed. The Android and server fixtures used disposable credentials and local media.

### S6 atomic SQLite snapshots and independent offsite destinations · December 13, 2026

The TypeScript server now stages each daily SQLite snapshot and offsite folder copy on the destination filesystem before publishing it. A failed same-day VACUUM leaves the previously published snapshot byte-for-byte intact. Both servers attempt the folder and HTTP PUT independently, record each failed destination, and keep any successful copy. Backup retention only rotates snapshot files.

The TypeScript regressions passed, including negative controls against the previous implementations. The Windows Rust fixture intentionally failed each offsite destination in turn and verified delivery to the other one. A restart retried the same snapshot bytes and delivered them to both destinations when the failures cleared. Restoring a captured HTTP upload passed SQLite integrity and foreign-key checks. All 263 TypeScript tests and 16 Rust tests passed, along with type checking, Rust formatting and Clippy. The HTTP sink and all databases were disposable local fixtures. Authorized offsite provider restore remains open.

On baseline d9f3796 with the pending worktree changes, `node server/scripts/rust-backup.mjs` also passed in a network-disabled Linux fixture using the exact AMD64 candidate binary. `rust-parity.ts` matched 504 Windows and 506 Linux HTTP responses and all 205 registered methods, including TypeScript reopening the Rust database and a restored backup. Both candidates passed `rust-replay.mjs` with 50 independent cases on each API prefix, `rust-load.mjs` with one playback and concurrent scan round plus WebDAV/FUSE stall and remount, and `rust-rollback.mjs` with the preserved TypeScript reference on disposable volumes. ARM64 ran under emulation.

The local staging directory nerdflix-stage-backup-destinations-59a4 contains the 295,795,104-byte AMD64 archive and the 273,841,033-byte ARM64 archive. Both archives and image records passed SHA-256 checks. Both passed gzip verification and Docker reload with the original IDs, platforms and filesystem layers. The [release checklist](release.md) records exact archive checksums and image IDs. Both existing previews remained healthy.

### S1 private-library ebook bookmarks · December 13, 2026

On d9f3796 with the pending worktree changes, the paired EPUB fixture reproduced a Home Continue card for an excluded profile after the ebook library became private. The book list and details already respected ownership. Both servers now apply the same library filter to Continue and to single-book bookmark dismissal. TypeScript progress writes now use its existing book visibility check, matching Rust.

All 263 TypeScript tests and 16 Rust tests passed after the implementation, along with TypeScript type checking, Rust formatting and locked Clippy. The new HTTP cases are in server/scripts/rust-parity.ts. They use generated EPUB content, disposable databases and two isolated profile bookmarks.

The Windows paired HTTP replay passed 537 cases across 205 registered methods. Both API prefixes hid the private book from the excluded profile's list and Home and returned 404 for its details, progress updates and bookmark dismissal. The owner could dismiss the bookmark while the library was private and save a new one. Reopening the library returned the excluded profile's original bookmark and the owner's updated bookmark.

The network-disabled Linux fixture replayed 539 cases using the exact new AMD64 binary, including the extended PGS fixture. Both packages passed Rust Anything 5.3.1 replay with 50 cases on each prefix. Both completed concurrent playback and scans, WebDAV/FUSE stall recovery, restart, session cleanup and rollback against the preserved TypeScript reference. The local temporary directory nerdflix-stage-private-book-59a4 contains the 295,798,705-byte AMD64 and 273,840,745-byte ARM64 archives. Both passed SHA-256 and gzip verification and reloaded with their original image IDs, architectures and filesystem layers. ARM64 ran under emulation. See the [release checklist](release.md) for the archive checksums. Both existing previews remained healthy.

### S2 Android phone browser navigation · December 13, 2026

The original debug APK sent an explicit localhost address to the search provider. The disposable emulator had external networking disabled and recorded the attempted destination without contacting the provider. Initial browser playback decoded the generated video and left fullscreen on Back, but a subsequent Back did not return through browser history. The emulator recorded that the keyboard reclaimed focus after fullscreen.

The phone now opens explicit HTTP and HTTPS addresses directly, dismisses the address keyboard after submission, and uses the AndroidX Back dispatcher already used by the TV app. When the phone has a navigation target, Back dismisses fullscreen, traverses the browser history, closes the browser at its first page, or traverses the main WebView history. At its root the activity delegates to Android. The Android phone debug build and lint passed. The phone module has no JVM test sources. The debug APK SHA-256 is ea413059a93404fbb6acfa14efebfddfa7b19152c756a24257f397f16d562e62.

The exact APK passed on disposable Android 34 and 37 emulators against a local Rust server and a separately served loopback site. The browser opened localhost directly, rendered two generated pages, decoded generated video, left fullscreen, went back one browser page, and closed onto the same signed-in title. Back also returned through the main WebView history. The separate test origin had neither the app bridge nor the app origin's stored token. The first Android 34 attempt was interrupted by a System UI dialog. The final run passed after the app regained focus. Site-specific playback and physical-device Back gestures remain open.

### S2 and S6 Android update manifest and phone build gate · December 13, 2026

The previous phone APK offered the newer version for compact JSON and missed the same version when a loopback intermediary preserved formatting. The phone now parses an integer version code, compares it with the installed code across supported Android versions, closes the manifest connection, and ignores prompts from a superseded server view.

The phone CI job now includes debug lint. The local JDK 17 build and lint passed, and the phone module reported no JVM test sources. Actionlint passed for the CI and release workflows. The paired API fixture now uses the publisher's Android version code and name fields and the Electron version and SHA-256 fields. The paired replay passed 537 Windows and 539 network-disabled Linux comparisons and matched 205 registered methods. It checked Android and desktop manifest bodies and exact artifact bytes on both prefixes, including the authenticated TV routes. TypeScript type checking passed.

The network-disabled Android 37 emulator fetched each test manifest and offered both compact and formatted newer releases. Equal, older, quoted, fractional and unavailable versions produced no prompt. The Android version 5 debug APK had SHA-256 dac7b965e2f50f93a514cbe9b3e91c870943300d6b732f67b0ae3cbc2d133e44. A disposable copy of the project built version 6 with SHA-256 40e6c8a8edbbd4adc064884935d97a1762189d3be16b63560d1d872206cae27a. The versioned Rust APK endpoint returned the exact version 6 bytes and Android accepted them as an in-place update via ADB. The installed version and saved server address were verified afterward. Physical-device installation and signed distribution-channel acceptance remain open.

### S6 shutdown with active sharing agents · December 13, 2026

The prior AMD64 candidate exceeded Docker's 12-second stop deadline while it held an idle agent poll, a dispatched folder request and an incomplete agent reply. Docker reported exit 137. The disposable fixture in server/scripts/rust-load.mjs now sets up those requests during normal playback and then stops and restarts the server.

The Rust signal handler now closes the in-memory sharing queues and wakes pending polls and replies. A shutdown notification interrupts incomplete relay bodies so a partial upload cannot be acknowledged as complete. The sharing databases and agent credentials continue to use the existing persistence path.

AMD64 exited 0 in 2.0 seconds and emulated ARM64 in 3.7 seconds with active requests. The idle poll returned 204, the pending and partial folder requests returned 502, and the interrupted upload returned 502. After restart, the original agent credential reconnected and successfully answered a new folder request. Active HLS cleanup and restart playback passed. On Windows the standalone desktop exchange passed agent failover, upload and disconnect checks, and the simulated optical import. The Windows backup fixture verified restart retry and SQLite restore.

All 263 TypeScript and 16 Rust tests passed. Locked Clippy, Rust formatting and test script syntax passed. The 295,803,416-byte AMD64 and 273,841,222-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with the original IDs, architectures and filesystem layers. Paired replay matched 537 Windows and 539 network-disabled Linux HTTP responses and all 205 registered methods. Both packages passed 50 independent cases per prefix, WebDAV/FUSE stall recovery and rollback against the preserved TypeScript reference. AMD64 also passed 30 concurrent playback and scan rounds. Both existing previews remained healthy. Exact archive checksums are in the [release checklist](release.md).

### S6 planned shutdown with active DVR recordings · December 13, 2026

The previous AMD64 candidate exited 0 with FFmpeg recording generated video, but the database still said the recording was active. The new scheduler stops accepting due jobs on shutdown and waits for its active workers. FFmpeg gets three seconds to finalize a capture. The server saves and indexes a successfully finalized file. If FFmpeg cannot finalize or produced no bytes, the recording is marked failed and its staging file is removed. The existing restart repair still marks interrupted recordings failed after a crash.

The AMD64 package finalized and indexed a decodable capture and verified SQLite integrity and foreign keys. The first shutdown took 5.4 seconds. The completed capture and a future scheduled booking survived restart. The stalled provider then produced an empty capture, which was marked failed with no staged file or published output after a 4.5-second shutdown. Both stops exited 0. The fixture in server/scripts/rust-recording-stop.mjs now runs in both candidate CI jobs.

The final fixture passed on both packages. AMD64 finished the healthy and stalled stops in 1.2 and 3.8 seconds. Emulated ARM64 finished in 1.4 and 5.2 seconds. The first ARM64 run exited during readiness because an aborted fetch did not keep the test process alive. The fixture now uses an active deadline and the same ARM64 image passed on retry.

All 263 TypeScript and 16 Rust tests passed. Rust formatting, locked Clippy, JavaScript syntax and Actionlint passed. The paired replay matched 537 HTTP responses on Windows and 539 in the network-disabled AMD64 fixture, including all 205 registered methods. The 295,793,829-byte AMD64 and 273,852,906-byte ARM64 archives passed SHA-256 and gzip checks and reloaded with their original IDs, platforms and filesystem layers. Both candidates passed 50 independent cases per API prefix, WebDAV/FUSE stall recovery and rollback against the preserved TypeScript reference. Both existing previews remained healthy. See the [release checklist](release.md) for exact checksums.

### S1 and S6 DVR crash recovery with owned staging · December 13, 2026

The prior AMD64 candidate passed planned shutdown and the stalled-capture check. A forced stop during a real synthetic capture left a partial file behind. Restart marked the interrupted recording failed and left that partial on disk. The fixture reproduced the gap on disposable media and SQLite files.

Rust now records a staging name against the configured recording directory before it creates the file. Startup repair removes a regular staging file only when the current database registered its generated name for that directory. Recovery removes the registry entry after cleanup. Finalized captures, scheduled bookings and untracked files remain outside that cleanup. The portable schema adds a table and keeps the existing recording rows and their fields.

Both AMD64 and emulated ARM64 packages passed the extended recording fixture. Each held a real partial capture through a forced stop, removed that registered file and registry entry on restart, and kept a same-pattern untracked file byte-for-byte. The completed capture and future booking remained available. Planned shutdown, stalled capture cleanup, SQLite integrity and foreign-key checks also passed on both packages.

The 263 TypeScript and 16 Rust tests, Rust formatting, locked Clippy and JavaScript syntax checks passed. The Windows paired replay matched 537 responses and 205 registered methods, including TypeScript reopening the Rust database. The network-disabled Linux paired run matched 539 responses and 205 registered methods. Both candidates passed 50 independent cases per API prefix, agent and HLS restart, WebDAV recovery and rollback against the TypeScript reference. The Windows backup fixture passed. Both previews remained healthy. The 295,814,732-byte AMD64 and 273,866,537-byte ARM64 archives passed SHA-256 and gzip checks and reloaded with their original IDs, platforms and filesystem layers.

### S5 desktop upload after dismissing the native picker · December 13, 2026

The prior packaged executable opened the native file picker. Cancel dismissed it and hid the loaded library selection, so the next attempt required entering the admin credential again. The desktop now restores the pending destination when the picker returns no files and gives that result a status message. The user can select a file in a second attempt with the same authorized destination.

The executable extracted from the new x64 NSIS installer passed the full packaged WebView2 smoke. The upload check dismissed the fixture process's native picker and verified that the selected library stayed visible and the destination stayed empty. A second picker invocation uploaded the generated MP4 without another credential entry. SHA-256 matched and the Rust server's normal library scan indexed the movie. The previously packaged executable failed the same cancellation check after the native dialog closed.

All 22 Electron tests, six Tauri tests and the separate signed-update fixture passed. Rust formatting, locked Clippy, Node and PowerShell syntax validation, and the Git whitespace check passed.

The exact 4,158,840-byte Tauri installer installed, opened its setup window and uninstalled in network-disabled Windows Sandbox. Its SHA-256 is 9957067d41e37cc048f35aa33e81c3601f75ca321be612165bfbe74d1d82c5c0. The first run passed Tauri and hit an access-denied error during the Electron comparison. The same installers both passed on retry after the fixture copied them to guest-local storage. The fixture now records install, launch and removal stages.

The retry measured 17,924,206 installed bytes and 1,012 ms to a visible window for Tauri, and 281,391,717 bytes and 7,221 ms for Electron. Tauri idle process-tree working-set samples varied from 46,444,544 to 413,089,792 bytes across runs. A repeatable idle memory comparison remains open.

### S1 static web asset revalidation · December 13, 2026

The prior Rust server served a full asset for a matching TypeScript ETag or wildcard. It also returned 304 for a stale tag paired with a current Last-Modified date. Static GET and HEAD now use the reference weak tag based on byte length and Node's rounded modification time. The tag takes precedence over a date and a forced reload returns a fresh representation. The static fallback still serves the files and preserves the existing API and relay routes.

The paired replay copies the web assets to a disposable directory. It compares exact tags and bodyless 304s on the entry point, JavaScript, stylesheet, service worker and shared layout, including a matching tag with a valid or unsatisfiable byte range. It checks a percent-encoded filename, a missing asset and a same-size edit within the same second. A date near a rounding boundary advances to the correct second. The Windows run matched 611 responses and all 205 registered API methods, and TypeScript reopened the Rust database and restored backup.

All 263 TypeScript and 16 Rust tests passed. TypeScript type checking, Rust formatting, locked Clippy and the Git whitespace check passed. The network-disabled Linux fixture also matched 611 responses and 205 registered methods using the exact packaged AMD64 server and web assets.

Both exact Linux images passed direct GET and HEAD revalidation checks on the packaged app.js with networking disabled. They also passed 50 independent cases per API prefix, two playback and scan rounds each, planned and forced DVR stop recovery, sharing and HLS restart, WebDAV/FUSE stall recovery, simulated provider restart, and rollback to the preserved TypeScript reference. The AMD64 candidate passed packaged Chrome playback, signed-link renewal and offline worker upgrade. ARM64 ran under emulation. Both existing previews remained healthy.

The 295,908,139-byte AMD64 and 273,981,247-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original manifest IDs, platforms and filesystem layers. See the [release checklist](release.md) for exact checksums.

### S1 static request preconditions · December 13, 2026

The prior AMD64 package returned 304 for a stale If-Match combined with a current If-None-Match, and honored a byte range with a stale If-Range. The reference returned 412 and 200, respectively. Rust now evaluates If-Match and If-Unmodified-Since before cache freshness and drops Range when If-Range is stale or invalid. Current exact tags and dates preserve the requested range. Static 412 and 416 responses adopt the reference JSON body and HEAD content length.

The paired GET and HEAD fixture covers tag lists, wildcards, dates, precedence, bytes for current ranges, full bytes for stale ranges, and zero-byte HEAD responses. The Windows run matched 639 responses and 205 registered API methods. It verified playback, relay and recording, then reopened the Rust database and restored backup in TypeScript. Rust formatting, all 16 Rust tests, locked Clippy, and TypeScript type checking passed.

The 263 TypeScript tests passed. The isolated AMD64 Linux paired fixture also matched 639 responses and 205 registered API methods. Both exact packages returned 412 for a stale If-Match, 200 with full bytes for a stale If-Range and 206 for the current tag. The AMD64 package passed Chrome playback, signed-link renewal and offline worker upgrade. Both packages passed 50 independent checks per API prefix, one playback and scan round, WebDAV/FUSE stall recovery, DVR planned shutdown and crash recovery, sharing and HLS restart, simulated provider restart, and rollback to the TypeScript reference. ARM64 ran under emulation. Both existing previews remained healthy.

The 295,895,058-byte AMD64 and 273,968,071-byte ARM64 archives passed SHA-256 and gzip verification. Docker reloaded them with their original manifest IDs, platforms and filesystem layers. Exact checksums are in the [release checklist](release.md).

### S5 repeatable Windows desktop measurements · December 13, 2026

The earlier Sandbox comparison measured memory two seconds after a window appeared. Its Tauri result varied from 46,444,544 to 413,089,792 bytes. The updated fixture times the first window and the rendered Nerdflix sign-in page separately on guest loopback. It uses fresh profiles, requires a live renderer on each sample and includes broker-started WebView2 processes using the trial profile. The trial records five idle samples per launch and three launches per app by default.

The helper passed a Chrome test that rendered the actual sign-in card and sent its ready signal. The helper's loopback response and median checks passed. All 22 Electron tests and six ordinary Tauri tests passed. PowerShell parsing and the Git whitespace check passed. The first Sandbox stalled during its first Tauri trial and was closed as a disposable guest. It produced no benchmark result. A new guest uses a bounded loopback shutdown and keeps the fixture's HTTP request trace for a failed launch.

That guest completed the three Electron launches, then hit an access-denied error while polling for removal. Tauri timed out before reaching the sign-in signal. The exact extracted Tauri binary passed the same sign-in and signal check against a disposable loopback site on the host. The next guest preserves each app's launch samples before removal, retries transient permission failures and records browser-startup diagnostics. The separate disposable Tauri signature test also passed.

The final network-disabled guest installed and removed both exact installers without errors. The Tauri app and Electron each rendered the same sign-in shell on all three launches. Every one of the 15 samples per app included a renderer. Tauri consistently recorded eight processes and two renderers. Electron recorded four processes and one renderer.

| Sandbox measurement | Tauri preview | Electron reference |
| --- | ---: | ---: |
| Installed bytes | 17,924,206 | 281,391,717 |
| First visible window, median | 150 ms | 364 ms |
| First launch to rendered sign-in | 7,700 ms | 10,638 ms |
| Launch to rendered sign-in, median | 2,244 ms | 2,517 ms |
| Idle working set, median | 419,241,984 bytes | 332,619,776 bytes |
| Range of per-launch working-set medians | 410,808,320–437,583,872 bytes | 331,771,904–353,546,240 bytes |

The installed-byte count for Tauri excludes the separately installed WebView2 runtime. Each launch started a fresh app process and browser profile in the same Windows guest, which could reuse OS file caches. The working set sums process memory and can count shared pages multiple times. The raw guest JSON is staged beside the exact Tauri installer in the temporary nerdflix-tauri-native-upload-59a4 directory as sandbox-benchmark.json. Physical sleep, resume, power requests during playback and hardware-dependent behavior remain open.

### S5 installed playback and sharing power requests · December 13, 2026

The earlier guest run did not demonstrate audible playback before checking the Windows request. The new fixture reports the WebView2 media element's decoded, playing, muted and paused states independently from the Windows SYSTEM request. It also checks the full multiline power report, including the reason beneath its process entry. The renderer fixture passed a separate Chrome run with generated PCM. The power parser, Node and PowerShell syntax checks, all 22 Electron tests, six Tauri tests and the Git whitespace check passed.

A network-disabled guest used the exact staged Tauri installer. Windows reported its playback request during unmuted audio, cleared it on mute and pause, reacquired it after unmute and resume, and cleared it at process exit. The same run verified both uninstalls. The first wrapper reported a failed power process result despite a complete transition log and empty stderr. The updated fixture records the playback and sharing verdicts separately and preserves the child process exit code.

A fresh network-disabled guest passed the complete check using the same installer SHA-256 9957067d41e37cc048f35aa33e81c3601f75ca321be612165bfbe74d1d82c5c0. It repeated every playback transition. After a fresh profile launch, the resumed worker authenticated to the simulated sharing endpoint and acquired its separate Windows request. Invoking Stop sharing through the installed preview cleared both the request and the disposable protected settings. The probe exited 0, both guest verdicts passed, and Windows Sandbox verified both uninstalls. The raw sandbox-power.log and sandbox-power-process.json are staged next to the installer. Both existing previews remained healthy. Physical sleep, resume and real tuner checks remain open.

### S1 static response headers and missing routes · December 13, 2026

The prior AMD64 package returned text/javascript for JavaScript and omitted the reference's UTF-8 parameters on text assets. It also added no-cache to static errors, gave missing assets an empty body, and redirected bare directory URLs. The static fallback now matches the reference's content types, applies no-cache to served assets and 304 responses, and returns the reference JSON for missing routes. The existing Rust agent relay cache directive still applies to relay GET and HEAD.

The paired fixture checks exact media types, content lengths, cache directives, validators and bytes on GET and HEAD for all 26 shipped web files. It also checks missing assets, a query in the error path, an unsupported method, indexed and unindexed directories, conditional 304s, and the cache headers on 412 and 416. Windows matched 702 HTTP responses and all 205 registered API methods. Its exact packaged Tauri smoke passed with the updated Rust server, including direct and HLS playback, cancel-and-retry native upload and profile persistence. All 263 TypeScript and 16 Rust tests, type checking, Rust formatting and locked Clippy passed.

The isolated Linux fixture also matched 702 responses and 205 registered methods using the exact AMD64 binary and web assets. Both Linux packages passed in-container static checks with networking disabled. Each also passed 50 independent cases per API prefix, rollback to the TypeScript reference, DVR shutdown and crash recovery, a playback and scan round, sharing and HLS restart, WebDAV/FUSE stalled-read recovery and simulated provider restart. ARM64 ran under emulation. Both existing previews stayed healthy. The AMD64 Chrome run passed playback, signed-link renewal and offline worker upgrade. The 295,895,093-byte AMD64 and 273,981,193-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original image IDs, platforms and filesystem layers. See the [release checklist](release.md) for checksums.

### S1 HEAD preserves handoff and agent state · December 13, 2026

The previous paired images consumed a playback handoff on the first HEAD. A second HEAD advertised the empty response. An authorized agent HEAD also waited for work and timed out in a separate prior-build probe. Rust and TypeScript now preserve handoffs on HEAD and deliver them once on GET. An authenticated agent HEAD returns an immediate 204 without refreshing the agent's presence or entering its work poll.

The paired fixture verified both API prefixes. It checked repeated HEAD on a pending handoff, matching response length with an empty body, and delivery to the paired device exactly once. Agent HEAD kept a new agent offline, preserved lastSeen, left an existing GET poll waiting, and allowed that GET to receive and answer a real folder request. Missing credentials still returned 401. The Windows replay matched 720 responses and 205 registered methods. All 263 TypeScript and 16 Rust tests, type checking, Rust formatting and locked Clippy passed.

The isolated Linux pairing of the updated TypeScript server with the exact AMD64 Rust binary also matched 720 responses and 205 registered methods. Both exact Rust packages passed direct HEAD handoff and agent presence checks on both prefixes with networking disabled. Both passed 50 independent checks per API prefix, rollback to the preserved TypeScript image, playback, DVR shutdown and crash recovery, agent and HLS restart, WebDAV/FUSE stall recovery and simulated provider restart. ARM64 ran under emulation. Both existing previews stayed healthy. The AMD64 Chrome run passed playback, signed-link renewal and offline worker upgrade. The 295,918,987-byte AMD64 and 273,986,579-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original image IDs, platforms and filesystem layers.

### S1 HLS HEAD metadata and session lifetime · December 13, 2026

The prior AMD64 package refreshed a playlist session on HEAD. At the three-session ceiling, a HEAD probe kept the older session in the pool and displaced the next session. Rust and TypeScript now keep HEAD from refreshing the session. GET still refreshes it. Both servers return the playlist or segment length with an empty HEAD body. TypeScript registers the HEAD handler explicitly so Fastify preserves the file length.

The paired fixture requests a new playlist with HEAD before reading it with GET. It verifies length, media type, cache and CORS headers, segment metadata and a bodyless 404 after deletion. With a live stream joining the pool, it verifies that GET preserves the active session and the older HEAD-probed session is evicted. The TypeScript timeout test verifies a pending HEAD returns 503 with Retry-After and that neither lookup requests a session refresh.

Windows and the network-disabled Linux fixture each matched 724 HTTP responses and 205 registered API methods. The Linux fixture used the exact packaged AMD64 binary and web assets. The reference reopened the Rust database and restored its backup in both fixtures. All 263 TypeScript and 16 Rust tests, type checking, Rust formatting and locked Clippy passed.

Both Linux packages passed 50 independent replay cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS eviction, agent and playback restart, WebDAV/FUSE recovery and simulated provider restart. ARM64 ran under emulation. On AMD64, concurrent GET and HEAD playlist requests remained pending with a stalled WebDAV provider while local playback progressed. Deleting the session released both requests with 404 in 31 ms, and HEAD returned an empty body. A separate burn-in request returned the expected initial 503 and produced its first segment after 21.155 seconds. The 295,930,896-byte AMD64 and 273,991,130-byte ARM64 archives passed SHA-256 and gzip verification and Docker reloaded them with their original IDs, platforms and filesystem layers. Both existing previews remained healthy.

Chrome against the exact AMD64 package passed playback, resume, signed-link renewal, offline worker upgrade and simulated Cast controls. `linux-paired.log` and `chrome.log` are staged with the candidate archives. The remaining per-route parity work is tracked in the [coverage map](coverage.md). Hosted CI, physical-device checks and authorized staging remain open.

### S1 podcast audio HEAD and upstream cleanup · December 13, 2026

The TypeScript test reproduced a HEAD request that returned valid 206 headers but left an indefinitely pending upstream audio stream open. Fastify drains the Node stream used by GET. The HEAD route now passes through the upstream Web stream so Fastify cancels it immediately. The fixture checks the forwarded range, exact 206 headers, empty HEAD body and unchanged GET bytes. Failed upstream responses are cancelled, and both implementations return the existing 502 response for a bodyless enclosure. Rust's loopback response fixture checks forwarded 206 metadata, byte preservation, opaque content fallback and bodyless or failed upstream responses. Both servers continue to use the public URL guard on the real route.

All 264 TypeScript tests and 17 Rust tests passed, along with TypeScript type checking, Rust formatting and locked Clippy. Windows and the network-disabled Linux fixture each matched 742 HTTP responses and 205 registered API methods. The Linux fixture used the exact packaged AMD64 binary and web assets. The reference successfully reopened the Rust database and restored its backup in both fixtures. The new paired cases verified missing authorization, expired and legacy signatures, missing episodes and provider policy denial through HEAD on both API prefixes. A successful request to a live enclosure remains a provider acceptance check.

The exact AMD64 and emulated ARM64 packages passed 50 independent cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS eviction and restart, agent reconnect and WebDAV/FUSE stall recovery. PowerShell added a trailing carriage return to the streamed provider script after both fixtures had passed their assertions. Rerunning the provider checks from a read-only script mount exited 0 on both architectures. Chrome passed signed podcast renewal, playback and offline upgrade against the packaged AMD64 image. The disposable Compose project passed Docker health, HTTP health, equality between the embedded and packaged Home layouts, and a bodyless unauthorized podcast HEAD. Both existing previews remained healthy.

The 295,921,558-byte AMD64 and 273,987,210-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original image IDs, platforms and filesystem layers. See the [candidate record](release.md#podcast-audio-head-candidates--december-13-2026). The next local parity check is repeated WebVTT requests. The reference caches extracted text tracks and the Rust route currently starts FFmpeg on each request.

### S1 WebVTT cache and source replacement · December 13, 2026

The paired Windows fixture replaced an embedded subtitle cue without changing the file size or catalog record. The old TypeScript route returned the stale WebVTT. Rust had no persistent subtitle cache. Both implementations now cache successful extractions using the source path, size and nanosecond modification time. They share the on-disk format for switching and rollback. The files are published atomically, and a cache write failure still allows the extracted caption to be served. A source whose metadata cannot be verified is extracted directly. Existing duration-keyed files remain on disk and are ignored by the new cache.

Windows and the network-disabled Linux fixture each matched 752 HTTP responses and 205 registered API methods. The fixture verified identical cache files, warm reuse, same-size replacement, restoration of the original cue, concurrent cold reads, and bodyless HEAD with the correct length and CORS through both prefixes. An unauthorized HEAD was denied even with a warm cache. All 264 TypeScript tests, 17 Rust tests, type checking, Rust formatting and locked Clippy passed. The packaged AMD64 Chrome playback, signed-link renewal and offline upgrade checks passed.

Both exact Linux images passed a network-disabled WebVTT smoke run with a generated movie. It verified cache reuse after restart, replacement of a source, HEAD metadata and successful extraction with an unwritable cache directory. Both images also passed 50 independent cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE stall recovery and simulated provider restart. ARM64 ran under emulation. Both existing previews remained healthy.

The 295,931,812-byte AMD64 and 274,008,137-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original image IDs, platforms and filesystem layers. Logs and the packaged subtitle smoke script are staged with the archives. See the [candidate record](release.md#webvtt-cache-candidates--december-13-2026). The next local parity check is signed embedded artwork response headers and cache reuse.

### S1 signed audio artwork · December 13, 2026

The previous TypeScript route served a 992-byte embedded cover without declaring its length. GET now reports the JPEG length, and explicit HEAD reports the same metadata without opening a stream. TypeScript generates to a temporary file and publishes only complete JPEGs. Rust obtains warmed-cache metadata from the opened file and streams cached GET responses. Both keep the existing embedded-picture preference, folder fallback and no-cover marker policy.

Windows and the network-disabled Linux fixture matched 776 HTTP responses and 205 registered API methods. The artwork cases verified exact JPEG bytes, a downscaled embedded cover preferred over a folder image, unchanged dimensions for a small folder cover, cache directives, cold and warm HEAD metadata, empty missing-cover responses and no cache writes for denied probes. Both references reopened Rust-written SQLite and restored its backup. All 264 TypeScript tests and 17 Rust tests, type checking, Rust formatting and locked Clippy passed. The initial Debian FFmpeg fixture stalled while muxing an unbounded color source. The revised fixture generates a finite still image and embeds it separately. The focused artwork tests passed on Windows and isolated Linux with that input.

Both exact Linux packages passed a network-disabled artwork check. A cold HEAD had the same length as GET, the JPEG survived a full restart, and an unsigned request was denied. Both images also passed 50 independent cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE stall recovery and simulated provider restart. The AMD64 Chrome check passed playback, signed-link renewal and offline upgrade. ARM64 ran under emulation. Both existing previews remained healthy.

The 295,927,711-byte AMD64 and 273,998,978-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original IDs, architectures and filesystem layers. The [candidate record](release.md#signed-audio-artwork-candidates--december-13-2026) lists the exact images. The next local check is album track order and signed cover links from the album detail response.

### S1 private album queues and cover links · December 13, 2026

The paired Windows fixture reproduced a TypeScript 404 when a private album owner fetched a signed cover issued by the album API. TypeScript now honors a valid signature for an indexed audio track and uses the authenticated profile's library visibility for bearer requests. Rust already used those rules. Both album-detail queries now sort tied track numbers and titles by media ID so a queue has a stable order.

Windows and the network-disabled Linux fixture each matched 813 HTTP responses and 205 registered API methods. On both prefixes the paired owner received the album summary and ordered tracks for an encoded key containing Unicode and URL delimiters. The track response included the owner's saved position, excluded an offline track and issued a working cover for each track. The other profile received an empty queue and could not fetch cached covers using its bearer token. Album HEAD was bodyless and reported the GET length. All 264 TypeScript and 17 Rust tests, TypeScript type checking, Rust formatting and locked Clippy passed.

The exact AMD64 and emulated ARM64 packages passed the network-disabled album check, 50 independent cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. Chrome passed playback, signed-link renewal and offline upgrade against the AMD64 package. Both existing previews remained healthy.

The 295,928,027-byte AMD64 and 273,999,847-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original image IDs, architectures and filesystem layers. The logs and disposable album check script are staged with the archives. See the [candidate record](release.md#private-album-candidates--december-13-2026). The next local parity check covers HEAD metadata on signed offline files and trickplay sheets.

### S1 derived files and read-only trickplay HEAD · December 13, 2026

The old implementations both built a trickplay sheet after a cold HEAD. The paired negative control found a ready sheet through `peek=1` after sending only HEAD. Both preview routes now report the build status on HEAD without starting FFmpeg or consuming a failed result. TypeScript's signed file handlers report the opened file's length, close it on HEAD and reject missing paths and directories. The Rust signed file handlers already provided that behavior. Signature scopes and the private trickplay cache directive remain in use.

Windows and the network-disabled Linux fixture each matched 842 HTTP responses and 205 registered API methods. Both prefixes returned bodyless HEAD with the correct length for warm previews, signed offline video and signed trickplay sheets. The fixture also matched GET bytes against the produced files and checked wrong-scope and expired signatures, missing files and directories. All 264 TypeScript and 18 Rust tests passed, along with type checking, Rust formatting and locked Clippy. The added Rust test verified HEAD could neither enqueue work nor consume a failed result.

The exact AMD64 and emulated ARM64 packages passed the isolated derived-asset check, 50 independent replay cases per API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. The AMD64 Chrome fixture passed playback, signed-link renewal and offline upgrade. Both existing previews remained healthy.

The 295,922,162-byte AMD64 and 273,993,866-byte ARM64 archives passed SHA-256 and gzip verification and reloaded with their original IDs, architectures and filesystem layers. Docker output was streamed into gzip to avoid a separate uncompressed tar. The local C: drive had about 746 MB free after staging. Logs and the disposable check script accompany the [candidate record](release.md#derived-file-head-candidates--december-13-2026). The next local parity check covers HEAD metadata for signed comic pages and original photos.

### S1 signed photo, comic, EPUB and ROM HEAD · December 13, 2026

The previous TypeScript photo route returned a 2,742-byte PNG without a Content-Length header. Signed photos now use the same open-file handler as offline files and trickplay sheets. HEAD reports the file metadata and closes the descriptor without starting a stream. GET streams the file with its declared length. The photo route checks that the source is a regular file before serving an original or checking the thumbnail cache.

The previous TypeScript ROM route returned 200 for a signed URL with an unsupported ROM suffix. It now validates the suffix against the configured emulator systems, matching the Rust route. ROM HEAD also uses the same metadata handler as photo HEAD. Comic and EPUB handlers already return buffered responses with length metadata.

Windows and the network-disabled Linux fixture each matched 872 HTTP responses and 205 registered API methods. Both prefixes agreed on HEAD length and media type for photo originals, warm thumbnails, thumbnails that fell back to the original, comic pages, EPUB chapters and ROMs. Both kept EPUB content security policy on HEAD. Tests covered expired signatures, missing assets, directory paths, unsupported ROM suffixes and a corrupt comic archive. All 264 TypeScript and 18 Rust tests passed, along with type checking and Rust formatting.

The existing exact AMD64 and emulated ARM64 archives passed a focused network-disabled check for all four asset types. This phase changes the TypeScript reference and the test fixtures. The Linux pair mounted the changed source read-only into the previous test image and reused its packaged Rust binary and web assets. Evidence is staged in the `reader-head` folder of the [candidate record](release.md#derived-file-head-candidates--december-13-2026). Both existing previews remained healthy. The next local check is EPUB stylesheets, fonts and media under each server's content security policy.

### S1 EPUB chapter resources and PDF HEAD · December 13, 2026

The previous TypeScript server returned 400 for the valid EPUB member `reader 100%.css`. Fastify had already decoded the wildcard parameter and the handler decoded it again. The book route now uses the decoded member name and validates its path components. Both implementations declare the media types for EPUB narration and video. TypeScript now applies the same chapter sandbox and content security policy as Rust. PDF HEAD uses the shared metadata handler, and EPUB HEAD reports the same representation length and policy as GET with an empty body.

Windows and the network-disabled Linux fixture each matched 913 HTTP responses and 205 registered API methods. Both prefixes returned the expected member bytes, type, length and content security policy. The generated archive sets the ZIP UTF-8 filename flag and includes a stylesheet with a literal percent sign and a font path with an accented character. Chrome against each Windows server loaded the signed stylesheet and a local test font, decoded the generated WAV narration and retained the reader's theme style. The paired test enables Chrome with `NERDFLIX_TEST_EPUB_FONT` and an installed `playwright-core`. Set `NERDFLIX_TEST_EPUB_BROWSER=0` to use the same fixture for HTTP checks alone. All 264 TypeScript and 18 Rust tests passed, along with type checking, Rust formatting and locked Clippy.

Both exact Linux images passed the signed book resource smoke with networking disabled, the independent replay at 50 cases per prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. ARM64 ran under emulation. Gzip validation and Docker reload preserved the image IDs, architectures and layers. The [candidate record](release.md#epub-resources-candidates--december-13-2026) contains the artifact hashes. The existing preview containers remained healthy. The next local check is EPUB reading order and table-of-contents parity for namespaced OPF and NCX files.

### S1 namespaced EPUB reading order · December 13, 2026

PASS on baseline d9f3796 plus the pending worktree changes. The new fixture first failed in TypeScript with `not an epub` because the container parser assumed an unprefixed rootfile. The TypeScript parser now recognizes prefixes on container, OPF, navigation and NCX tags. The generated archive checks the scanned title and author, legacy cover metadata, reordered spine, a missing spine entry, and nested NCX entries with relative and escaped paths. Both servers served the first chapter in the declared order through each API prefix. Rust already handled the example. The Rust images are the same checksummed EPUB candidates recorded above.

The focused EPUB test and all 265 TypeScript tests passed with type checking. Windows and network-disabled Linux matched 920 responses and 205 registered methods, including TypeScript reopening the Rust database and restoring its snapshot. Windows also reran the Chrome reader resource check. The Linux run used the exact AMD64 candidate binary. The next local S1 check is how the web EPUB reader handles a rejected signing key while a book is already open.

### S1, S2 and S6 EPUB chapter link renewal · December 13, 2026

Chrome opened a valid first chapter and then received a real 401 for the next chapter's stale signed URL. With renewal disabled, the fixture timed out waiting for the second chapter. The web reader now probes failed frame loads, refreshes book metadata once after 401, and retries the selected chapter. The fixture observed 401 followed by 200, with the signed stylesheet, loaded font, decoded narration and reader theme intact. The following chapter navigation reused the refreshed base, and leaving the reader cancelled a held refresh. The chapter progress timer is cleared when leaving or changing chapters, and updates remain tied to the profile and route that opened the book.

The focused Windows Chrome run passed against TypeScript and Rust. The complete Windows run matched 920 HTTP responses and 205 registered methods. All 265 TypeScript tests and type checking passed, as did JavaScript syntax and workflow YAML checks. The native Rust CI job now runs this browser fixture with a locally installed test font. Hosted CI remains open.

Chrome passed the same reader sequence against both exact Linux packages, with ARM64 emulated. The network-disabled Linux fixture using the exact AMD64 binary and packaged web assets matched 920 responses and 205 methods, and the reference reopened Rust SQLite and its snapshot. Both packages also passed independent replay, rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated providers. All 18 Rust tests, formatting and locked Clippy passed. The [candidate record](release.md#epub-link-renewal-candidates--december-13-2026) lists the checksummed archives, which reloaded with their original IDs, architectures and layers. The packaged AMD64 Chrome regression also passed playback, resume, touch navigation, simulated Cast, signed media renewal and offline cache retention. Existing previews remained healthy.

The next local S6 check is shutdown with an active offsite snapshot PUT. The existing fixture covers a completed rejection and a same-day retry. A stalled receiver can verify whether a deliberate shutdown preserves the local snapshot and retries the interrupted PUT after restart.

### S6 shutdown during an offsite snapshot PUT · December 13, 2026

PASS on d9f3796 plus the pending worktree. The expanded `server/scripts/rust-backup.mjs` fixture keeps the loopback PUT response open after receiving the snapshot. The server continued to accept writes to the live library, and storage status recorded no success for the unacknowledged upload. Shutdown closed the receiver connection. The local snapshot stayed byte-identical, restart sent the same bytes again, and the folder copy matched. The restarted live library retained the profile written during the upload. SQLite integrity and foreign keys passed on the retried snapshot.

The Windows native fixture passed using process termination. The exact AMD64 and emulated ARM64 candidate layers passed in network-disabled test containers with only a Node tooling layer added. Both Linux processes exited gracefully with code 0, and the PUT connection closed in 25 ms on AMD64 and 99 ms on emulated ARM64. Image IDs and archives are unchanged. The logs, harness and layer verification are staged with the [EPUB link renewal candidates](release.md#epub-link-renewal-candidates--december-13-2026). The existing Linux CI backup step runs the expanded fixture. JavaScript syntax, workflow YAML and the Git diff checks passed. Authorized offsite provider restore remains open.

The next local S1 check is DVD bitmap subtitles in live HLS. A generated Matroska fixture reported `dvd_subtitle` in both FFprobe metadata and FFmpeg input logs. Both live-track parsers currently list only the `dvdsub` alias for that codec. Verify the gap through a disposable live channel before changing either parser.

### S1 live DVD bitmap subtitles · December 13, 2026

A generated DVD subtitle stream appeared as `dvd_subtitle` in FFprobe and FFmpeg. Before the fix, both servers played the disposable M3U channel but returned an empty `subTracks` list. The live-track parsers now accept the canonical codec name alongside the existing alias. The paired fixture advertises the bitmap track with its language and stream index, invokes the normal live subtitle selection on both prefixes, and decodes an HLS frame with subtitles off and on. It observed the original blue pixels with subtitles off and the white subtitle pixels with the track selected. Both focused Windows implementations passed. All 265 TypeScript and 18 Rust tests passed, with TypeScript type checking, Rust formatting and locked Clippy.

The full Windows run passed 932 HTTP responses and 205 registered methods, including the DVD track, Chrome reader renewal and TypeScript reopening the Rust database and snapshot. Native Rust Anything 5.3.1 independently passed 50 cases per API prefix on Windows. Candidate builds completed for Linux AMD64 (`sha256:fc9b44b05ab8bb9d1d59f9350a043628faba5e07305fd2f36566072ea9bee21f`) and ARM64 (`sha256:a666db9e2cbf6938562716b1464d064b87c7a9ba29fce74b2b0c58914670ef0a`). Exact-image Linux tests and archive staging are pending. C: filled during the packaged runs. Compressing the worktree's generated Cargo cache restored free space, and the Docker Desktop Linux engine API returned 500 afterwards. WSL also timed out connecting to its VM, and the read-only preview health checks timed out. The engine and existing preview containers were left in place.

### S1 marker replacement and S6 cutover proposal · December 13, 2026

PASS for the native Windows fixture on d9f3796 plus the pending changes. A marker list containing a null entry returned 500 from TypeScript and 400 from Rust. TypeScript now rejects the whole malformed list with the same 400 and rolls back if a replacement write fails. Both API prefixes preserved the existing marker after invalid input, applied replacements in order, and cleared markers with an empty list. A test-only SQLite trigger rejected the second insert after the original marker was deleted. Both servers restored the original marker and accepted the following update. The complete Windows replay matched 953 HTTP responses and 205 registered methods. All 265 TypeScript tests and type checking passed. Rust source and candidate inputs were unchanged in this slice.

The [cutover proposal](release.md#cutover-proposal-for-review) ties approval to exact packages, a rehearsed two-direction rollback, signed URL renewal, required devices and providers, and explicit stop criteria. The prior EPUB renewal archive checksums were independently verified again. The live DVD Linux candidates still need exact-image checks and archive staging. A fresh Docker query returned HTTP 500 with host disk space available. Preview containers and the engine were left in place.

### S2 live bitmap subtitle selection in Chrome · December 13, 2026

Chrome selected the real DVD subtitle track and the server reported it active, but the web settings row still displayed Off. The shared web player now displays the selected bitmap track. The focused Chrome check passed against TypeScript and Rust. It verified that the menu showed the active Japanese DVD track, that the selected option stayed checked, and that Off replaced playback with a session with no active bitmap subtitle. The Chrome playback regression also passed simulated Cast, resume, signed resource renewal and offline playback. The native parity CI step now enables this browser check. JavaScript syntax and workflow YAML passed locally.

This update changes the packaged web layer. The existing live DVD builds contain the server-side codec fix and predate this player change. Once Docker becomes available, rebuild both candidates with the updated web assets, then run and archive those exact images.

The full Windows comparison with both browser fixtures passed 953 responses and 205 registered methods, including TypeScript reopening the Rust database and restoring its snapshot. Both offline Gradle debug assemblies passed. The TV task reused the current 23-test result with no failures. The phone unit-test task reported no test sources. The 22 Electron reference tests, two shared Rust client tests and 12 standalone Rust tests passed. The native integration passed tuner transcode, sharing restart, disc import with simulated helpers and a 256 MiB throttled upload with matching file hash and interrupted-transfer cleanup. The server and uploader process trees peaked at 47.0 MiB and 10.3 MiB in that upload fixture. Logs are in `nerdflix-stage-live-dvd-59a4/evidence`.

Docker Desktop remains an open local dependency. The latest preview health probes still timed out, and no restart or preview change was attempted. Keep the [cutover proposal](release.md#cutover-proposal-for-review) gated on the new build and exact-archive verification.

### S2 and S5 live DVD subtitles in Android TV and WebView2 · December 13, 2026

PASS on Windows with the current server and web sources. The extracted Tauri executable (SHA-256 `a32818e26997c5c6e815f58e6d6d90290458eba496a7e003ed27e06d6b147c26`) from the checksummed 4,158,840-byte NSIS candidate opened a paired loopback Rust instance through a fresh profile. The packaged WebView2 smoke used a generated DVD subtitle track on a simulated M3U channel. The settings screen named and marked the active track, then switched it off. The complete smoke also passed codec playback, navigation isolation, reconnect, sharing and paired-profile persistence. The same subtitle interaction check passed against both servers in Chrome.

The native TV client test used its normal HTTP call and response decoder against a disposable loopback receiver. It read the canonical `dvd_subtitle` codec and sent the advertised stream index when selecting it. Switching off omitted the subtitle field while replacing the right session. The client accepted an older-style reply without a track list. The first fixture used a JDK module outside the Android unit-test compiler classpath. The final fixture uses a loopback socket and the offline TV build and all 24 Kotlin tests passed. The change is test-only in the APK project.

The native WebView2 check runs in the existing Windows CI smoke and the Android contract check runs in the existing unit-test task. Evidence is in `nerdflix-stage-live-dvd-59a4/evidence`. Docker Desktop again returned HTTP 500 for its Linux engine version query, and both preview health checks timed out. Rebuilding and verifying the exact Linux candidates remains open. Neither production nor any existing preview was restarted.

### S1 catalog rename and companion files · December 13, 2026

An injected update failure in the TypeScript rename route left the movie at the new path while SQLite still pointed to its old path. The matching route now accepts only a boolean true to apply a rename, keeps the catalog change in a transaction until the file move succeeds, and leaves separately indexed media in place while moving companion files. The fixture uses a supplied metadata result and generated files. It checks preview without file changes, a non-boolean apply request, catalog rejection, an unavailable source file, successful rename, unchanged indexed sibling bytes and preservation of a destination subtitle that already exists.

The Rust fixture exercised the same rename planning and application used after a provider match. It verified the preview, restoration after a rejected database update, final file and companion bytes, the separate indexed sibling and both catalog paths. All 19 Rust and 266 TypeScript tests passed on Windows, as did Rust formatting, locked Clippy, the native build and TypeScript type checking. The real metadata provider remains an authorized-staging check.

The complete Windows comparison matched 957 responses and 205 registered methods. It checked bad IDs and missing metadata credentials on both rename prefixes, Chrome reader and live subtitle flows, and TypeScript reopening and restoring Rust-written data. Rust Anything independently passed 50 cases per prefix. The Windows logs are in `nerdflix-rename-verification-59a4`. The Linux release path still needs Docker recovery and a rebuild from the current worktree. A new read-only Docker version query returned HTTP 500. No Docker restart, production action or preview change was performed.

### S1 profile audio and subtitle preferences · December 13, 2026

The generated multilingual playback fixture exposed a difference when all matching English subtitles were forced. TypeScript suggested the first matching stream, including its accessibility flag. Rust preferred a later forced stream without that flag. Rust now uses three ordered groups for matching text subtitles. Full tracks precede non-forced SDH tracks, followed by forced tracks in stream order. The scenario also exercises French audio with foreign captions, an explicit English audio override, learned Spanish captions, Off, rejected language settings and profile isolation on both API prefixes.

PASS on Windows. The complete paired run matched 982 responses and 205 registered methods, and TypeScript returned the same saved preferences after reopening the Rust-written database. All 19 Rust and 266 TypeScript tests passed, as did Rust formatting, locked Clippy, the native build and TypeScript type checking. Rust Anything 5.3.1 passed 50 cases per API prefix. Reproduction and verification logs are in `nerdflix-language-policy-verification-59a4`.

The read-only Docker version probe still returned HTTP 500. No Docker restart was performed. Rebuild both Linux candidates from the updated worktree and verify the exact packages once the engine is available.

### S1 atomic preference updates and S6 archive staging · December 13, 2026

The TypeScript preferences route saved the audio change before an injected subtitle write failure, while Rust rolled back the whole request. TypeScript now writes a profile's preferences in one transaction. The paired fixture rejects the subtitle write after the audio update on each API prefix, verifies both saved values and retries successfully. The full Windows run matched 988 responses and 205 registered methods, including TypeScript reading the saved settings from Rust-written data.

The Docker staging script previously left metadata and a partial archive under the final output path when the image save failed. It now writes to a sibling temporary directory, validates the gzip stream and Docker manifest, compares the tag's identity before and after export, verifies checksums, then publishes the directory. Metadata also records the filesystem layers. A Windows Git Bash fixture passed interrupted saves, malformed archives, tag drift, wrong architecture, preservation of an existing bundle, a successful retry and concurrent writers. Both previously verified archives passed checksum, gzip and manifest checks. Bash syntax and workflow YAML checks passed. Hosted CI now runs the staging failure fixture.

The fixture simulates Docker commands. Exact Linux build, replay, archive reload and publication staging still require a functioning engine. The read-only Docker version probe returned HTTP 500. Docker, production and the existing previews were left as they were. Logs are in `nerdflix-preference-and-staging-verification-59a4`.

### S6 offline direct-access tests and listener shutdown · December 13, 2026

The TypeScript direct-access controller fixture stubbed DNS but still invoked the live ACME client. The full test run stalled there. Stopped the test process and updated the fixture to inject a certificate issuer that performs no network requests. Real certificate issuance uses the existing path.

A focused negative test in a disposable copy reproduced a stopped listener passing a delayed certificate to the TLS constructor. The listener now discards issuance results received after shutdown and does not schedule another renewal. The test concerns the local listener lifecycle. An in-flight ACME request can still finish.

PASS on Windows. Six focused direct-access tests, TypeScript type checking and the full 267-test TypeScript suite passed. The final paired run matched 988 responses and 205 registered methods, including the Chrome EPUB and live TV subtitle checks. Logs are in `nerdflix-preference-and-staging-verification-59a4`. Real certificate issuance remains an authorized-staging check. Rebuild and verify the exact AMD64 and ARM64 images when a Linux engine is available.

### S2 PDF link renewal and Android TV reader files · December 13, 2026

The web PDF reader now checks the signed URL before handing it to the embedded viewer. An initial 401 refreshes the book detail once. Leaving the route aborts any pending check or refresh. A generated one-page PDF fixture verified a server-side rejection of a stale simulated signature and a successful viewer request against both server implementations, with the exact PDF bytes confirmed separately from Chromium's viewer wrapper.

Android TV now downloads each PDF into a separate temporary file and refreshes the signed URL once on 401 with the initiating profile and server. Asset requests omit the bearer token. The file is removed after the renderer opens it, so a later book with the same numeric ID cannot reuse those cached bytes. The loopback test verified renewal, authentication scope and independent bytes for a subsequent reader. All 25 TV unit tests passed and the debug APK built with SHA-256 `e9ec96ca94c8d3679689dde4f4a98d2af73a4c38fe75ad22f52f703eadfab0d0`. The client matrix and route coverage record the scope of these checks.

The Android TV PDF renderer still needs a device check for this build. No TV emulator was attached and no TV system image was installed on this host at verification time. The read-only Docker engine probes both returned HTTP 500. Exact Linux candidate rebuild and release verification remain open. No production server or existing preview was modified.

PASS on Windows. All 267 TypeScript tests, type checking and JavaScript syntax checks passed. The paired run matched 988 responses and 205 registered methods and exercised the Chrome PDF, EPUB and live DVD subtitle flows. Logs are in `nerdflix-pdf-verification-59a4`.

### S5 PDF renewal in packaged WebView2 · December 13, 2026

PASS in the Tauri program extracted from the existing 4,158,840-byte NSIS candidate, with a disposable profile and current Rust-served web assets. The executable hash remained `a32818e26997c5c6e815f58e6d6d90290458eba496a7e003ed27e06d6b147c26`. The paired profile survived restart, got a 401 for the injected stale PDF URL, fetched a replacement once and loaded it in the viewer frame. The refreshed URL returned the original PDF bytes. The full smoke also passed setup, navigation isolation, offline retry, sharing, direct and HLS playback, and live DVD subtitle selection.

The Windows smoke and browser parity test now share the generated PDF and the signed-link assertions. The complete browser parity run matched 988 responses and 205 registered methods. All 22 Electron reference tests, TypeScript type checking and JavaScript syntax checks passed. Logs are in `nerdflix-pdf-verification-59a4`. The installer was extracted to a disposable folder. No installer ran, and the existing production and preview deployments were untouched. Docker Desktop reported a running session, but its Linux engine still returned HTTP 500 when queried with Docker API 1.41. Native Android TV PDF rendering and exact Linux release checks remain open.

### S6 archive identity and packaged browser gates · December 13, 2026

The previous staging script accepted a gzip archive that contained a Docker manifest but omitted the config referenced by that manifest. A negative fixture reproduced the publication of an incomplete bundle. Staging now checks the saved config digest, OS and architecture, and filesystem layer IDs against the recorded inspection. For a containerd image ID it also verifies the OCI descriptor digest and its link to the same config and layer references.

PASS on Windows. The Git Bash fixture accepted classic and OCI archives and rejected missing or substituted configs, missing layer files, wrong recorded layer IDs, an OCI identity mismatch, interrupted exports and a moving tag. It also verified retry, output preservation and concurrent publication. The existing AMD64 and ARM64 EPUB renewal archives independently passed checksum and identity verification against their original recorded IDs.

The packaged browser gate now includes signed PDF recovery. The ARM64 staging job runs the full browser journey against the same image it will archive. The browser journey passed on the current native Rust server, including playback, simulated Cast, ROM and reader link renewal, and offline cache retention. Bash syntax, JavaScript syntax and workflow YAML checks passed. The exact current Linux images still need a functioning Docker engine and hosted workflow execution. The change did not modify production or existing previews. Evidence is in `nerdflix-archive-identity-verification-59a4`.

### S2 native TV PDF rendering and D-pad resume · December 13, 2026

PASS with the existing Android TV debug APK and a disposable Android 34 Google APIs x86_64 emulator configured with a television hardware profile. The stock Android TV system image was unavailable. An isolated ext4 image with NTFS compression let the emulator boot within the available disk space. The APK used a loopback Rust fixture and synthetic profile through an ADB reverse port.

In the installed app, the D-pad opened a generated two-page PDF from Books. The initial asset request reached Rust and returned 401. A single authenticated metadata refresh yielded the original PDF bytes without attaching the bearer token to either asset request. Both pages rendered their expected colors, verified from emulator screenshots. The reader left no PDF file in its cache after opening. Right changed the page, the server saved page two, and Back returned to Books. Reopening fetched the PDF again and displayed the same saved page with a byte-identical screenshot.

All 19 Rust tests, formatting and locked Clippy checks passed on Windows. The emulator was shut down and its disposable userdata removed after the test. The fixture script, logs and page screenshots are in `nerdflix-pdf-verification-59a4`. Physical Android TV, hardware decoding and live casting remain separate acceptance checks. Production and the existing previews were untouched.

### S3 and S6 Linux release cross-build from Windows · December 13, 2026

PASS for both optimized Linux binaries from baseline `d9f379648ffeb01574dcfc2296bcc0d233105beb` plus the current worktree changes. Installed the AMD64 and ARM64 Linux standard-library targets for the local Rust toolchain. Used Rust 1.100.0, Cargo Zigbuild 0.25.0 and checksum-verified Zig 0.15.2 in a temporary build directory. The locked release command was `cargo zigbuild --manifest-path server-rust/Cargo.toml --release --locked --target x86_64-unknown-linux-gnu.2.36 --target aarch64-unknown-linux-gnu.2.36`. The glibc target matches the Debian Bookworm version. [Zig checksums](https://ziglang.org/download/index.json) · [Cargo Zigbuild target options](https://github.com/rust-cross/cargo-zigbuild#specify-glibc-version) · [Debian Bookworm libc6](https://packages.debian.org/bookworm/libc6)

| Release binary | Bytes | SHA-256 |
| --- | ---: | --- |
| Linux AMD64 | 19,710,736 | `0da87a427bb76b2545ea9fb7a4c1784a070b46729915a62ffc8f1de6c8b48719` |
| Linux ARM64 | 18,221,928 | `b7e7877972296b534ef9ad05816d96823a4ded1e4a0160ea9b6068f7ee222b19` |

LLVM confirmed both ELF architectures and dynamic loaders. The highest numbered glibc import was `GLIBC_2.34` on both. Each binary embedded all 573 bytes of the current shared Home layout. All 38 recorded source and dependency inputs still matched the worktree after compilation. The native Windows server, shared library and standalone agent suites passed 19, 2 and 12 tests. Build artifacts, raw ELF reports and test logs are in `nerdflix-linux-cross-59a4`.

These checks establish independent compilation and link compatibility for the current source. Exact image builds, browser and provider rehearsal, archive reload and TypeScript rollback still need the Linux container runtime. Docker Desktop again returned HTTP 500 on the read-only Linux version query. Production and existing previews were untouched.

### S1 and S6 Debian runtime and database rollback · December 13, 2026

PASS with the two cross-built release binaries recorded above. Each ran on its own architecture in a disposable Debian Bookworm guest. The guests used checksum-verified Debian kernels, Bookworm glibc and QEMU 11.1.0 extracted into a temporary directory. QEMU's network adapter was disabled. The only guest interface was loopback, and all test data lived in memory or in exported database copies. [Debian installer files](https://deb.debian.org/debian/dists/bookworm/main/) · [QEMU for Windows](https://qemu.weilnetz.de/w64/2026/)

On each architecture the Linux server returned health on both API prefixes, rejected anonymous profile requests on both prefixes, served the exact shared Home asset and returned the same layout through the authenticated Home API. A profile written over HTTP survived SIGTERM and a second launch on the same guest data. SQLite integrity and foreign key checks passed on each exported database.

The Windows TypeScript reference reopened copies of both Linux Rust databases, read the original profile and created a second profile through its normal API. The Linux Rust binaries then booted with the TypeScript-written copies, read both profiles, added a third and retained all three with their original IDs across another SIGTERM restart. SQLite integrity and foreign keys passed again. The original exported Rust databases were preserved.

The guest scripts, serial and TypeScript logs, database copies and SHA-256 evidence are in `nerdflix-linux-guest-59a4`. The test used the separately linked binaries in minimal guests. Exact Docker images, their bundled media tools, network providers and full writable-volume rollback still require the container runtime. The read-only Linux engine query again returned HTTP 500. No production server or existing preview was changed.

### S6 separate Docker engine and exact build attempt · December 13, 2026

PASS for an independent Docker engine. The checksum-verified Debian 12 NoCloud image booted in a disposable AMD64 QEMU VM. Docker 20.10.24 answered on the guest's Unix socket, used OverlayFS on a separate virtual disk and ran a public BusyBox image with networking disabled. The worktree's Rust build context was served to the guest over host loopback. The context SHA-256 was `8e22e27f91fa1772ed3bfe156a62c5f1f9fd3483becc40a7c353644bcafaf206`. The guest's Dockerfile hash matched the current worktree. [Debian Bookworm cloud-image checksums](https://cloud.debian.org/images/cloud/bookworm/latest/SHA512SUMS)

BLOCKED for the exact image build. BuildKit loaded the current Dockerfile and began pulling the `rust:1-bookworm` build-stage layers. The Windows volume fell to 791,359,488 free bytes during the pull, below the test's 850 MiB free-space limit. The isolated build terminated before the stage finished. No new image was staged. The VM was stopped and its disposable disks were removed. The previous release archives and cross-built binaries were preserved. The guest bootstrap, BuildKit output and cleanup evidence are in `nerdflix-docker-vm-59a4`.

Both exact Linux package builds, the full image smoke tests and an archive reload followed by rollback still need an engine with adequate storage. The host Docker installation, production server and existing previews were untouched.

### S6 slimmer builder trial and blocked acceptance audit · December 13, 2026

The isolated build was retried with the official Bookworm slim compiler image and a clean guest. Registry manifests showed the same Rust 1.100.1 version on both variants. The slim base transferred 250,331,960 fewer compressed bytes on AMD64 and 246,382,126 fewer on ARM64. On this host the isolated AMD64 build downloaded the slim image, then reached the free-space limit while unpacking the compiler layer. The Windows volume had 770,670,592 free bytes when the build stopped. No build or export completed. The host also rejected a proposed guest-to-host archive export command as blocked by policy. The archive export never ran. [Official Rust images](https://hub.docker.com/_/rust) · [Bookworm slim Dockerfile](https://github.com/rust-lang/docker-rust/blob/767376be756b6c70b811b0f306ad4bd921cce2fd/stable/debian/12/slim/Dockerfile)

The slimmer Dockerfile was kept as an experiment in `nerdflix-docker-vm-59a4` and removed from the worktree because it did not reach compilation. The current Dockerfile returned to SHA-256 `b03f797eea4d0ab22f8831b4ba20a5278851a588ba0d2e1d1ea791eb1c6c62c6`, preserving all existing worktree changes. All 19 Windows Rust server tests and Git whitespace checks passed. The test VM was stopped, and its disposable disks and two already extracted tool installers were removed. Existing binaries and release archives were preserved.

The ledger and coverage map record the available local implementation, parity and desktop evidence for S0–S5. The S6 release gate is still open. The earlier host build filled C:, after which the Linux engine returned HTTP 500. Two isolated VM build attempts reached the Windows free-space limit. C: is the only local fixed drive. The independent Debian guest runs prove current source compilation, startup, restart and database compatibility on both architectures. They do not provide the required packaged image, FUSE, provider or full container rollback evidence. Physical device and hardware checks, real provider checks in authorized staging, and hosted release checks are still open. There was no Android device attached. Production, existing previews, real accounts and distribution were untouched.


### S6 Alpine Docker and AMD64 compiler stage - December 13, 2026

PASS for the locked AMD64 compiler stage. A checksum-verified Alpine 3.23.8 virt ISO booted in a disposable QEMU guest and installed Docker 29.5.2 and Buildx in RAM. The guest received only the Rust and web build context over a temporary host-loopback listener. The context SHA-256 was `fa2fde6e2faf546e5cce0330ac50e71c3de3932e7a1c893a70f5d2837f4711d9`. The worktree Dockerfile retained SHA-256 `b03f797eea4d0ab22f8831b4ba20a5278851a588ba0d2e1d1ea791eb1c6c62c6`. [Alpine release files](https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/) - [Alpine Buildx package](https://pkgs.alpinelinux.org/package/v3.23/community/x86_64/docker-cli-buildx)

Both full AMD64 builds hit the host's 850 MiB free-space reserve. OverlayFS stopped during extraction of the compiler base. Btrfs with zstd compression progressed through much of the runtime package installation while pulling the compiler base. Both failed runs stopped their own VM and released their disposable virtual disks. On a fresh Btrfs disk with forced zstd compression, the original build stage completed `cargo build --release --locked`. A scratch export stage added to a guest-only Dockerfile copy extracted the AMD64 binary without pulling the runtime image. Its SHA-256 was `a03f1031800a241e71ac964a955f67c752568be89194f55a7bea25a40b61222b`. The compiler output, serial logs and retained scratch disk are in `nerdflix-alpine-docker-59a4`.

The host Docker Desktop Linux endpoint still returned HTTP 500 to a read-only version query. Production, existing previews, real accounts and distribution were untouched.

### S6 sequential AMD64 runtime assembly - December 13, 2026

A second guest boot confirmed the compiler output hash, released that guest's build cache and trimmed the disposable Btrfs disk. Docker then ran the worktree Dockerfile's runtime instructions with the exported compiler artifact as its build-stage input. It installed the runtime dependencies, copied Tailscale and the current web assets, exported the AMD64 image and set UID and GID 1000. The image tag was `nerdflix-rust:isolated-runtime-59a4` and the image ID was `sha256:a6518c6b49379718339524955a927317ef28a03e60aea6c6933c17a4e109ad69`.

The disk guard halted the VM after export and before the first smoke test. The disk was retained. Removing a checksummed, previously downloaded WebView2 prerequisite from the task's temporary directory freed 295 MB for the follow-up boot. The Tauri and Electron installers and the earlier release archives were retained. Logs are in `nerdflix-alpine-docker-59a4`. The two-step build verifies runtime assembly with the current source. The release checklist still calls for both exact worktree Dockerfile builds and their full acceptance runs.

The next boot passed Docker health and both API health prefixes with networking disabled. The container ran as UID and GID 1000, exposed the expected media and provider binaries, and contained the identical Rust binary. Bundled FFmpeg encoded and FFprobe identified a generated 160 by 90 H.264 clip. The provider fixture passed direct TLS 1.3 and simulated Cloudflare and Tailscale startup, restart, token removal and shutdown. The first staging attempt returned to the host disk reserve while writing the compressed archive. The initial playback and recording runners could not bind guest localhost because the live guest had no IPv4 address on its loopback interface. This stopped those runs before exercising Nerdflix.

With guest localhost configured, the packaged recording drill passed. Graceful shutdown finalized the capture in 491 ms with a clean SQLite database and no staged files. The completed capture and future booking survived restart. A stalled capture was reaped and marked failed in 3,242 ms. Crash recovery removed the owned staging file and preserved unrelated bytes, the finalized capture and booking. The FUSE runner started its container and then stopped because its temporary test context omitted the shared Home fixture. The complete-context build carries that fixture. The first RAM-backed archive passed gzip, checksum, platform, layer and image identity checks. Its reload was deferred when Docker found a container left in Created state by the earlier loopback failure.

PASS for staging and reloading the sequential AMD64 image. The release staging script validated the compressed archive and its image record in RAM. After removing the two Created containers from the failed loopback runs, Docker removed the disposable tag and reloaded it from the archive. The image ID, Linux AMD64 platform and all six filesystem layers matched. The saved archive is in `/mnt/build/runtime-archive` on the retained test VM disk. Its SHA-256 is `050a17d251aedb28dac04bf11b8dca787f11a751dcb8ed1ae0892124ae6cb84a`. Checksums passed again after copying to the disk. The additional disk space came from removing a second copy of the same previously downloaded Microsoft WebView2 prerequisite. Installer artifacts and previous release archives were preserved.

### S6 exact AMD64 Dockerfile build - December 13, 2026

PASS. Docker 29.5.2 in a disposable Alpine guest built the unmodified worktree Dockerfile in one BuildKit invocation. Its Btrfs storage ran over a loop device on tmpfs in a 3.8 GiB VM, bypassing the Windows Docker Desktop engine and keeping the build within the disk reserve. Tmpfs allocation after the build was 1.6 GiB. Context SHA-256 was `eb15eadd2a3cee27b819c5796b31a22340f2da2a050fc383eb85ec1093af86c4`. The Dockerfile hash matched the worktree copy. The native compiler produced the same binary SHA-256 as the earlier compiler-stage export.

The image is `nerdflix-rust:exact-amd64-59a4` with ID `sha256:14fb85a5fa2182561567f9a39fcc78b28eac4ba332263d6114b80c7cd8f23a68`, Linux AMD64 and UID and GID 1000. Docker health and both HTTP health prefixes passed inside a network-disabled container. The offline provider fixture passed direct TLS and simulated Cloudflare and Tailscale restart. One concurrent playback and scan round passed, including HLS session eviction, agent shutdown and reconnect, WebDAV/FUSE mount and stalled-read recovery, byte comparison after recovery, remount and removal. Evidence is in `nerdflix-alpine-docker-59a4`.

The exact image also passed DVR graceful shutdown, stall cleanup and crash recovery. The active recording finalized in 274 ms with a clean SQLite database. A completed capture and future booking survived restart, and a stalled capture was reaped and marked failed in 3,188 ms. Crash recovery removed only the owned staging file. The archived image passed gzip and SHA-256 checks, and Docker reloaded it with its original image ID, Linux AMD64 platform and all six layers. The archive SHA-256 is `4af9e162a6bbb13f0b84d800ad7be1c59ce0c4c1bc194e3cd2257d8087fa6e81`. It is stored under `/mnt/evidence/exact-amd64-archive` on the retained `alpine-compiler.qcow2` guest disk. `exact-ram-build.log`, `exact-ram-tests.log` and `exact-ram-archive.log` record the individual exit statuses and checks. To avoid storing a duplicate FFmpeg executable, the disposable Windows power fixture was hard-linked to its identical installed tool and rechecked by SHA-256.

### S6 exact ARM64 image trial - December 13, 2026

QEMU ARM64 emulation passed in the disposable Alpine engine. The unmodified Dockerfile installed its ARM64 runtime packages and reached the final locked Rust crate with the GNU ARM64 cross-compiler. The isolated VM was stopped after 9.3 minutes without new build output in the final compilation. No ARM64 image was exported during this attempt. The Windows disk guard did not trigger, and the earlier ARM64 binary and the exact AMD64 archive were retained. The emulation check and build trace are in `exact-arm64-emulation.log` and `exact-arm64-guest-serial.log`. [Docker multi-platform build documentation](https://docs.docker.com/build/building/multi-platform/)

A second ARM64 run used two guest CPUs, a 3.4 GiB VM and 1 GiB of compressed swap. Runtime package installation passed again, and the locked compiler reached the final server crate. The isolated VM was stopped after 7.9 minutes without new output at that step. The trace is in `exact-arm64-retry-guest-serial.log`. The AMD64 archive and the previously tested standalone ARM64 binary are retained.

The first disposable build of the worktree's TypeScript reference Dockerfile installed the locked dependencies and assembled the runtime. Docker's Btrfs store returned an I/O error while exporting the layers in the smaller RAM-backed filesystem. The trial stopped before mounting the exact AMD64 Rust archive. A second reference build uses a larger RAM-backed filesystem with compressed swap.

PASS for the exact AMD64 TypeScript rollback. The larger RAM-backed guest built the worktree TypeScript Dockerfile as `nerdflix-node:reference-59a4`, image ID `sha256:900dd0c8cc3784b529016df905c980225ff8f471dea6ae841c29fbced14bbbbd`. It mounted the Rust archive disk read-only, verified the checksums and reloaded the exact Rust image with matching ID, architecture and layer list. The original TypeScript volume held 23 seconds of progress. Rust wrote 52 seconds to a copy. TypeScript reopened that copy at 52 seconds and wrote 65 seconds. A fresh clone of the original still held 23 seconds. The fixture also checked pairing, profiles, watchlist and exact byte ranges. Logs are in `reference-retry-image.log` and `reference-retry-rollback.log`. This rehearsed the locally built TypeScript reference image. A deployment change window still requires the deployment's own saved rollback image.

PASS for independent HTTP replay on the exact AMD64 image. The guest verified the pinned Linux Rust Anything 5.3.1 download against the CI SHA-256. The runner recorded 50 cases per prefix from TypeScript and replayed all 50 against TypeScript and all 50 against the exact Rust image for both prefixes. It confirmed authenticated requests were exercised and used exact error bodies. The raw output is in `reference-retry-replay.log`.

PASS for packaged browser acceptance on the exact AMD64 archive. Alpine Chromium 149.0.7827.53 and Playwright Core 1.66.0 used the image's web assets in an isolated guest. Playback, resume, the Home and Movies carousels, touch navigation and sign-out passed. The tests exercised simulated Cast cancellation, seek, disconnect and close, rejected podcast/photo/comic/PDF link renewal, the service worker upgrade, download renewal and offline cache retention. The preserved archive reloaded before the run. Evidence is in `reference-retry-browser.log`.

### S6 exact ARM64 build with a primed compiler cache - December 13, 2026

The third ARM64 attempt ran the locked GNU compiler stage without installing runtime packages concurrently. It exported the ARM64 binary with SHA-256 `188fe7a115c0f12dca302e878806965493dcb1f24a82404eb8e86a8fcf32154d`. The subsequent build used the unmodified Dockerfile and reused that stage from BuildKit's cache. It exported `nerdflix-rust:exact-arm64-59a4` with image ID `sha256:7440c99780c88b3f439fc952d3e027e0bbd4ba15bf1505f1f3c2cff12accf9aa`. Docker health and both API health paths passed under ARM64 emulation. The running container carried the same binary checksum. Offline direct TLS and simulated Cloudflare and Tailscale passed.

The first packaged playback check received a retryable HTTP 503 while FFmpeg in the emulated container was still preparing the first HLS playlist. The test runner had expected an immediate 200. `rust-load.mjs` now retries successful-playlist assertions only when a 503 carries the server's one-second Retry-After and no-store headers. It still checks the original signatures, response content and denial statuses. A mocked readiness check passed the 503-to-200 path, bounded exhaustion, and 404 handling. Node syntax and Git whitespace checks passed.

The guest log captured the 503, but the host driver's Windows console encoding then failed to print the Alpine package progress characters. That stopped the disposable VM before its RAM-only ARM64 image was saved. The next run stages and reloads before playback tests and uses UTF-8 output. The first successful build and its smoke logs remain in `exact-arm64-cached-build.log` and `exact-arm64-cached-tests.log`.

### S6 exact AMD64 sustained playback and backup - December 13, 2026

All 30 packaged software playback rounds passed with concurrent scans, health checks, byte ranges and session cleanup. Peak container memory including cache was 417 MiB. Shutdown took 197 ms with active agent connections, then agents reconnected after restart. The WebDAV/FUSE fixture passed a stalled read with concurrent local playback, byte comparison after recovery, remount and removal. This soak began before the HLS test harness retry adjustment and used the original strict playlist requests.

The exact image's Rust executable and matching GNU runtime libraries were copied from a stopped disposable container and used in the backup fixture. The executable SHA-256 matched the image. The fixture passed heartbeat and rotation, independent folder and synthetic HTTP PUT failures, restart retry of identical bytes, and SQLite restore. A stalled PUT disconnected during graceful shutdown in 7 ms and delivered identical snapshot bytes after restart. Logs are in `amd64-soak-playback.log` and `amd64-soak-backup.log`.

PASS for the exact ARM64 archive. The serialized compiler-and-runtime build ran from context SHA-256 `e9b3e4ddb7b1610763e1241d5962fed1406c8578675c5b42b93f656211557e71`. The Dockerfile was unchanged, and the GNU ARM64 server had SHA-256 `188fe7a115c0f12dca302e878806965493dcb1f24a82404eb8e86a8fcf32154d`, matching the previous successful compile. The archived image ID is `sha256:640975a9df4fd69f69248df26b40cb6431328836240d47eed4457a7bc3bf31a3`. Docker health and both API health prefixes passed on the emulated container. The staged archive SHA-256 is `3b83bec20b55d59158ae3eccb42e82c7cf1bcb8de2db6b5aeaf869cf47978b31`. Its gzip, checksums, image ID, platform and six layers passed verification, and Docker reloaded the same image from the preserved archive. The archive is under `/mnt/evidence/exact-arm64-archive` on `alpine-compiler.qcow2`. Build and staging evidence are in `exact-arm64-stage-build.log` and `exact-arm64-stage-archive.log`.

PASS for emulated ARM64 packaged playback, FUSE, agent and recording recovery. The test exercised the reloaded image. The documented HLS retry kept the first session eligible for refresh and the older HEAD-probed session was evicted. Concurrent HLS and scans, range responses and cleanup passed. The one software playback round took 21.7 seconds under emulation. Peak container memory including cache was 453 MiB. Agent shutdown took 258 ms, and the agent reconnected after restart. WebDAV/FUSE mount, stalled-read playback, byte recovery and remount passed. Graceful DVR shutdown finalized the recording in 439 ms, and stalled capture was reaped in 3,229 ms. Crash recovery preserved finalized and untracked bytes and the future booking. Offline direct TLS and both simulated providers passed. Raw evidence is in `exact-arm64-stage-tests.log`.

PASS for emulated ARM64 rollback against locally built TypeScript image `sha256:15c2414bf0f8f7ee334d470a4647394ea8009cf79a3c05a48cd6178f935fecb6`. The read-only archive reloaded with the recorded ID, architecture and layers. The original volume held 23 seconds, Rust wrote 52 seconds, and TypeScript reopened the Rust copy at 52 seconds and wrote 65 seconds. A second clone of the original still held 23 seconds. Pairing, profiles, watchlist and file byte ranges passed. Logs are in `reference-arm64-image.log` and `reference-arm64-rollback.log`.

The exact ARM64 Rust Anything 5.3.1 replay passed all 50 cases on each API prefix against both TypeScript and the reloaded Rust image. The packaged Chromium run passed playback, resume, navigation, simulated Cast and ROM, podcast, seek-preview, photo and comic link renewal. It timed out after 90 seconds with the offline copy still preparing, before download and PDF assertions ran. The browser test now allows a bounded four minutes for the actual offline transcode under emulation. Signed-link, byte, profile and offline playback assertions are the same. Both Node syntax and Git whitespace checks passed before the retry. Original evidence is in `reference-arm64-replay.log` and `reference-arm64-browser.log`.

PASS for the complete exact ARM64 Chromium run. Chromium 149.0.7827.53 replayed the packaged navigation, playback, simulated Cast and signed asset journeys after rechecking and loading the preserved archive. The real emulated offline transcode finished inside the expanded test window. The worker upgrade, rejected download link renewal, profile isolation, cached download retention, offline playback and PDF renewal all passed. The browser-only fixture context included the EPUB fixture source. The exact pass log is `arm64-browser-final.log`.

The current local release rehearsal is complete for both exact worktree images, including the checksummed archive reload and disposable TypeScript rollback. Hosted CI and target acceptance remain open. Physical ARM64, TV and phone devices, Cast hardware, optical and tuner hardware, production-equivalent storage, real provider authorization, offsite restore and the published desktop update channel require the applicable authorized staging environment. Production, existing previews, real accounts and distribution were untouched.

### S1 exact AMD64 Linux paired API fixture - December 13, 2026

PASS. The isolated Alpine engine reloaded the current checksummed AMD64 archive. A disposable derivative added Node 22.24.0, locked TypeScript dependencies and the test sources. The parity run used the release's Rust binary, FFmpeg 5.1, and a working copy of its packaged web assets. The container had networking disabled and both implementations communicated over its own loopback. The run matched 988 paired HTTP responses and 205 registered API methods. It included live DVD bitmap subtitle selection and rendering on both prefixes. TypeScript reopened the Rust-written SQLite database and restored its snapshot, checked integrity and saved progress on both.

The first comparison reached the DVD fixture and stopped when FFmpeg 5.1 rejected the unspecified subtitle canvas. The fixture now specifies the existing 160 by 90 canvas before converting its generated PGS track to DVD subtitles. The focused Windows conversion and ffprobe metadata, TypeScript type checking, and the complete Linux fixture passed. Git whitespace, JavaScript syntax, and Actionlint for the CI and release workflows also passed. The test adjustment leaves both packaged images and their archive hashes intact. Logs are in the local temporary directory `nerdflix-alpine-docker-59a4` as `exact-amd64-paired-final-run.log` and `exact-amd64-paired-canvas-run.log`.

ADB confirmed there is no attached physical Android device. Hosted CI and physical or provider acceptance still require the corresponding authorized environment. Production, existing previews, real accounts and distribution were untouched.

### S1 exact ARM64 Linux paired API fixture - December 13, 2026

The isolated Linux engine reloaded the checksummed ARM64 archive. A disposable ARM64 derivative added Node 22.24.0 and the locked TypeScript reference dependencies. Both implementations and FFmpeg ran under QEMU with container networking disabled. The first run passed the static, conditional, handoff, agent, image and WebVTT assertions, then reached the generated offline download while its status was still pending. The readiness fixture now polls at 500 ms intervals with a two-minute deadline to accommodate software encoding under emulation. It continues to require a successful preparation response and the existing signed URL and file assertions. TypeScript type checking and Git whitespace checks passed. The first run is recorded in `exact-arm64-paired-canvas-run.log`.

The second run passed signed offline downloads and trickplay, podcast link authorization and the later stateful API checks up to the concurrent live-tune case. The live start returned HTTP 502 before the fixture could assert shared-session eviction. Both production implementations retain their existing 20-second live startup limits. The failure message now identifies the implementation returning 502. The retry uses six VM CPUs, the same archived image, and the same live assertions. The three-CPU attempt log is `exact-arm64-paired-retry-run.log`.

The six-CPU rerun reproduced the concurrent live failure and identified the TypeScript reference as the side returning HTTP 502. The fixture stopped at that assertion before reaching the corresponding Rust live request. The exact ARM64 full paired pass remains open. The independent ARM64 replay, packaged playback and Chromium checks, archive reload, and copied-volume rollback still have passing evidence. Hosted CI or an authorized native ARM64 environment can rerun the unmodified live assertion. No ARM64 device or authorized staging target was available in this session. The actionable diagnostic and complete output are in `exact-arm64-paired-sixcpu-run.log`. TypeScript type checking and Git whitespace checks passed after the diagnostic change. Both release archives retain their recorded digests.

### S1 ARM64 concurrent live startup diagnosis - December 13, 2026

A focused check in a disposable ARM64 derivative reused the generated media, loopback provider, three-session setup and live startup assertions from the paired suite. It exercised each server independently in the same network-disabled container using the exact archived ARM64 Rust binary and bundled FFmpeg. Both implementations returned HTTP 502 at the existing startup deadline. TypeScript took 20,107 ms and Rust took 20,061 ms. In the temporary TypeScript diagnostic copy, FFmpeg was still running with no reported error at the deadline. The positive live-start and shared-session eviction assertions remain open on native ARM64. Raw evidence is in `arm64-live-start-diagnostic-run.log`. The diagnostic made no runtime source changes in the worktree.

A separate measurement used the same generated MPEG-TS input, the exact archived ARM64 image's FFmpeg, and the TypeScript reference's unchanged live FFmpeg arguments. It observed the first playlist with a listed segment at 44,470 ms under emulation. This exceeded the 20-second API startup limit even without competing HLS encodes. The measurement used a separate process and did not extend either server deadline or count as a positive parity pass. The disposable container had networking disabled. Full output is in `arm64-live-encode-measurement-run.log`. Git whitespace checks passed and both exact release archives were preserved.

### S4 sustained Linux native upload against the exact AMD64 server - December 13, 2026

PASS. The disposable Linux engine compiled the standalone agent from the current worktree with locked dependencies. It reloaded the preserved AMD64 archive and ran the existing desktop exchange in a derived container with networking disabled. The archived server binary checksum matched earlier tests. The agent SHA-256 was `73059293ec6481c63f164aadfc81792a95d43cbe785a6639174c948c4346f249`.

The agent uploaded 268,435,456 bytes through the throttled loopback proxy in 14.0 seconds, with exact length and SHA-256 at the destination and a single scan request. The uploader peaked at 6.46 MiB process-tree RSS across 525 samples, and the server peaked at 34.47 MiB across 529 samples. A separate interrupted upload removed its staging file, published no file and requested no scan. The same run passed denial without writes, upload collision handling, outbound agent failover and restart, HEAD and byte ranges, and simulated tuner transcode, stream-limit and disconnect handling. Physical tuners and optical media remain staging checks. Build, archive validation and fixture output are in `exact-amd64-agent-stress-compile.log`, `exact-amd64-agent-stress-prepare.log` and `exact-amd64-agent-stress-run.log`.

The first boot stopped at the host disk reserve. Three byte-identical WebView2 prerequisite copies in closed, disposable Windows installer fixtures were consolidated as hard links after SHA-256 verification. All fixture paths and bytes were preserved, and approximately 845 MiB was recovered. Exact release archives and existing previews were untouched. Android enumeration still showed no attached devices.

### S5 disposable update signing for the verified NSIS installer - December 13, 2026

PASS. The loopback updater fixture now accepts an installer path and copies the candidate into a temporary directory before signing it with a disposable key. The normal desktop CI path runs the fixture after building the opt-in NSIS installer. The negative download changes exactly one byte at the same payload length, and the mislabeled manifest still exercises signed-version verification. Temporary signatures and keys are removed by the fixture.

The recorded 4,158,840-byte NSIS package passed this check with SHA-256 `9957067d41e37cc048f35aa33e81c3601f75ca321be612165bfbe74d1d82c5c0` before and after the run. Tauri downloaded and verified the exact installer bytes and rejected the same-size mutation and the incorrect signed version. No-update and malformed-feed cases passed. The synthetic payload mode, six ordinary Tauri tests, Rust formatting, Actionlint and Git whitespace checks also passed. The fixture did not execute the installer. Production keys, distribution, installed applications and both previews were untouched. Published update feed acceptance remains external.

### S2 and S6 Android TV in-place update - December 13, 2026

PASS. A disposable Android 34 emulator with the 1080p TV hardware profile used version 71 of the current debug APK and a version 72 debug APK built from a temporary source copy. Version 71 SHA-256 was `e9ec96ca94c8d3679689dde4f4a98d2af73a4c38fe75ad22f52f703eadfab0d0`. Version 72 SHA-256 was `760a23c7bc5542abb789e8035beb9c5bba71d1df9596366d1275cb5a9034b609`. Debug assembly and all 25 Kotlin unit tests passed in the temporary project. The first emulator attempts hit the userdata allocation requirement. A fresh formatted, compressed disposable disk provided enough package-install space.

The emulator used airplane mode with ADB reverse to reach a disposable loopback Rust server. It ignored equal and older manifests and offered version 72. D-pad selection of Update triggered the authenticated download. Both the Rust response and the file in the app cache matched the version 72 SHA-256. Android displayed its own update confirmation, and the installed version remained 71 until that confirmation was accepted. Android then reported version 72. The app retained the same paired server and device credential, and its next launch suppressed the equal-version update offer.

Raw evidence is in `nerdflix-tv-updater-59a4/tv-update-confirmed.log`, and the disposable emulator was stopped after verifying the installed version. Two duplicate WebView2 prerequisites for closed test fixtures were also consolidated as hard links, preserving their paths and validated bytes and recovering about 563 MiB. Existing previews, published APKs, signing keys and production were untouched. Physical Android TV and signed distribution-channel acceptance remain open.


### S2 installed Android TV Home fallback · PASS · December 13, 2026

The current version 71 debug APK, SHA-256 `e9ec96ca94c8d3679689dde4f4a98d2af73a4c38fe75ad22f52f703eadfab0d0`, ran on the disposable Android 34 emulator with a television hardware profile. A loopback proxy relayed authenticated requests to a local Rust server with generated media and a disposable SQLite database. It omitted the server layout, inserted an invalid movie entry, replaced the optional recommendation list with a malformed object, and returned 503 for collections. The APK displayed the featured movie and Continue. D-pad navigation focused its Continue poster. Menu sent the history DELETE, removed the row and cleared Continue in the server's saved state. On relaunch, a server-supplied movie-only layout rendered its custom shelf and triggered no collections request.

The first UI probes assumed the lazy Continue row was visible without navigation or that its complete focus hint was in the viewport. Android's UI dump showed the carousel filling the viewport. The successful rerun navigated down from the app bar and checked the focused poster against the Continue heading and the persisted API result. The temporary Node fixture passed syntax checking and its full run is recorded in `nerdflix-tv-updater-59a4/tv-home-compat-dpad.log`. The test used ADB reverse and airplane mode. No app or server source changed. Physical TV and remote acceptance remain open.


### S6 backup retry with an active agent poll · PASS · December 13, 2026

Extended `server/scripts/rust-backup.mjs`, which is already run by the Linux server CI job. The loopback fixture held a backup PUT after receiving all bytes and confirmed an authenticated agent had entered a long poll before signaling shutdown. Both exact Linux release binaries exited cleanly with the poll returning HTTP 204 and the unacknowledged PUT disconnecting. AMD64 took 11 ms and emulated ARM64 took 163 ms through both shutdown checks. Restart delivered the exact snapshot bytes, kept a newer profile in the live database, and accepted a HEAD probe authenticated with the original agent credential. The restored snapshot passed SQLite integrity and foreign-key checks.

The disposable Alpine Docker engine verified both archives against their recorded SHA-256, image ID, platform and layers. Test containers used the packaged server binaries, Node 22.24.0, synthetic local data and no container network except loopback. Run output is in `nerdflix-alpine-docker-59a4/backup-overlap-amd64-run.log` and `backup-overlap-arm64-run.log`. The same fixture passed on Windows using process termination and verified persisted credentials after restart. Windows does not exercise the Linux graceful-signal assertion. All 19 Rust server tests, Node syntax checking and Git whitespace checks passed. This covers the overlapping backup and agent paths. Real provider restore and other combined worker scenarios remain open. No release binary or existing preview changed.


### S1 static asset MIME after backend switch · PASS on Windows · December 13, 2026

The paired fixture generated 32 additional extensions only in its temporary web root. The first run reproduced a real header mismatch on the source-map GET, where Rust sent plain text and TypeScript sent JSON. The Rust static response now uses the reference MIME types for the sampled extensions where the two MIME databases differ, and includes UTF-8 for text assets. It uses the existing resolved file path and preserves conditional responses. Media APIs and the packaged web files were kept outside the change.

The complete Windows paired run matched 1,048 HTTP responses and 205 registered API methods. The added GET and HEAD cases compared status, MIME, length, cache directives, validators and bytes. The run also exercised conditional requests, signed media, client pairing, playback and both database rollback paths. All 267 TypeScript and 19 Rust tests, TypeScript type checking, Rust formatting, locked Clippy and Git whitespace checks passed. Rust Anything 5.3.1 passed 50 cases per API prefix against the rebuilt Windows binary. Chrome against the rebuilt Windows server passed playback, simulated Cast, signed asset renewal and the service worker upgrade with offline cache retention. Test output is in `nerdflix-alpine-docker-59a4/static-mime-windows-paired.log`, `static-mime-windows-replay.log` and `static-mime-windows-chrome.log`. The earlier AMD64 and ARM64 archives are preserved. The Linux repackaging run uses new tags and archive paths.


### S6 static MIME AMD64 rebuild · PASS for package and archive · December 13, 2026

The unchanged Dockerfile produced `nerdflix-rust:mime-amd64-59a4` with image ID `sha256:9b1e2ca95bffe63dbc139f890ceb8e589490b450ef8b3d24497d862910cb148c`. The packaged binary SHA-256 is `398a0d29d4794bd90c31d514cdeff6cdb03666e158a0ca9dc3cc7f7a4f16d21c`. Docker health and both API health prefixes passed. Simulated providers, one playback and scan round, HLS eviction and cleanup, agent reconnect, WebDAV/FUSE stall recovery, and DVR shutdown and crash recovery passed. The staged archive in `mime-amd64-archive` on the disposable VM disk verified and reloaded with the same platform, ID and layers. Its SHA-256 is `95e907aa5cc061e209633a5f5b25cb6c2570a349092f78faa269b426450dbe32`.

The first packaged MIME smoke could not extract the map header because the temporary Python runner interpreted the shell's carriage-return escape before passing the script to the guest console. The next runner revision sent a raw shell script and all nine packaged GET and HEAD MIME checks passed. The failed smoke made no server source changes. Build, runtime and archive evidence is in `nerdflix-alpine-docker-59a4/mime-amd64-build.log`, `mime-amd64-tests.log` and `mime-amd64-archive.log`.


The smoke failure terminated the build guest after the in-guest archive reload. A fresh guest found the exact archive bytes under the temporary staging directory, with an empty manifest and a missing final rename. The archive matched the original SHA-256. Loading it reconstructed a manifest with the original checksum `ea84edab977a7e5dac749b6b43acae68f109ab9acfe571eff1d2fb6f6ce25d5b`. The fresh guest restored the checksums and final directory, flushed them and reloaded the same image. `rust-stage-image.sh` now flushes the output filesystem after publishing and before returning success. Bash syntax and the staging fixture passed in Git Bash, including a new assertion that the complete archive is visible when the flush runs. Recovery and packaged MIME smoke evidence are in `mime-amd64-paired-current-prepare.log` and `mime-amd64-packaged-static-retry.log`. The complete network-disabled AMD64 trial matched 1,052 HTTP responses and 205 registered API methods, including the long PGS fixture and both database rollback paths. The output is in `mime-amd64-paired-current-run.log`. The ARM64 rebuild and the packaged rehearsal for both MIME candidates are tracked below.


### S6 native ARM64 candidate workflow · PASS for local workflow checks · December 13, 2026

The manual ARM64 candidate job now selects `ubuntu-24.04-arm` and builds both servers natively. Before staging it runs the full paired fixture in a network-disabled test container based on the exact Rust package. The fixture imports Node and the TypeScript application from the reference image, and uses the packaged Rust binary, FFmpeg and web assets. The concurrent live-tune assertions and server startup deadlines were kept intact. The separate Rust Anything check pins the published ARM64 5.3.1 archive and SHA-256. Chrome playback, WebDAV, recording restart and TypeScript rollback still gate the archive.

Actionlint passed for the CI and release workflow files. Bash syntax passed for all eight ARM64 shell steps. A parsed workflow check confirmed native ARM64, parity network isolation, long PGS coverage, the reference dependencies before replay and test ordering before archive staging. The installed Playwright 1.66 CLI supports the Chrome installation command. The downloaded Rust Anything ARM64 archive matched the pinned SHA-256 and contained an ARM64 ELF executable. Hosted execution remains open. [GitHub-hosted runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) [Playwright release notes](https://playwright.dev/docs/release-notes) [Rust Anything 5.3.1 assets](https://github.com/erkamyaman/rust-anything/releases/expanded_assets/v5.3.1)


### S6 static MIME ARM64 rebuild · PASS for package and archive · December 13, 2026

The unchanged Dockerfile built `nerdflix-rust:mime-arm64-59a4` in the disposable Linux guest. Image ID `sha256:d356087ea7bed8fae611bf8699bda14a6b451239c3c473d1da51bf08863caf52` and packaged binary SHA-256 `76b24965e8b93d475f4512ea566f48139bd42022350d744cfa437b9385d725b5` passed Docker health and both API health prefixes. The isolated engine reloaded the checksummed archive with the same ID, platform and six layers. Archive SHA-256 is `7f64da18add869b0be27338bdc088dcd5fe8312b66148ed2ebe4eaf7547974c1`. The build used the synced archive staging script.

Provider simulations, a three-stream playback and scan round, HLS eviction, agent reconnect, WebDAV/FUSE stalled-read recovery, DVR shutdown and crash recovery, and all nine packaged static MIME GET and HEAD cases passed. The ARM64 execution used QEMU. This run covers packaged release checks. Full paired live startup and eviction still need the native ARM64 candidate gate. Logs are in `nerdflix-alpine-docker-59a4/mime-arm64-build.log`, `mime-arm64-tests.log`, `mime-arm64-archive.log` and `mime-arm64-packaged-static.log`.

A fresh guest mounted the evidence disk read-only and reloaded both MIME archives with their checksums, IDs, platforms and layers verified. The copied-volume rollback passed for both against TypeScript reference image `sha256:695f73ff9e540ef696836344b5e4bc5f64e96496d35b9841fabdd833fb332908`. Each original volume had 23 seconds of progress, Rust saved 52 seconds, TypeScript reopened it at 52 and wrote 65, and an independent pre-switch clone still had 23 seconds. Pairing, library access, watchlist and signed ranges also passed. The durable archive staging test passed on Alpine. The evidence is in `mime-release-rollback.log` and `mime-release-staging-fixture.log`. Rust Anything 5.3.1 passed all 50 cases per prefix on both MIME candidates in `mime-release-replay.log`. Chromium 149 passed on both exact MIME archives, including playback and resume, carousels, simulated Cast, signed-link renewal, the service worker upgrade with offline download retention, and PDF recovery. The ARM64 server ran under emulation. Both runs are in `mime-release-browser.log`. The exact AMD64 image passed all 30 playback, scan, range and health rounds, agent reconnect and WebDAV/FUSE stalled-read recovery. Peak container memory including cache was 441 MiB. Evidence is in `mime-release-amd64-soak.log`. The AMD64 exercise of the native workflow's parity Dockerfile passed against the exact AMD64 archive and local TypeScript reference with the container network disabled. It matched 1,050 HTTP responses and 205 registered API methods, including the long PGS fixture and both database rollback paths. Evidence is in `mime-release-amd64-ci-parity-recipe.log`. The combined local release rehearsal ended with exit code zero and the disposable guest shut down. Hosted native ARM64 and authorized physical and provider staging remain open.
