# Nerdflix hybrid server implementation plan

December 13, 2026 · Proposed next project after the Rust port and mDNS checkpoint

## Start here, Sol

> Open C:\Users\Ivan\.codex\worktrees\59a4\nerdflix on IQx/nerdflix-rust-server. Read docs/hybrid-server.md. Run H0 before editing. Implement H1–H8 in dependency order, beginning with a working local server on Android TV. Preserve all existing client features, the standalone server, previews and production data. Use shared Rust and Android code. Test each slice and record evidence in docs/hybrid-progress.md. Continue independent local work when a device or provider is unavailable. Report unverified features explicitly. Keep the feature opt-in. Do not publish, deploy, change the default release, expose the user's library on the LAN, or install an APK on a personal device without permission.

### H0 · Verify the checkout and baseline

- Active branch at planning time is `IQx/nerdflix-rust-server`. Commit `125ff47` saved the Rust implementation. Commit `ad5fed6` added mDNS. Newer commits and user edits take precedence. The main checkout under Documents and the earlier Claude port are separate.
- Read applicable repository instructions, `C:\Users\Ivan\.codex\RTK.md`, [shared clients](shared-clients.md), [mDNS](mdns.md), [server setup](../server-rust/README.md), [verification ledger](rust-port/progress.md) and [coverage map](rust-port/coverage.md). The earlier [Sol handoff](rust-port/SOL-HANDOFF.md) describes a previous project. Its file hashes predate subsequent work.
- Keep the original NAS and all existing preview containers, data volumes and read-only media mounts untouched. Ports 8090, 8091 and 8092 are reserved for those previews. Use generated test libraries, disposable databases, random loopback ports and isolated Android application IDs. Never clone private credentials or log tokens, document URIs or signed URLs.
- Run the following from PowerShell. If the directory has moved, use the worktree list. Set the working directory explicitly for each shell. Investigate a failed ancestry check before editing. Do not reset, clean or overwrite another checkout.

```powershell
rtk git worktree list
Set-Location -LiteralPath 'C:\Users\Ivan\.codex\worktrees\59a4\nerdflix' -ErrorAction Stop
rtk git status -sb
rtk git log -3 --oneline
rtk git merge-base --is-ancestor ad5fed6 HEAD
rtk proxy rustup target list --installed
rtk proxy java -version
rtk proxy powershell -NoProfile -Command 'Get-ChildItem "$env:LOCALAPPDATA\Android\Sdk\ndk" -Name; Get-PSDrive C'
```

At planning time this machine had Android NDK 29.0.14206865, SDK 36 and the arm64 Rust Android target. Check free space before starting more build caches or creating emulators. Confirm the device **OS ABI** with `adb shell getprop ro.product.cpu.abilist` on an authorized test device. Some ARM64 chips ship a 32-bit Android OS. Begin with arm64-v8a and an x86_64 emulator. Add armeabi-v7a when required by actual hardware.

## User experience and scope

A living-room TV should play its own USB movies with the NAS offline, serve one of those movies to a paired phone, and play a different title from the NAS. The NAS keeps its own library and continues working independently. No cloud account or public port is necessary.

| Mode | Local host | Remote libraries | Default reachability |
| --- | --- | --- | --- |
| Client | Off | Existing paired servers | Outbound only. Preserve current installations. |
| Server | On | Local management and playback only | This device until LAN sharing is enabled |
| Hybrid | On | This device plus explicitly paired servers | This device until LAN sharing is enabled |

Keep the hosting switch independent of the selected library. In Server or Hybrid mode, add **Settings → Server** with Start, Stop, Enable LAN sharing, friendly name, discovered address and port, Libraries, Pair a device, Connected devices, active streams, free space and diagnostics. On first launch offer **Use existing server** and **Host on this device**. Show an additional **Add server** action once configured. A visible Stop action must work without a network connection.

**First milestone, H1–H4** — one TV hosts a read-only folder, plays locally over loopback, pairs another device over the LAN, and direct-streams with seeking and resume. Keep manual entry and the existing native TV player. Measure sustained operation before promising always-on use.

**Hybrid milestone, H5–H6** — users can switch servers, then optionally browse a combined library. A server going offline affects only its own items. Media stays at the source. A single physical library has one chosen indexing owner unless the user explicitly imports another copy.

