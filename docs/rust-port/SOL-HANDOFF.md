# Nerdflix · Sol continuation plan

Prepared December 12, 2026. This is the implementation queue for the existing Rust branch. The original server work order is historical context. Keep this snapshot intact and record subsequent results in [progress.md](progress.md).

## Paste this into Sol

> Work in C:\Users\Ivan\.codex\worktrees\59a4\nerdflix on IQx/nerdflix-rust-server. Read docs/rust-port/SOL-HANDOFF.md first and run its preflight. Continue the existing Rust server and shared clients from the files on disk. Preserve every TV feature, the two previews, and all pending edits. Complete the local tasks below in dependency order, testing and recording evidence after each slice. Keep going on independent work if an external check is unavailable. Report real blockers and remaining device checks separately. Do not publish, change the live installation or replace the default release without Ivan's approval.

## S0 · Locate the implementation before editing

| Location at handoff | Meaning |
| --- | --- |
| `C:\Users\Ivan\.codex\worktrees\59a4\nerdflix` | Active working directory. Run commands here unless a step specifies another directory. |
| `IQx/nerdflix-rust-server` | Active branch. Baseline HEAD `d9f379648ffeb01574dcfc2296bcc0d233105beb` includes the server. The follow-up client work was still on disk. |
| `C:\Users\Ivan\Documents\GitHub\nerdflix` | Main checkout at `3b6fd63`. Its original planning files predate the implementation. |
| `.claude/worktrees/nerdflix-rust-port-ca3367` under main | Separate earlier port. Leave it alone. |

Read applicable AGENTS.md instructions and `C:\Users\Ivan\.codex\RTK.md`. The commands below use PowerShell and RTK. Run this in the actual shell doing the work. If a tool starts each command in a new shell, pass the active worktree as its working directory every time.

```powershell
rtk git worktree list
$repo = 'C:\Users\Ivan\.codex\worktrees\59a4\nerdflix'
Set-Location -LiteralPath $repo -ErrorAction Stop
rtk git rev-parse --show-toplevel
rtk git branch --show-current
rtk git log -1 --format="%H %s"
rtk proxy git status --short --untracked-files=all
rtk git diff --stat
rtk git diff --cached --stat
rtk proxy python -c "import pathlib as p,hashlib,re; rows=re.findall(r'^([0-9a-f]{64}) (.+)$',p.Path('docs/rust-port/SOL-HANDOFF.md').read_text(encoding='utf8'),re.M); assert len(rows)==22; print('files checked',len(rows)); [print('MISSING' if not p.Path(f).is_file() else 'CHANGED',f) for h,f in rows if not p.Path(f).is_file() or hashlib.sha256(p.Path(f).read_bytes().replace(b'\r\n',b'\n')).hexdigest()!=h]"
```

The manifest at the end covers **16 modified and six newly created files** before the documentation handoff. A clean comparison prints only `files checked 22`. A newer HEAD is fine if the changes are preserved. Compare any differences with history, current files and progress notes. Preserve newer work. If files are missing, find the original worktree or a checkpoint containing the edits before continuing dependent work. Never reset to the baseline, clean untracked files, stash someone else's edits, switch the main checkout, or start a fresh implementation. A plain Git diff omits untracked files.

Read in order [shared-client behavior](../shared-clients.md), [verification ledger](progress.md), [Rust setup](../../server-rust/README.md), [release checklist](release.md), then [route inventory](routes.csv), [prior tasks](tasks.md) and [decisions](decisions.md). Resolve conflicts against the actual code, current user instructions and newer verified evidence. The analyzer report and task statuses are snapshots.

## Existing environments

| URL | Local container | Data volume |
| --- | --- | --- |
| http://127.0.0.1:8091/ | `nerdflix-rust-shared` with shared UI | `nerdflix-shared-preview-59a4` |
| http://127.0.0.1:8090/ | `nerdflix-rust-library` comparison build | `nerdflix-library-preview-59a4` |

