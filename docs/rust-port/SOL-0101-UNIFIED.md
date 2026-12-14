# Sol handoff · Home Media Player parity on the shared Nerdflix Rust core

December 13, 2026. This is the active implementation queue. It supersedes older work orders and their testing instructions. The TV reference has already been exercised by Ivan. Spend the work on code.

## Paste into Sol

> Work in C:\Users\Ivan\.codex\worktrees\59a4\nerdflix on IQx/nerdflix-rust-server. Read docs/rust-port/SOL-0101-UNIFIED.md and implement all six slices unattended, starting with the first unfinished item. Use the local Home Media Player commit 40d2594 as read-only feature reference. Implement each shared rule once in Rust and expose it to every relevant client through thin bindings. Preserve Nerdflix identity, TV behavior, existing Rust and hybrid work, other people's edits and production data. Work through the code, commit coherent changes locally and continue independent items when blocked. Follow this document's code-only verification budget. No acceptance cycles, device runs, deployment or publishing. Finish with commits and concrete remaining gaps.

## 0. Locate the two trees once

| Role | Local path | Branch and baseline |
| --- | --- | --- |
| Write here | `C:\Users\Ivan\.codex\worktrees\59a4\nerdflix` | `IQx/nerdflix-rust-server` after `2822e3f917f365f3da76f022f457154c0be1dde1`, plus this plan |
| Read only | `C:\Users\Ivan\Documents\GitHub\homemediaplayer` | `direct-access` at `40d2594f426d3a2d47828f12e16deec679d2a8a6` |
| Leave alone | `C:\Users\Ivan\Documents\GitHub\nerdflix` | Older main checkout |

Set the tool working directory to the write tree for every command. Follow AGENTS.md and RTK.md. In PowerShell use the following once. Keep the variables in scope or repeat their assignments in a fresh shell.

```powershell
$src = 'C:\Users\Ivan\Documents\GitHub\homemediaplayer'
$ref = '40d2594f426d3a2d47828f12e16deec679d2a8a6'
rtk git rev-parse --show-toplevel
rtk git branch --show-current
rtk git merge-base --is-ancestor 2822e3f HEAD
rtk git status --short --branch
rtk git -C $src show -s --oneline $ref
rtk git -C $src diff --name-status 5f3af5a $ref -- android-tv android-mobile desktop web server/src deploy
```

If the checkout moved, find the write branch with `rtk git worktree list`. Require the expected branch and successful ancestry before editing. The reference TV 0.101 commit is local, one ahead of origin/direct-access at preparation time. Read pinned files with e.g. `rtk git -C $src show "${ref}:server/src/app.ts"`. If working files differ, use the pinned version. The two repositories have separate Git histories. The reference's 0.71 commit `5f3af5a` is a reading aid only. Compare the full reference to current target code too. No branch merge, blanket cherry-pick, asset dump, reset, clean, force checkout or copying .git, secrets, dist, app.asar, APKs, installers or private channel lists.

At handoff, `server-android/prepare.ps1` contains another contributor's uncommitted ARMv7 work. Preserve it and any subsequent edits. TV Gradle already includes the third ABI. Leave pre-existing changes unstaged, including that script, and flag any dependency on them for the maintainer. Use explicit paths and partial staging if needed. The code in the target tree takes precedence over historical notes.

## Architecture rule for every slice

**One shared Rust core with thin platform-specific interfaces.** Before implementing a behavior, choose its owner below. Put its rules there once, then wire all consumers in that same slice. Do not finish four independent ports and schedule unification later.

| Owner | Implement here | Boundary |
| --- | --- | --- |
| `library-core/src/` | Pure client models, preference normalization, deterministic filtering, ordering, grouping, selection, playback choices, browser policy and action decisions shared by multiple clients | Portable Rust, no I/O, credentials, database, native UI, Tokio, process or Android dependencies |
| `server-rust/src/` | Authoritative profile access, catalog, live checks, persistence, media resolution, adapters, streams, networking and managed services | Same server code for dedicated and supported embedded hosts. Check capabilities before enabling an external dependency |
| `rust-client/src/` | Reusable native transport and discovery helpers when already applicable | Keep mDNS and sockets out of Wasm. Leave credential storage and origin enforcement in existing adapters |
| `web/` | One web UI for browsers, Windows players and phone WebViews. Render Rust output and forward user events | Use the same route and component for a feature across these hosts. Native bridges supply only unavailable OS operations |
| Android shared, TV, mobile and Tauri | Compose/DOM views, focus, Back, activity lifecycle, Media3, WebView2, file pickers, secure storage, permission prompts and IPC | Only platform-specific code. Keep a single Android adapter in android-shared for both apps |