**Full-feature milestone, H7–H8** — support more storage providers, media processing, recording and desktop hosting where tested. Show capability-specific limitations. Existing Linux and Unraid servers remain the reference for unattended DVR and heavy workloads.

## Architecture

```text
TV Compose / phone WebView / Tauri
        |               |
 server selector        host settings
        |               |
 per-server sessions    Kotlin foreground service / desktop lifecycle
        |               | JNI on Android
        |               v
        +-----> embedded Rust server <---- paired LAN clients
        |       Axum, Tokio, SQLite, authentication, catalog
        |          |                  |
        |       storage adapter     media adapter
        |       files / SAF / SMB   direct / remux / optional encoder
        |
        +-----> existing paired Nerdflix servers
```

Keep one server implementation. Keep Android lifecycle, permissions, storage grants, hardware codecs and device UI behind adapters. Keep one SQLite database per host on its own private disk. Never share a writable SQLite file between devices. Keep client credentials separate from host administration. No root, Docker or Termux dependency on Android.

## H1 · Extract a restartable Rust host

**Start in** [main.rs](../server-rust/src/main.rs), [http.rs](../server-rust/src/http.rs), [db.rs](../server-rust/src/db.rs), [playback.rs](../server-rust/src/playback.rs), [scanner.rs](../server-rust/src/scanner.rs) and [rust-client](../rust-client/src/lib.rs).

1. Add a library target inside `server-rust` first. Move the module declarations and startup behind a small public API. Keep the CLI, environment parsing, OS signals and `--mdns-only` in the binary. Preserve its Docker entrypoint, environment defaults, routes and CLI output. Keep the existing test module working.
2. Define typed `ServerConfig`, `HostCapabilities`, `ServerHandle` and `ServerStatus`. Inject private data, database, cache, media and web paths, listener settings, feature switches, limits and platform services. Return bound addresses after startup. Never mutate process environment per embedded host.
3. Make `start`, `status`, `stop` and error recovery explicit. Guard shared database paths against double starts. Own all tasks with cancellation and join handles. Today `http::start_background` starts several jobs and returns only the recorder handle. Account for every timer, child process, scan, relay, temporary file and listener. Stop admission, finish or cancel work, withdraw advertisements, flush state, release ports and report stop completion.
4. Add capability checks before invoking helpers. Embedded startup must work with no ffmpeg, ffprobe, rclone, FUSE, optical helpers, tunnels or router mapping. Keep unsupported actions disabled in the UI and guarded in routes. Ensure a missing metadata probe cannot hide otherwise playable media. Keep existing server defaults intact.
5. Add a stable random host identifier in the local settings store and a versioned, additive capability response. Public discovery reveals minimal identification. Return detailed features only after authentication. A host ID identifies a catalog and does not establish trust. Preserve legacy clients and schemas. A fresh independent clone needs a new identity.

**Gate** — run two hosts with separate temp roots in one process. Both can contain media ID 1. Stop and restart each repeatedly, including during a scan and stream. Verify progress survives, listeners close, no scheduler duplicates, and shutdown does not affect the other host. Re-run existing server, parity and rollback suites.

## H2 · Android host and lifecycle

**Start in** [android-shared](../android-shared/src/main/java/com/nerdflix/discovery/Discovery.kt), [TV app](../android-tv/app/build.gradle.kts), [phone app](../android-mobile/app/build.gradle.kts) and [phone playback service](../android-mobile/app/src/main/java/com/nerdflix/mobile/KeepAlive.kt).