Both use isolated SQLite copies and `nerdflix-media-ro-59a4` mounted read-only at `/media`. The previews do not track source edits automatically. They have no live IPTV credentials. Leave both containers, the sample preview, the NAS and the original installation unchanged. Never reuse their data, ports or credentials in tests. Use generated fixtures, temporary directories, unique image tags and disposable volumes bound to loopback. Keep generated tokens, private paths, account secrets and database contents out of logs and commits. Run destructive or write-path tests only on fixtures.

## Operating loop

1. Read the latest ledger entry. Re-run the last relevant check if resuming. Identify one small behavior, its reference code, callers and tests. Reproduce a gap before rewriting it.
2. Add or port a failing assertion, implement the smallest compatible change and run focused tests. Run the phase checks before moving on. Preserve work unrelated to the slice. Include new files in any authorized checkpoint. Never tag, push or publish as part of this plan.
3. Append a short entry to `progress.md` after each slice. Record task ID, date, base SHA plus pending changes, files, commands, results, environment, unresolved issues and the next concrete action. Use PASS, FAIL or BLOCKED. Identify simulations and skipped checks explicitly.
4. Investigate failures and retry with a narrower fixture. Continue independent tasks when hardware or accounts are unavailable. Do not weaken assertions to make a gate pass. Stop only when no authorized task can advance. Give Ivan a summary of changes, test evidence, artifact paths, open checks and the next safe action.

## S1 · Re-establish the baseline and close server gaps

**Start here after S0.** Check the two implementations of `GET /api/home` and their current clients first. Prior browser and TV results are evidence for a particular build only.

- [ ] Compare `server/src/app.ts`, `server/src/media.ts`, `server-rust/src/catalog.rs` and `web/shared/home.json`. Add HTTP parity coverage for layout, actual response types, visibility across profiles, empty libraries, collections and Continue. Match both API prefixes. Verify the packaged server embeds the same layout that ships under `/web`.
- [ ] Reconcile `routes.csv` and background jobs with current registrations, including HEAD, relay, static files and aliases. For each feature, map TypeScript assertions to a Rust test, HTTP case or documented gap. Extend `server/scripts/rust-parity.ts`, `rust-replay.mjs` and `server-rust/src/tests.rs`. Include status, headers, response bodies, persistent effects, cancellation and restart. Avoid counting route existence as parity.
- [ ] Cover pairing, profiles, restricted libraries, watch history, metadata edits, subtitles, media ranges, HLS seek, audio, offline downloads, TV guide, DVR collisions, podcasts, books, photos, comics, games, uploads, remotes, backups and restore. Prove denied operations leave state unchanged. Preserve separate Rust signature scopes. Verify clients refresh old podcast, photo, comic, ROM, download and trickplay URLs after switching.
- [ ] Exercise realistic concurrent playback and scans with generated media. Test client disconnect, unavailable storage, interrupted recording, restart and stale FFmpeg cleanup. Record startup, peak process-tree memory, CPU, time to first frame, failure counts and evidence that a missing share does not erase the library. Compare to the reference on the same fixture. Keep physical-device and provider validation open when simulated.

**Exit** — every assessed behavior has evidence or an explicit gap, regressions are fixed, SQLite integrity and foreign keys pass, and both directions of rollback work on copies. Keep release blocked on any required unverified behavior.

## S2 · Consolidate client features without reducing TV functionality

- [ ] Use `web/shared/home.json` for row order, labels, preferences and featured candidates. Desktop loads `web/` from `desktop/main.js`. The phone uses `android-mobile/app/src/main/java/com/nerdflix/mobile/MainActivity.kt`. TV uses `android-tv/app/src/main/java/com/nerdflix/tv/`. Inspect `Api.kt`, `HomeLayout.kt`, `HomeScreen.kt`, `Shell.kt`, `Logic.kt`, `Guide.kt`, `PlayerScreen.kt`, `Browser.kt`, `Cast.kt`, `YouTube.kt`, `YouTubeAuth.kt` and `Viz.kt`.
- [ ] Expand `docs/shared-clients.md` to a parity matrix covering each actual TV screen and action. For each, record the web, desktop, phone and TV entry points, behavior, platform exceptions and tests. Prioritize playback and resume, subtitle/audio choices, profile switching, D-pad focus after Back, channel groups and digits, mini-player, album queues, casting, browser, visualizers and YouTube feeds.
- [ ] Preserve current carousels, swipe gestures, Continue dismissal, group zapping, previous-channel shortcut and native TV navigation. Test with missing artwork, fewer than three covers, duplicate titles, no collections, old servers, disabled rows and interrupted fetches. Keep compatible fallback layout in the TV APK. A broken optional row must not prevent Home loading.
- [ ] Move duplicated policy into server responses or shared data and run common fixtures through Kotlin and JS adapters. Keep touch, mouse, keyboard and D-pad behavior native. Add missing desktop and phone features once through the shared interface where possible. Current YouTube links open external feeds. Count integrated account feeds as incomplete until tested with supported provider authorization. Keep credentials on the intended device. Preserve the TV browser and isolate browsing from privileged desktop commands.
- [ ] Extend `server/src/logic/home-layout.test.ts`, `webplayer.test.ts`, `server/scripts/rust-web.mjs` and TV unit tests. Build both Android apps. Exercise real casting, background audio, hardware decoding, remote controls and WebView playback on available devices.