**Existing integration points.** Start with `library-core/src/lib.rs`, `library-core/wasm/src/lib.rs`, `library-core/jni/src/lib.rs`, `web/library-engine.js`, `web/combined.js`, `desktop-tauri/src/combined.rs`, `desktop-tauri/ui/libraries.js` and the Kotlin adapter under `android-shared/src/main/java/com/nerdflix/`. Read [combined progress](combined-progress.md) and [combined library behavior](../combined-libraries.md) for context only.

- Keep existing v1 combined requests valid. Add typed operations and a versioned Rust dispatcher for new domains as needed. Reuse the three existing wrappers. Keep each wrapper a serializer, dispatcher and error mapper. Prefer a single batch per data change. Never call across JNI or Wasm for every rendered card or playback tick.
- Return stable IDs and decisions. The owning adapter maps them to the original cards, authorized source and player. Maintain source, profile and session generation across async operations. Discard stale responses. No token, file handle, arbitrary executable command or native path in portable requests. Only the owner may write watchlist, history or progress. No cross-server fan-out of writes.
- Server-only behavior stays behind a single API consumed by all clients. For rules also needed offline, use the same portable Rust function. If the server imports the portable crate, update affected Cargo locks and Docker build contexts. Avoid duplicate JS/Kotlin implementations. Preserve existing compatibility fallbacks for older clients. For new features use server-computed decisions where available, or hide the unsupported action with a clear reason.
- Reuse shared navigation, layout and action descriptors where helpful. Preserve TV-specific focus and controls. The same capability must be reachable from each applicable platform. A thin adapter still owns OS behavior such as TV USB access or Windows browser windows.
- Preserve the current Rust branch's combined libraries, isolated sessions, WebAssembly, JNI, mDNS, local host, read-only media support, uploads, disc tools, recordings, guest/kids/PIN restrictions and offline operation. Retain Nerdflix branding, application IDs and update channels. Keep existing default release products. Do not switch to the other project's package IDs, endpoints, signing keys or version numbers.

## 1. Port the server contract and shared profile model

Read reference `server/src/app.ts`, `auth.ts`, `library.ts`, `media.ts`, `openapi.ts` and the relevant handlers below. Implement directly in Rust. Keep `server/src` in Nerdflix as historical reference. New runtime logic goes into Rust. Use the pinned source for payload shape, status, defaults, query fields, role checks, response headers and error handling. Preserve stronger destination restrictions.

The following are the **24 additional method/path pairs**. Paths use the public /api prefix and reference parameter notation. Match current Axum registration style, including braces and any prefix supplied by the router. Preserve existing Nerdflix routes including HEAD, range, signed-file and book routes.

| Count | Methods and public paths | Rust owner |
| --- | --- | --- |
| 2 | GET, PUT `/api/profile/langs` | account and profile preferences |
| 2 | GET, PUT `/api/profile/look` | account and profile preferences |
| 2 | GET, PUT `/api/profile/bookmarks` | account and profile preferences |
| 2 | POST, GET `/api/profile/tv-open` | ephemeral profile message |
| 2 | GET, POST `/api/web/sources` | web video sources |
| 2 | PUT, DELETE `/api/web/sources/:id` | web video sources |
| 1 | POST `/api/web/sources/:id/refresh` | source refresh |
| 2 | GET `/api/web/sources/:id/items`, GET `/api/web/sources/:id/kinds` | catalog and categories |
| 2 | GET `/api/web/search`, GET `/api/web/:id` | search and detail |
| 1 | POST `/api/web/:id/playback` | stream resolution |
| 1 | GET `/api/webart/:file` | artwork |
| 3 | GET, PUT, DELETE `/api/vpn` | VPN configuration |
| 1 | POST `/api/vpn/test` | user-invoked operation only |
| 1 | POST `/api/live/check` | channel health |

