# Nerdflix hybrid server implementation plan

December 13, 2026 · Proposed next project after the Rust port and mDNS checkpoint

## Start here, Sol

> Open C:\Users\Ivan\.codex\worktrees\59a4\nerdflix on IQx/nerdflix-rust-server. Read docs/hybrid-server.md. Run H0 before editing. Implement H1–H8 in dependency order, beginning with a working local server on Android TV. Preserve all existing client features, the standalone server, previews and production data. Use shared Rust and Android code. Follow the bounded checks below. After H8, report once and stop. Continue independent local work when a device or provider is unavailable. Report unverified features explicitly. Keep the feature opt-in. Do not publish, deploy, change the default release, expose the user's library on the LAN, or install an APK on a personal device without permission.

### Acceptance budget for the entire handoff

- H0 is a one-time checkout check. For H1–H7 run **one focused check per phase**, once after implementation. A build can serve as that check. Reuse a result that already covers the phase. H8 is a summary only.
- **Stop on pass.** On failure, inspect the error, make one targeted fix and retry only that check once. No retry without a change. A second failure is FAIL. A missing device, provider or tool is BLOCKED. Record it, skip dependent work and continue independent implementation.
- Allow at most five minutes per check including setup and retries. Limit all acceptance work combined to 20 minutes. When time expires, stop testing and mark remaining checks DEFERRED. These limits persist across context resets. Never split a phase into more acceptance tasks to reset the budget.
- Skip full suites, replay or parity campaigns, soak tests, benchmarks, device matrices, release rehearsals and repeated builds. Linked release checklists are background reading. Only a separate user request starts release validation.
- Log one line per phase in `docs/hybrid-progress.md` with phase, result, attempt count, elapsed time and any blocker. On resume, read the log and continue from the first unfinished implementation step. Do not repeat completed checks or reopen failed checks.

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

**First milestone, H1–H4** — one TV hosts a read-only folder, plays locally over loopback, pairs another device over the LAN, and direct-streams with seeking and resume. Keep manual entry and the existing native TV player. Leave always-on reliability unverified.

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

**One check** — start and stop one temporary Rust host and confirm its port closes.

## H2 · Android host and lifecycle

**Start in** [android-shared](../android-shared/src/main/java/com/nerdflix/discovery/Discovery.kt), [TV app](../android-tv/app/build.gradle.kts), [phone app](../android-mobile/app/build.gradle.kts) and [phone playback service](../android-mobile/app/src/main/java/com/nerdflix/mobile/KeepAlive.kt).