**Exit** — a single layout edit propagates through the server to all updated clients, old clients still work, each TV feature has regression coverage or an explicit device check, and outstanding differences remain visible.

## S3 · Extract reusable Rust code

- [ ] Inventory actual shared callers before extracting anything. Start with endpoint selection from `desktop/ladder.js` and request and response types used by `desktop/agent.js`, `server-rust/src/agents.rs` and `relay.rs`. Port the fixture tests for ordering, timeouts, cancellation and reconnect. Keep SQLite, Axum state and platform UI out of the shared types.
- [ ] Prefer a small shared Rust library used by the server and agent. Add workspace members incrementally for the agent and desktop when they have callers. Preserve `nerdflix-server` as an independently buildable package. Avoid pulling desktop GUI dependencies into headless builds. Keep FFmpeg and other installed media tools as external programs.
- [ ] If introducing a root Cargo workspace, migrate the lockfile, Docker build context, CI, script binary paths and documentation in the same slice. Search for `server-rust/target`, `server-rust/Cargo.lock`, `include_str!` and `NERDFLIX_RUST_BIN`. Verify clean Docker builds including the layout asset and ARM64. A changed target directory can silently execute an old server.
- [ ] Keep Android native. Introduce a native library bridge only for a demonstrated shared requirement with lifecycle, ABI and packaging tests. Do not add Rust bindings just to read JSON.

**Exit** — two real callers use the shared code, existing contracts pass and the server still builds separately on a clean machine.

## S4 · Standalone agent and desktop utilities

1. **Agent.** Port `desktop/agent.js` and `ladder.js` behind the existing outbound protocol. Keep the server compatible with the old agent. Match registration, polling, failover, range reads, folder permissions, stream limits, cancellation, cleanup and reconnect. Test traversal rejection and symlink containment on fixtures. Use a simulated tuner and short synthetic FFmpeg input. Never expose a new inbound listener by default.
2. **Uploads.** Port `desktop/uploader.js` and its callers in `desktop/main.js`. Match library selection, multipart field names, file naming, progress, cancellation, failed transfers and scan timing. Verify file hashes and bounded memory on large synthetic uploads. Retain existing admin restrictions.
3. **Native helpers.** Port connection setup, supported local discovery, `tools.js`, `discs.js`, `ripper.js` and `videorip.js`. Test parser fixtures, paths with spaces, missing helpers, user cancellation and partial-output cleanup. Leave optical verification conditional on actual hardware and authorized test media. Never bundle proprietary helper binaries without authorization.
4. **Reference checks.** Read `desktop/agent.test.js`, `desktop/ladder.test.js` and `desktop/desktop.test.js`. Add equivalent Rust tests and a local end-to-end exchange against the Rust server. Verify standalone start, stop and restart without Electron. No system service installation during unattended development.

**Exit** — headless agent and transfer flows work without Node at runtime and match the supported original flows. Keep the Electron path available as fallback.

## S5 · Tauri desktop migration