1. Wire routes through `server-rust/src/http.rs`, `auth.rs`, `account.rs` and dedicated modules registered in `lib.rs`. Use the existing principal and profile scope. Implement additive, idempotent schema changes in `db.rs` and `schema.sql` where appropriate. Preserve existing settings, catalog IDs, backup compatibility and defaults. No migration on a live database.
2. Keep the reference preference keys and validation. Up to eight lowercase two-letter content languages, deduplicated in order. Support default, OLED and light themes, accent and auto-skip with partial updates. Zoom, thumbnail size and row customization remain local. Store validated HTTP(S) bookmarks per profile. TV-open is an in-memory one-shot per profile, consumed on GET and expiring after 120 seconds. Enforce profile isolation on both ends.
3. Trace where preferences affect the existing home, search, recommendations and playback responses. Implement the same behavior for existing routes, including old-client defaults. Put portable language matching and preference decisions in the core if used locally too. Treat missing optional endpoints on an older server gracefully. Invalidate scoped caches on sign-out and profile/server changes.

## 2. Implement media and network services once

- **Web video.** Read `docs/webvideo.md`, `server/src/webvideo.ts`, the web routes in `app.ts`, `hls.ts` and `media.ts` in the reference. Port catalog tables and indexes, multiple root/section URLs, paged refresh, categories, search, detail, seasons, episodes, artwork caching, server choice and failover, resume offsets, resolution, dubbed audio selection and stream restart. Keep ordinary media IDs separate from web-source identities. Reuse existing Rust playback/session cleanup and authorization. Wire `webvideo.rs` into the same Rust server used by hybrid hosts.
- **Adapter boundary.** Reference adapters are uploaded executable Python programs. Preserve the source protocol through a narrow, explicitly enabled trusted-admin runner with a clear warning. Limit file size, runtime and output. Pass argument arrays, isolate working files, restrict inherited credentials, clean up failed imports and prevent path traversal. Keep playback requests separate from installation privileges. Never run an uploaded adapter during this handoff. Disable unsupported execution on embedded devices while still allowing those clients to use a capable remote server.
- **Live TV.** Compare `live.ts`, `livenet.ts`, `logic/m3u.ts`, `logic/xmltv.ts`, `icy.ts` and current guide handlers with `server-rust/src/live.rs`, `live_transport.rs`, `tv.rs` and `recordings.rs`. Implement channel health, categories, country/language metadata, favorites, recent channels, dead-channel handling and recovery. Preserve EPG, tuner, radio, DVR and local playback. Expose only safe public stream addresses for authorized offline fallback. Never leak private provider URLs, signed secrets or proxy credentials.
- **Connection services.** Port reference `vpn.ts`, `pangolinagent.ts`, `pangolinctl.ts` into Rust services around existing `remote_access.rs`, `network.rs` and live transport. Keep VPN configuration restricted and redacted. Use the configured proxy for designated Live TV requests only, retain direct behavior elsewhere, handle child restart and shutdown. Integrate Newt with existing Pangolin setup and keep compatibility with an external connector without starting duplicates. Do not start connectors or change machine networking during implementation.
- **Player and transcode.** Compare reference `hls.ts`, `media.ts`, `logic/playback.ts` if present, `logic/scrobble.ts` and settings with Rust `playback.rs`, `markers.rs` and `catalog.rs`. Reuse current QSV and VAAPI support. Port relevant Intel rate control, HDR scaling order, remote quality defaults, audio-track selection, direct-play behavior and software fallback. Preserve explicit user overrides. Share audio choice, resume and auto-skip decisions through portable Rust when clients need them.
- Review other changed production handlers including update metadata, agent, direct access, scanning and remote access. Bring over actual functional deltas only. Keep existing Nerdflix addresses and distribution defaults. The route list alone misses changes to existing endpoints.

## 3. Build the shared UI and device contracts

Use reference `web/app.js`, `api.js`, `ui.js`, `player.js`, `app.css`, `index.html`, `local.js`, `local.html`, `hmp-android.js`, manifest and `sw.js`. Merge features into current modules, preserving `library-links.js`, `combined-source.js`, offline assets and the current router. Keep the embedded source closure self-contained for Windows. Do not replace the whole web directory.