1. Add a small `server-android/` Rust cdylib depending on H1. Use a narrow JNI bridge for start, stop, status, storage callbacks and one-time bootstrap. Keep Rust panics and exceptions inside the boundary. One owned runtime per host process. Dispatch blocking operations off Android's main thread. Do not transfer video bytes through JSON or JavaScript.
2. Add shared Kotlin host code and Gradle wiring for both apps. Begin with an opt-in build variant with its own app ID suffix. Package ABI-specific native libraries and versioned web assets from `web/`. Extract static files atomically into an app-private directory or serve packaged assets. Keep client-only builds functional. Verify JNI symbols and 16 KB page-size compatibility for all shipped native dependencies.
3. Keep SQLite, identity and cache in app-private storage. Exclude sensitive identity and device keys from automatic backup. Store client secrets with platform-protected keys. Replace CLI token printing with an app-private bootstrap channel. Local playback uses a scoped device session. Require explicit approval for administrative access. Never put credentials in URLs, logs, mDNS TXT or WebView bridge methods.
4. Implement a dedicated non-exported Android hosting service with visible status and Stop. Begin from user action in Settings. Keep the current phone playback service separate. Validate the applicable [foreground service type](https://developer.android.com/develop/background-work/services/fgs/service-types) and distribution requirements. Review [service time limits](https://developer.android.com/develop/background-work/services/fgs/timeout). Do not treat media playback as authorization for idle hosting. If durable hosting is unavailable, support an explicit foreground-only session and explain its limits.
5. Model Stopped, Starting, Local, LAN, Degraded, Stopping and Failed. Return actionable errors for port conflicts and permission failures. Handle rotation, UI recreation, low memory, process death, reboot, standby and network changes. Start after boot only when supported and requested. Release wake and Wi-Fi locks promptly. A stopped host must stay stopped.

**Gate** — install only on an authorized emulator or test device. Start with networking off. Open local health and a paired local session, stop, restart and force process recreation. Confirm no duplicated host, no external listener by default, no token in logs, and normal client-only mode still works.

## H3 · Read-only media and direct streaming

1. Define storage operations for list, stable item key, metadata, open, seek/read range, capability reporting and cancellation. Keep the existing filesystem adapter. Add Android app-private fixtures, then USB and user-selected folders through the [Storage Access Framework](https://developer.android.com/training/data-storage/shared/documents-files). Some TV builds lack a usable directory picker. Detect it and offer a supported alternate source.
2. Persist the minimal read grant. Store provider and document IDs or opaque keys separately from display names. A content URI is not a filesystem path. Duplicate an OS file descriptor with clear ownership when possible. Handle offset, length, 64-bit sizes, non-seekable providers, permission revocation and cancellation. Never enable rename, upload or delete on read-only sources.
3. Adapt scanner, metadata probes, subtitle lookup, artwork and playback to the storage interface. Use Android metadata extraction or a minimal native probe for initial duration and track details. Support authenticated direct playback with HEAD, Range, 206, 416, seek and resume. Preserve existing URL signing. Avoid copying entire media into cache.
4. Offline USB or unavailable NAS must preserve catalog, artwork, watch history and identity. Mark the source unavailable and retry after reconnect. Never interpret an interrupted scan as an empty library. Keep cache quotas and a low-space stop condition.

**Gate** — stream a generated H.264/AAC MP4 locally without FFmpeg. Verify byte ranges against the fixture, seek beyond 4 GiB using a suitable large test file, disconnect and reconnect storage, revoke access and restart. Source checksums and timestamps must remain unchanged.

## H4 · LAN sharing, pairing and discovery

1. Keep local control on loopback. Require a separate, visible LAN opt-in. Expose only the intended client API and assets on the selected private network. Do not bind a second independent server or start duplicate schedulers. A port conflict must offer a different port. Keep local playback working if LAN setup fails. Never enable public access, UPnP, DNS changes or tunnels automatically.
2. Reuse [mDNS](mdns.md), [the Rust publisher](../rust-client/src/mdns.rs) and [Android discovery](../android-shared/src/main/java/com/nerdflix/discovery/Discovery.kt). Advertise `_nerdflix._tcp.local.` with the actual HTTP port once ready. Pick one publisher per listener. Use a distinct label such as `nerdflix-tv.local` when `nerdflix.local` belongs to the NAS. Verify the actual host name separately from the DNS-SD service name. Android NSD may assign the host name. Show the resolved endpoint or QR code when a custom alias is unavailable.
3. Update advertisements on address changes and withdraw immediately when sharing stops. Filter self-discovery. Keep manual entry and QR pairing available on multicast-restricted networks. Handle [Android local network permission](https://developer.android.com/privacy-and-security/local-network-permission) according to runtime and target SDK.
4. Reuse the existing device-code pairing flow. Add approval, profile choice, expiry and revocation on the hosting TV and phone. Never auto-pair based on a service name, IP address or health response. Keep admin setup local. Use cryptographic host verification for automatic credential reuse across address changes. Require confirmation or re-pairing for unverifiable endpoints. Label plain HTTP as trusted-LAN only. Do not bypass certificate validation.
5. Limit streams and scan concurrency. Begin with one remote direct stream and measure before raising limits. Keep the host responsive to the remote control. Stop accepting LAN clients when sharing is disabled, close existing remote sessions and preserve local browsing.

**Gate** — use a TV host and a second client on an authorized test LAN. Discover a non-default port without typing an IP, approve a restricted profile, stream, seek, revoke and confirm subsequent requests are denied. Test two named servers, name collision, Wi-Fi loss, permission denial and LAN disable. Verify that stopping advertisements also closes LAN access.

## H5 · Hybrid mode and server ownership

**Start in** [TV Api.kt](../android-tv/app/src/main/java/com/nerdflix/tv/Api.kt), [phone MainActivity](../android-mobile/app/src/main/java/com/nerdflix/mobile/MainActivity.kt), [web API](../web/api.js), [web player](../web/player.js) and [Tauri](../desktop-tauri/src/main.rs).

1. Introduce a server registry with durable server ID, display name, local/remote kind, verified endpoints, trust state, profile-scoped credential references, capabilities and availability. Separate host lifecycle from the currently selected library. An alternate address must belong to the same verified server.
2. Migrate existing saved accounts and the current base address to a single legacy server entry once. Preserve profile PINs and existing pairing. Keep a reversible backup of the previous preference format. Never send credentials to a newly discovered server to identify it. Handle old servers without a stable ID as separately paired sources.
3. Use an immutable owner tuple `(serverId, profileId, mediaKind, mediaId)` for every card, playback, download, progress entry and pending write. Extend the TV's existing `PlaybackOwner`. Namespace artwork, favorites, offline files, service worker caches, search history, playlists, book positions and recent navigation. Pin active playback and Cast to their original owner until stopped.
4. Provide **This device**, named remote servers, and **Add server** in the selector. Preserve local playback and hosting when switching sources. Revoke or forget only the selected server. Require confirmation to erase local host data. Stopping the server must never delete data.
5. On phone and desktop, isolate browser origins and use a trusted local host or native session broker for cross-server features. Keep privileged commands unavailable to arbitrary remote pages. Never expose a generic proxy, relax CORS globally or inject another server's token into remote JavaScript.

**Gate** — use two hosts with identical numeric media and profile IDs, different PINs and different titles. Start playback on A, switch to B, update playback, go offline and restart. Only A receives its progress. Credentials and caches stay isolated. A failed remote connection must not interrupt the local server.

## H6 · Optional combined library

- [ ] Build the selector first. Offer **All libraries** only after the H5 ownership tests pass. Compose results per client from independently authenticated sources. Start with Home, search, Continue Watching and source badges. Do not mirror databases or automatically re-share remote content.
- [ ] Query with bounded concurrency, cancellation and per-source timeouts. Render available results immediately. Show which source is unavailable and retry it independently. Clear stale results when changing profiles. Respect the source's own permissions and pair each profile explicitly. Prevent a child profile from inheriting an adult session.
- [ ] Group potential duplicates using reliable media identifiers and episode information. Keep source choices, editions and differing cuts visible. Never merge by title alone or transfer history across servers by default. Play directly from the chosen source. Require confirmation before changing sources mid-playback.
- [ ] Send watchlist, resume, downloads, recordings and edits to the owning server only. Queue only operations with defined conflict behavior. Clear pending work on revocation. Keep server-specific administration and storage management out of the combined view.
- [ ] Keep network requests local to the client or trusted broker. If A and B pair with each other, neither may recursively publish the other's library. No automatic federation, credential delegation, peer database replication or traffic relay.

**Gate** — combine NAS and TV test libraries, including duplicated titles, colliding IDs, an unavailable host and restricted users. Verify playback ownership and absence of recursion. Removing a server removes its visible items without deleting media or changing the other source.

## H7 · Capability expansion and other platforms

| Work package | Implementation | Acceptance |
| --- | --- | --- |
| NAS sources | Add one read-only SMB or WebDAV provider using the H3 interface. Keep credentials in device-protected storage. Avoid Linux FUSE assumptions. | Seek, reconnect, expired credentials and permission changes pass without loss of history. |
| Remux and audio | Add an Android-compatible native media library after license and packaging review. Avoid subprocess assumptions. Keep direct play first. | Test MKV, alternate audio, subtitle tracks, signed segments, cancellation, cache cleanup and corrupted files. |
| Video encoding | Probe [MediaCodec](https://developer.android.com/reference/android/media/MediaCodecList) and perform a short real encode before enabling a profile. Add thermal and free-space limits. | Record codec, resolution, throughput, memory, heat and sustained playback by device. Never promise 4K or multiple streams based on decoder support. |
| Live TV and DVR | Reuse guide, tuner and scheduling logic. Require an explicit writable destination separate from read-only media. Check OS wake and background guarantees. | Recover interrupted captures, handle full storage and conflicts, and test standby on hardware. Prefer an existing paired always-on server when local scheduling cannot be guaranteed. |
| Desktop | Embed H1 in the local Tauri lifecycle using native file access, tray controls and the same registry. Preserve existing agent and uploader roles. | The server survives closing the player when requested and exits cleanly on Quit. The existing Electron fallback still connects. |
| Phone | Reuse the TV host and registry with touch controls and battery-aware start/stop policy. Preserve existing WebView, browser and playback service behavior. | Verify lock screen, foreground notification, Wi-Fi changes, background audio, cast and stop on a physical phone. |

Track each feature in [the client matrix](shared-clients.md). Keep existing YouTube, guide, games, reading, podcast, visualization, Cast, browser, profile and D-pad behavior intact. External helpers, public access and new cloud services are outside the first release. Show unavailable capabilities honestly.

## H8 · Verification, rollout and rollback

Run from the Rust worktree. These are current baseline commands. Add bridge builds, isolated flavor tasks and instrumentation commands as soon as H2 defines them. Keep the old release tasks intact. Run the new tests in CI from a clean checkout including `android-shared/` and `web/shared/`.

```powershell
rtk cargo fmt --manifest-path server-rust/Cargo.toml --check
rtk cargo clippy --locked --manifest-path server-rust/Cargo.toml --all-targets -- -D warnings
rtk cargo test --locked --manifest-path server-rust/Cargo.toml
rtk cargo build --locked --manifest-path server-rust/Cargo.toml
rtk cargo test --locked --manifest-path rust-client/Cargo.toml
rtk cargo test --locked --manifest-path desktop-native/Cargo.toml
rtk cargo test --locked --manifest-path desktop-tauri/Cargo.toml
rtk proxy node --test desktop/agent.test.js desktop/desktop.test.js desktop/ladder.test.js
if (!$env:ANDROID_HOME) { $env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
foreach ($app in 'android-tv','android-mobile') {
    Push-Location -LiteralPath $app
    try {
        rtk proxy .\gradlew.bat --console plain :app:testDebugUnitTest :app:assembleDebug
        if ($LASTEXITCODE -ne 0) { throw "$app verification failed" }
    } finally { Pop-Location }
}
rtk git diff --check
```

1. Re-run [the existing release checks](rust-port/release.md) on disposable data, including Rust Anything replay, browser playback, legacy TypeScript compatibility, Docker builds and SQLite rollback. Update the test matrix for new optional endpoints. Keep normal client-only installations compatible with the current NAS.
2. Rehearse with an emulator and fixtures first. Then use a physical Android TV host, a second client and a test USB drive. Record model, OS, ABI, available RAM/storage, Wi-Fi or Ethernet, codec capabilities and supported folder picker. Capture playback startup, seek, CPU, memory, thermals and drain.
3. Proposed reliability gate for an always-on claim: 24 hours with idle periods and standby, repeated starts and stops, an extended playback session, storage removal, network change and reboot. Verify the stop control, cleanup, no leaked credentials, zero cross-server writes and no missing library after recovery. Record device-specific limitations separately.
4. Release behind an opt-in flag. Roll back by stopping hosting, withdrawing advertisements, disabling the flag and selecting the previous remote server. Preserve the private database and library grants. Test export and restore before any irreversible schema change. Never uninstall a data-bearing app as a rollback shortcut.
5. Report client-only, local hosting, LAN sharing, hybrid switching, merged browsing and advanced capabilities separately. No production release or hardware claim on emulator-only evidence.

### Progress protocol

For each H task, append the date, base commit, pending files, exact tests, outputs summarized without private data, artifact paths, PASS / FAIL / BLOCKED and next action to `docs/hybrid-progress.md`. Re-run the last relevant gate after interruption. Keep device-only blockers separate from code failures. Continue independent work locally. Deliver the APK paths, verified hardware matrix, known gaps, setup steps and rollback instructions.

### Decisions that can wait for device testing

Default to existing client behavior, local-only hosting, read-only media, explicit pairing, one direct stream and independent histories. Collect the actual TV model, Android version, OS ABI, storage source and sleep behavior before choosing encoder targets or promising unattended use. These details do not block the Rust extraction or emulator work.