- [ ] Add an opt-in Tauri 2 desktop target. Reuse the server-hosted web client. Inventory every window, IPC handler and preload in `desktop/main.js` and `desktop/*preload.js`. Map each to a test or documented replacement before changing packaging.
- [ ] Port setup, offline retry, server switching, dialogs, tray, close-to-tray, quit, playback wake locks, pairing, account persistence, file selection, sharing, uploads, disc prompts, and update checks. Separate local privileged windows from remote pages. Give remote content no general filesystem, command or credential access. Keep user settings recoverable. Test migration with a temporary account and profile.
- [ ] Verify WebView2 playback, codecs, keyboard shortcuts, full screen, external navigation, permissions, sleep and resume. Test installer and uninstaller in an isolated Windows environment. Test update signatures using disposable test keys. Leave production signing, publication and changes to the installed application for explicit authorization.
- [ ] Measure installed size, idle memory and cold start against Electron. Keep the Electron installer operational until replacement acceptance.

**Exit** — launch the packaged app without a Node runtime, complete the desktop checklist, demonstrate rollback and document any remaining OS-specific limitations.

## S6 · Packaging and release readiness

- [ ] Extend `.github/workflows/ci.yml` for new crates, agent exchange, window tests and packaging. Keep Rust Anything and independent stateful checks. Verify the TV job and add a phone build. Check both native and packaged runs.
- [ ] Review `.github/workflows/release.yml`, `docker-compose.yml`, `docker-compose.rust.yml`, `server-rust/Dockerfile`, `docs/release.md` and [the release checklist](release.md). Prepare an independently gated Rust image and desktop artifact path. Verify locally with distinct candidate tags. Keep the current TypeScript default, rollback image and existing distribution channels until migration approval. Avoid triggering tag workflows.
- [ ] Rehearse the exact candidate with disposable data. Record image digest, architecture, schema compatibility, restart and rollback evidence. Validate applicable real hardware, tuner, NAS outage, remote providers and offsite restore only in authorized staging. Never enable tunnels, modify DNS or router settings, or contact real accounts as routine tests.
- [ ] Deliver a cutover proposal with the exact verified images, backup and restore prerequisites, stop criteria, health checks, signed-link refresh, rollback order and open hardware checks. Separate local readiness from hosted CI, device acceptance and production deployment. Do not remove the reference server or Electron to satisfy a dependency count. Node may remain in test and build tooling.

## Verification commands for the current tree

Use Node 22 with SQLite support, stable Rust with rustfmt and Clippy, FFmpeg, FFprobe, JDK 17, Android SDK 36, Chrome and Linux Docker. Use Rust Anything 5.3.1 from a verified installation. Follow the pinned checksum in CI for the Linux artifact. Use a compatible Linux environment for checks missing a Windows binary. Never substitute a passing route count for replay. Run commands one at a time and check each exit code.

```powershell
# Repository root
rtk git diff --check
rtk cargo fmt --manifest-path server-rust/Cargo.toml --check
rtk cargo clippy --locked --manifest-path server-rust/Cargo.toml --all-targets --all-features -- -D warnings
rtk cargo test --locked --manifest-path server-rust/Cargo.toml
rtk cargo build --locked --manifest-path server-rust/Cargo.toml
rtk proxy node --test desktop/agent.test.js desktop/desktop.test.js desktop/ladder.test.js

# From server/
Push-Location -LiteralPath server
rtk proxy npm ci
rtk proxy npx tsc --noEmit
rtk proxy npm test
rtk proxy node --import tsx scripts/rust-parity.ts
Pop-Location

# Repository root. Use a clean shell with no inherited test image overrides.
$env:NERDFLIX_RUST_BIN = (Resolve-Path 'server-rust/target/debug/nerdflix-server.exe').Path
rtk proxy node server/scripts/rust-replay.mjs
$browser = Join-Path $env:TEMP ("nerdflix-browser-" + [guid]::NewGuid())
rtk proxy npm install --ignore-scripts --no-audit --no-fund --prefix $browser playwright-core@1.66.0
$env:NODE_PATH = Join-Path $browser 'node_modules'
$env:NERDFLIX_TEST_WEB = 'only'
rtk proxy node server/scripts/rust-load.mjs
Remove-Item Env:NERDFLIX_TEST_WEB
rtk proxy node server/scripts/rust-load.mjs

# Point ANDROID_HOME to the installed SDK if unset.
if (!$env:ANDROID_HOME) { $env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
Push-Location -LiteralPath android-tv
rtk proxy .\gradlew.bat --console plain :app:testDebugUnitTest :app:assembleDebug
Pop-Location
Push-Location -LiteralPath android-mobile
rtk proxy .\gradlew.bat --console plain :app:testDebugUnitTest :app:assembleDebug
Pop-Location
```