1. Expose profile appearance, languages, auto-skip, Browser bookmarks, send-to-TV, Library → Web sources and Live TV → VPN controls. Respect permissions and server capabilities. Preserve existing tabs, artwork, phone navigation and combined library entry points.
2. Add Video → Web browsing, paginated categories, search, details, series and episode navigation, server choice, audio selection and playback. Update player controls, markers, scrub preview and resume. Preserve existing HLS, casting, playback progress and offline paths.
3. Add Live TV filters, category and recent rails, favorite actions, unavailable channel handling, offline banner and retry. Use shared Rust decisions for filtering, sorting and source selection. Keep rendering, key handling and playback in UI code.
4. Implement one local-only library experience for desktop and phone. Use the reference `hmpLocal` contract for folder selection, list, scan, remove and range playback. Keep local-only folders separate from a shared hybrid server. No upload, network publication or opt-in change. Use opaque handles, OS permission checks and explicit user selection. Share metadata grouping, browsing and playback choices. On browsers without native access, offer supported capabilities only.
5. Put common bookmark actions, source selection and portable browser navigation policy in the shared layer. Leave request interception and permission prompts native. Use origin-restricted bridges available only to the trusted application page. Arbitrary websites must never inherit the app's IPC, tokens, file access or host abilities.
6. Update the shell cache version, optional assets and offline dependencies. Retain the existing Wasm loader and browser fallback. The same UI must remain usable with an older remote server or an embedded host missing an optional service.

## 4. Attach Android TV and phone

Reference package roots are `android-tv/app/src/main/java/com/homemedia/tv/` and `android-mobile/app/src/main/java/com/homemedia/mobile/`. Destination roots use `com/nerdflix/tv/` and `com/nerdflix/mobile/`. Keep the target namespaces, update channels, manifests, app links and hostDebug variants.

- **Shared Android first.** Put Android-only reusable code in `android-shared/src/main/java/com/nerdflix/`. Reuse the existing JNI library, source sessions, request limits, cancellation and profile guards. Share folder grants, browser settings, download handling and lifecycle helpers as practical. The server JNI library remains opt-in. A normal client must work without starting a host.
- **TV Settings and Device.** Adapt `Settings.kt`, `Device.kt`, `Api.kt`, `Shell.kt`, `MainActivity.kt`, `HomeScreen.kt`, `Update.kt` and resources. Restore avatar settings, content languages, accent, theme, auto-skip, bookmarks, server change, version and update UI. Support offline video, audio and photos on device/USB with optional TMDB poster lookup. Preserve existing hybrid sources and combined mode.
- **TV media.** Adapt `Web.kt`, `Guide.kt`, `Lists.kt`, `Logic.kt`, `PlayerScreen.kt` and related components. Restore Video → Web, dubbed track picker, rail/filter presentation, long-OK favorite, recent channels, server-down public stream continuation, correct direct-play track, icon controls, markers and enlarged scrub preview. Bind Compose to the shared view state. Keep Media3, current source identity, recordings and picture controls.
- **TV navigation and browser.** Compare `Browser.kt`, `Shield.kt`, `PairScreen.kt`, `Ui.kt` and key handling. Preserve D-pad focus and Back restoration, numeric PIN entry, offline retry and existing combined source dialogs. Restore bookmarks, phone-provided links, per-site settings, ad and redirect controls, downloads and supported protected playback via the platform DRM implementation.
- **Phone 0.8.** Adapt reference `Local.kt`, `Shield.kt`, `MainActivity.kt`, manifest, resources and bridge setup. Provide the shared web UI with persisted folder grants, scoped streaming with Range, fullscreen, permission handling and isolated browser controls. Preserve `PhoneLibraries.kt`, local host entry points, Watchlist actions, background behavior and pairing. Keep TV-specific screens on TV. Surface their equivalent actions through shared web or Android controls where applicable.

## 5. Attach Windows and retain desktop compatibility

Read reference `desktop/locallib.js`, `main.js`, `preload.js`, `adblock.js`, `browser.html`, `browser-preload.js`, `browser/Program.cs`, `agent.js`, `setup.html`, `offline.html` and packaging changes. Windows Tauri is the primary Rust implementation. The existing Electron distribution still needs access to shared features.