1. Add a small `server-android/` Rust cdylib depending on H1. Use a narrow JNI bridge for start, stop, status, storage callbacks and one-time bootstrap. Keep Rust panics and exceptions inside the boundary. One owned runtime per host process. Dispatch blocking operations off Android's main thread. Do not transfer video bytes through JSON or JavaScript.
2. Add shared Kotlin host code and Gradle wiring for both apps. Begin with an opt-in build variant with its own app ID suffix. Package ABI-specific native libraries and versioned web assets from `web/`. Extract static files atomically into an app-private directory or serve packaged assets. Keep client-only builds functional. Keep JNI symbols and 16 KB page-size compatibility in the release requirements.
3. Keep SQLite, identity and cache in app-private storage. Exclude sensitive identity and device keys from automatic backup. Store client secrets with platform-protected keys. Replace CLI token printing with an app-private bootstrap channel. Local playback uses a scoped device session. Require explicit approval for administrative access. Never put credentials in URLs, logs, mDNS TXT or WebView bridge methods.
4. Implement a dedicated non-exported Android hosting service with visible status and Stop. Begin from user action in Settings. Keep the current phone playback service separate. Validate the applicable [foreground service type](https://developer.android.com/develop/background-work/services/fgs/service-types) and distribution requirements. Review [service time limits](https://developer.android.com/develop/background-work/services/fgs/timeout). Do not treat media playback as authorization for idle hosting. If durable hosting is unavailable, support an explicit foreground-only session and explain its limits.
5. Model Stopped, Starting, Local, LAN, Degraded, Stopping and Failed. Return actionable errors for port conflicts and permission failures. Handle rotation, UI recreation, low memory, process death, reboot, standby and network changes. Start after boot only when supported and requested. Release wake and Wi-Fi locks promptly. A stopped host must stay stopped.

**One check** — build the opt-in Android TV debug APK once with the native library included.

## H3 · Read-only media and direct streaming

1. Define storage operations for list, stable item key, metadata, open, seek/read range, capability reporting and cancellation. Keep the existing filesystem adapter. Add Android app-private fixtures, then USB and user-selected folders through the [Storage Access Framework](https://developer.android.com/training/data-storage/shared/documents-files). Some TV builds lack a usable directory picker. Detect it and offer a supported alternate source.
2. Persist the minimal read grant. Store provider and document IDs or opaque keys separately from display names. A content URI is not a filesystem path. Duplicate an OS file descriptor with clear ownership when possible. Handle offset, length, 64-bit sizes, non-seekable providers, permission revocation and cancellation. Never enable rename, upload or delete on read-only sources.
3. Adapt scanner, metadata probes, subtitle lookup, artwork and playback to the storage interface. Use Android metadata extraction or a minimal native probe for initial duration and track details. Support authenticated direct playback with HEAD, Range, 206, 416, seek and resume. Preserve existing URL signing. Avoid copying entire media into cache.
4. Offline USB or unavailable NAS must preserve catalog, artwork, watch history and identity. Mark the source unavailable and retry after reconnect. Never interpret an interrupted scan as an empty library. Keep cache quotas and a low-space stop condition.

**One check** — read one byte range from a small generated MP4 and compare it with the fixture.

## H4 · LAN sharing, pairing and discovery

1. Keep local control on loopback. Require a separate, visible LAN opt-in. Expose only the intended client API and assets on the selected private network. Do not bind a second independent server or start duplicate schedulers. A port conflict must offer a different port. Keep local playback working if LAN setup fails. Never enable public access, UPnP, DNS changes or tunnels automatically.
2. Reuse [mDNS](mdns.md), [the Rust publisher](../rust-client/src/mdns.rs) and [Android discovery](../android-shared/src/main/java/com/nerdflix/discovery/Discovery.kt). Advertise `_nerdflix._tcp.local.` with the actual HTTP port once ready. Pick one publisher per listener. Use a distinct label such as `nerdflix-tv.local` when `nerdflix.local` belongs to the NAS. Verify the actual host name separately from the DNS-SD service name. Android NSD may assign the host name. Show the resolved endpoint or QR code when a custom alias is unavailable.
3. Update advertisements on address changes and withdraw immediately when sharing stops. Filter self-discovery. Keep manual entry and QR pairing available on multicast-restricted networks. Handle [Android local network permission](https://developer.android.com/privacy-and-security/local-network-permission) according to runtime and target SDK.
4. Reuse the existing device-code pairing flow. Add approval, profile choice, expiry and revocation on the hosting TV and phone. Never auto-pair based on a service name, IP address or health response. Keep admin setup local. Use cryptographic host verification for automatic credential reuse across address changes. Require confirmation or re-pairing for unverifiable endpoints. Label plain HTTP as trusted-LAN only. Do not bypass certificate validation.
5. Limit streams and scan concurrency. Begin with one remote direct stream and measure before raising limits. Keep the host responsive to the remote control. Stop accepting LAN clients when sharing is disabled, close existing remote sessions and preserve local browsing.

**One check** — use a local fixture to check that disabling LAN sharing removes its advertisement and stops remote access.

## H5 · Hybrid mode and server ownership

**Start in** [TV Api.kt](../android-tv/app/src/main/java/com/nerdflix/tv/Api.kt), [phone MainActivity](../android-mobile/app/src/main/java/com/nerdflix/mobile/MainActivity.kt), [web API](../web/api.js), [web player](../web/player.js) and [Tauri](../desktop-tauri/src/main.rs).

1. Introduce a server registry with durable server ID, display name, local/remote kind, verified endpoints, trust state, profile-scoped credential references, capabilities and availability. Separate host lifecycle from the currently selected library. An alternate address must belong to the same verified server.
2. Migrate existing saved accounts and the current base address to a single legacy server entry once. Preserve profile PINs and existing pairing. Keep a reversible backup of the previous preference format. Never send credentials to a newly discovered server to identify it. Handle old servers without a stable ID as separately paired sources.
3. Use an immutable owner tuple `(serverId, profileId, mediaKind, mediaId)` for every card, playback, download, progress entry and pending write. Extend the TV's existing `PlaybackOwner`. Namespace artwork, favorites, offline files, service worker caches, search history, playlists, book positions and recent navigation. Pin active playback and Cast to their original owner until stopped.
4. Provide **This device**, named remote servers, and **Add server** in the selector. Preserve local playback and hosting when switching sources. Revoke or forget only the selected server. Require confirmation to erase local host data. Stopping the server must never delete data.
5. On phone and desktop, isolate browser origins and use a trusted local host or native session broker for cross-server features. Keep privileged commands unavailable to arbitrary remote pages. Never expose a generic proxy, relax CORS globally or inject another server's token into remote JavaScript.

**One check** — use two fixture servers with the same media ID. After switching to B, confirm that progress for playback started on A goes only to A.

## H6 · Optional combined library

- [ ] Build the selector first. Offer **All libraries** only after the H5 ownership tests pass. Compose results per client from independently authenticated sources. Start with Home, search, Continue Watching and source badges. Do not mirror databases or automatically re-share remote content.
- [ ] Query with bounded concurrency, cancellation and per-source timeouts. Render available results immediately. Show which source is unavailable and retry it independently. Clear stale results when changing profiles. Respect the source's own permissions and pair each profile explicitly. Prevent a child profile from inheriting an adult session.
- [ ] Group potential duplicates using reliable media identifiers and episode information. Keep source choices, editions and differing cuts visible. Never merge by title alone or transfer history across servers by default. Play directly from the chosen source. Require confirmation before changing sources mid-playback.
- [ ] Send watchlist, resume, downloads, recordings and edits to the owning server only. Queue only operations with defined conflict behavior. Clear pending work on revocation. Keep server-specific administration and storage management out of the combined view.
- [ ] Keep network requests local to the client or trusted broker. If A and B pair with each other, neither may recursively publish the other's library. No automatic federation, credential delegation, peer database replication or traffic relay.

**One check** — take one fixture source offline and confirm the other source still appears in the combined view.

## H7 · Capability expansion and other platforms

| Work package | Implementation |
| --- | --- |
| NAS sources | Add one read-only SMB or WebDAV provider using the H3 interface. Keep credentials in device-protected storage. Avoid Linux FUSE assumptions. |
| Remux and audio | Add an Android-compatible native media library after license and packaging review. Avoid subprocess assumptions. Keep direct play first. |
| Video encoding | Probe [MediaCodec](https://developer.android.com/reference/android/media/MediaCodecList) and perform a short real encode before enabling a profile. Add thermal and free-space limits. |
| Live TV and DVR | Reuse guide, tuner and scheduling logic. Require an explicit writable destination separate from read-only media. Check OS wake and background guarantees. |
| Desktop | Embed H1 in the local Tauri lifecycle using native file access, tray controls and the same registry. Preserve existing agent and uploader roles. |
| Phone | Reuse the TV host and registry with touch controls and battery-aware start/stop policy. Preserve existing WebView, browser and playback service behavior. |

**One check for all of H7** — use one capability fixture to confirm an unsupported feature stays disabled. List unverified integrations in the final report. Do not run a separate acceptance cycle per platform or feature.

Track each feature in [the client matrix](shared-clients.md). Keep existing YouTube, guide, games, reading, podcast, visualization, Cast, browser, profile and D-pad behavior intact. External helpers, public access and new cloud services are outside the first release. Show unavailable capabilities honestly.

## H8 · Report once and stop

Use the results already recorded. No additional builds, test runs or release checks. Summarize what was implemented, what passed, and what failed, was blocked or remains unverified. Include existing artifact paths if available. Keep the report under ten lines. End the task even if external acceptance is pending.

Keep the feature opt-in. Document rollback by stopping hosting, withdrawing advertisements, disabling the flag and selecting the previous remote server. Preserve the private database and library grants. Do not uninstall a data-bearing app or perform a live rollback.

### Decisions that can wait for device testing

Default to existing client behavior, local-only hosting, read-only media, explicit pairing, one direct stream and independent histories. Collect the actual TV model, Android version, OS ABI, storage source and sleep behavior before choosing encoder targets or promising unattended use. These details do not block the Rust extraction or emulator work.

### Opt-in developer builds and rollback

Use JDK 17, Android SDK 36 and NDK 29.0.14206865. On Windows, set `ANDROID_HOME` to the SDK directory in the Gradle process, for example `$env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android/Sdk'`. In PowerShell 7 from the worktree root, stage the native host library with `./server-android/prepare.ps1 -Abi arm64-v8a`. Repeat with `-Abi x86_64` for an emulator or `-Abi armeabi-v7a` for 32-bit ARM TVs. Stage the shared client libraries with `./library-core/jni/prepare.ps1`. From either Android app directory, run `./gradlew.bat :app:assembleHostDebug`. Gradle packages the current web tree and computes its content hash for the embedded host. Each app includes its supported ABIs with staged host libraries. The host variant has a separate `.host` application ID. Hosting starts in Server settings, runs while Nerdflix is visible and begins on loopback. The host checks for low battery while unplugged at startup and every 30 seconds while running. After a low-battery stop, plug in or charge the device before starting again. Adding a WebDAV folder requires a private IPv4 endpoint. The Android host remembers each successful WebDAV configuration in encrypted, app-private storage.

The Windows Tauri host uses the optional `hybrid-host` feature and `desktop-tauri/tauri.hybrid.conf.json`. Set `NERDFLIX_HYBRID_WEB` to the local `web` directory when running that configuration. Use This device in the connection window to open the saved library or choose its first folder. The tray can choose a different read-only folder after stopping the host. Use Add read-only WebDAV library in the connection window to save a private IPv4 NAS source. Windows protects the saved folder and source credentials with DPAPI. Stop local host is available from both places. The isolated Windows configuration passed a compile check with `TAURI_CONFIG` set to the contents of the hybrid config and `cargo check --locked --features hybrid-host`. The executable launched with a disposable profile and opened its native read-only folder picker. The full picker and WebDAV setup flows remain unverified.

The Android host can export a granted single-video document with at most one audio track to H.264/AAC MP4 after its encoder probe succeeds. The export is time-bounded and writes to private cache storage. It uses AndroidX Media3 Transformer 1.8.0, packaged in the Android host builds. [Media3 license](https://github.com/androidx/media/blob/1.8.0/LICENSE) · [Transformer guide](https://developer.android.com/media/media3/transformer/getting-started)

Embedded DVR is opt-in. On Android, select the separate app-private recording folder in Server settings before starting the host. On Windows, choose a writable recording folder under Local recordings before opening This device. Import an HDHomeRun tuner and its guide from the same setup controls. The scheduler captures direct MPEG transport streams and shares the existing tuner reservations and guide rules. Keep Nerdflix visible on Android and keep the Windows host running and awake during recordings. The embedded host schedules no OS wake events. [Android background execution limits](https://developer.android.com/about/versions/oreo/background)

Windows uses the system media codecs to prepare a temporary H.264/AAC MP4 when the browser needs a different format for a saved DVR recording. The embedded server serves that copy through its signed byte-range endpoint, and leaves the MPEG-TS recording available for direct play. Preparation has a 24-second limit and a 512 MiB output limit. Longer recordings that exceed either limit still need a player that accepts the original format. [Windows media conversion API](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/transcode-media-files)

Android TV and compatible browsers can request a signed MPEG-TS stream from the embedded host. The live connection shares the tuner limit with DVR and releases its slot when the player disconnects. The web player and guide preview use the bundled mpegts.js 1.8.2 to repackage compatible tracks for Media Source Extensions. The package and its dependencies ship with their license notices in `web/vendor/mpegts.js.LICENSE.txt`. Streams whose codecs the browser cannot decode still require a server with live transcoding. [mpegts.js live playback documentation](https://github.com/xqq/mpegts.js/blob/master/docs/livestream.md)

Open the browser library online once to verify the download profile before offline use. Downloads are available to that profile on the same browser origin. Older downloads used a shared key for paired devices and lacked verified ownership. Their data stays in browser storage, and titles need to be saved again under the verified profile.

The isolated Windows hybrid app lists named remote libraries under **Switch server**. Switching retains the previous player's window and its session. **Forget library** closes that player and removes its local registry entry. Adding the same address again opens a fresh WebView2 data directory and requires signing in. Existing addresses retain their previous browser data when the registry is first created.

In the phone host app, open and pair an unlocked adult device profile on each library, then use **Libraries → All libraries** to choose those profiles. The native view loads Home, search and Watchlist from each selected source and can retry one source independently. Selecting a video opens its details on the owning server in the browser session with the same paired credential. The phone's combined view currently requires unlocked device profiles.

To roll back, disable LAN sharing, stop hosting, select the previous remote library, and return to a client-only build or disable the desktop host feature. Keep the data-bearing application, private database and media grants on the device. This handoff did not change a production or preview environment. See the [phase ledger](hybrid-progress.md) for the check outcomes.