Run the packaged checks in [release.md](release.md) in a separate shell with fresh candidate tags. Include ARM64 build, provider fixtures, Rust Anything replay, FUSE, sustained load and TypeScript rollback. Use the build and test section only. Do not run the production change window. Re-check the server-specific binary paths if S3 changed the workspace. Inspect `git status` including untracked files before reporting completion.

## Handoff manifest

SHA-256 after normalizing CRLF to LF. Paths are relative to the Rust worktree. This is an immutable comparison point for S0. Subsequent implementation changes should appear as differences. Do not regenerate it to hide drift.

```text
46c84e2551980d1fa0c6cf7132c048c090768048103bfa48ec17dc7e3cbe5624 .github/workflows/ci.yml
3e6a9fd9160602580ae9c9f79ffcb26afa207772bf26e8480fda47045c648d6e android-tv/README.md
4cde198a83bc0f5eb704c957baec9f7f29e77c2a29043ad2d2e19268763cc72b android-tv/app/build.gradle.kts
c46578b159b4392c580c0029f9ad5237721b4f0f228218b6f094af644f070196 android-tv/app/src/main/java/com/nerdflix/tv/Api.kt
6d680045f42f25c1f1bce4ae5ce9b61e975e227aa9ee49667edf2bca6397f981 android-tv/app/src/main/java/com/nerdflix/tv/HomeScreen.kt
18c6187cb455c7706b879d580fbe7141c41442fedcca6ca0924389db351b1e15 server-rust/Dockerfile
99c5d955002190def0cc691934ad4ca0dd9b58e46b4228236e5138b012218dab server-rust/src/catalog.rs
b6d36ffaabdba775462c487a640e25fd58631974f1ed5666b2cfca4884e7d3cf server/scripts/rust-web.mjs
334673287e13c35d20d55b892b1462297ac0093493985c642a4b0c0280067aa7 server/src/app.ts
04f5a5564adf253d06ebdef71018a566eb9209c1bfefced20f546aa27d2c4792 server/src/logic/webplayer.test.ts
7f4b7dc95ce38fb7c5659bc3285c51951170368e67cad644b07f322bb7f1b6e9 web/app.css
662795e5e261b65a3777887e290aa27bafe50e56cccd7c51e898db3d2a09b1ee web/app.js
472cd4ab0f6bce96cef51e8c67788fae0c2e4b15bc95e35b9e302ff771e9dc09 web/player.js
eaa6ef705ac9b5f7b55af111928b0d9e0df83415fbc42b9989b94a8d55fc2445 web/sw.js
9deccb795c770ff9dcfdce4acdee215ff591ac3c8d14f2eb074f42c590816e02 web/ui.js
fb30d93cbf070ec56933c3919d6ae010f870cf0cde0dac3d02e3b78d18d4fdcf web/zap.js
435ce09755cbe44a5b5f34e8b8c884c84b3f2d729b265276d4be6d96d8e55a57 android-tv/app/src/main/java/com/nerdflix/tv/HomeLayout.kt
49c6859c231319470e69e54eb258aa12b37d256864936341b5787cd1ec0f67cd android-tv/app/src/test/java/com/nerdflix/tv/HomeLayoutTest.kt
c5c5c15417ecbedf42fe4b820feadedb68e98eaa96859a39050f766d0fd7e866 docs/shared-clients.md
743e9ee6df5d8e845ef45cb19570be4062f9eaa01b04d1030c4eee733a50f813 server/src/logic/home-layout.test.ts
645614196b1abc1b396ece6e465ca13e199ffb6ec42680f5e8dff4ebfd29db3c web/home.js
afd2827326d40004cb23d07cf58be0493820c70ee802694ae662649ce50280b9 web/shared/home.json
```