- Implement reusable Windows filesystem, folder indexing and scoped range-serving logic in Rust. Reuse `desktop-tauri/src/local_host.rs`, `main.rs`, `sharing.rs`, `server_registry.rs`, `updates.rs` and `desktop-native/` where appropriate. Keep local-only handles separate from LAN hosting. Expose the shared web contract through narrowly scoped commands with explicit capability and origin checks.
- Add an isolated WebView2 browser using the existing runtime where supported. Reuse reference behavior for bookmarks, open-on-TV, ad and redirect filtering, fullscreen, protected playback and denied camera/microphone requests. Preserve trusted setup and player isolation. Do not grant outside pages Tauri capability access. Keep DRM dependent on supported platform components.
- Port relevant rejected-key messages, endpoint failover, agent and offline improvements. Keep existing tray, pairing, disc ripping, uploads, combined view and multi-server isolation.
- Keep Electron as a thin compatibility shell over the same web UI and existing Rust native helper where feasible. Package required web resources and native entry points. Avoid a second JS catalog or policy engine and an extra C# application if WebView2 already covers the feature. Preserve the installed-product update path and report any unavoidable platform limitation.

## 6. Connect builds and stop

- When core exports change, update portable wrappers, regenerate checked-in Wasm via `library-core/wasm/build.ps1` using the pinned toolchain, and keep the generated JS and binary together. Include them in web, desktop and embedded assets. Keep `desktop-tauri/build.rs` copying the shared view from its authoritative web source.
- Use `library-core/jni/prepare.ps1` for ordinary Android client libraries. Fix the Android job in `.github/workflows/release.yml` by reusing the existing `.github/workflows/ci.yml` NDK and Rust target preparation in that job before either Gradle release build. Include ARM64, ARMv7 and x86-64 client libraries. Prevent release jobs silently omitting JNI. Preserve signing configuration and triggers. Do not trigger a release.
- Separate host web staging from server JNI compilation if necessary. Ensure `server-android/prepare.ps1` or a shared asset task stages the current full web tree including combined modules, local UI and Wasm before packaging hostDebug. Respect the existing ARMv7 edit, ABI filters and 16 KiB alignment. Update only generated staging areas, never existing user previews. Keep unsupported ABIs out of host packages.
- Compare reference `server/Dockerfile`, Compose, `.env.example`, `deploy/` and workflow changes. Integrate the required runtime dependencies in `server-rust/Dockerfile` and opt-in Rust Compose paths, including supported Intel drivers on amd64, Python adapter runtime, Newt and wireproxy. Handle architecture-specific dependencies, use pinned compatible artifacts and preserve ARM builds. Keep existing mDNS, direct access, local/remote configuration, volume paths and secrets handling. No production configuration changes.
- Finish with a compact code map in `docs/rust-port/0101-progress.md`. For each slice list shared Rust owner, relevant client entry points, commit and any missing dependency. Preserve a clear distinction between implemented, partial and unavailable. This is a resume aid, not a separate documentation project.

## Code-only working rules

1. Begin implementing after the short preflight. No second planning or analyzer pass. Use existing source as the specification. Read existing tests only if a behavior is unclear. Do not add test suites, acceptance scripts, recorded replay, screenshots, benchmarks, emulators, APK installs, browser or TV runs, smoke tests or soak tests. Do not run previous handoffs.
2. Prefer normal IDE/compiler diagnostics. Generate required bindings and assets once. If necessary for a changed interface, run one narrow compile or syntax check on that affected target. No full build matrix, release builds, acceptance gates or repeated checks. Fix concrete compile errors in code. If a toolchain is absent, record it and continue other code immediately.
3. Commit coherent slices locally with explicit paths. Keep a brief resume line after each slice. Use `rtk git diff --cached --check` for staged edits and `rtk git status --short --branch` at the end. Never stage others' work, publish, install system tools, change running services, access live data or replace installed builds.
4. Stop after the code and packaging edits. Report commits, actual coverage, missing dependencies and any unimplemented features honestly. The user's prior TV testing applies to the reference application. Do not claim the new Rust integration was device-tested.
