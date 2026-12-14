# Sol handoff for shared Rust library logic

Prepared December 13, 2026. Baseline `22ad971` on `IQx/nerdflix-rust-server`. The combined views already exist. This is the next implementation queue. Older handoffs and their acceptance lists are historical.

## Start Sol with this prompt

> Work in C:\Users\Ivan\.codex\worktrees\59a4\nerdflix on IQx/nerdflix-rust-server. Read docs/rust-port/SOL-COMBINED-CLIENTS.md and execute all phases in order, starting at the first unfinished step. Implement the code, preserve TV features and existing edits, use the bounded checks below, and commit each working phase locally. Continue independent work when a toolchain is unavailable. Record any unverified platform explicitly. Leave production, real media, saved sessions, existing previews and release defaults untouched. No publishing or deployment.

## Preflight and resume

The default Documents checkout is on main. Set the command working directory to the worktree above. Follow AGENTS.md and the RTK instructions. Run once.

```powershell
rtk git rev-parse --show-toplevel
rtk git branch --show-current
rtk git merge-base --is-ancestor 22ad971 HEAD
rtk git status --short --branch
rtk git log -4 --oneline
rtk rustup target list --installed
```

The ancestry command must exit 0. If the path moved, locate the branch with `rtk git worktree list`. Never reset, clean, switch the user's main checkout or recreate work from the baseline. Inspect later commits, local diffs and `docs/rust-port/combined-progress.md` if present. Create that progress file at the first checkpoint. Record phase, files, actual checks, gaps and next step in a few lines. Stage only your changes.

Read [existing behavior](../combined-libraries.md), [shared clients](../shared-clients.md) and the last combined-client entries in [hybrid progress](../hybrid-progress.md). Use the files on disk as authority.

## Target and boundaries

One deterministic Rust implementation should decide which items group together, how results are ordered and filtered, which variant owns an action and how a refreshed playback state updates the view. Keep platform networking, authentication, persistence, rendering, focus and playback in their existing adapters.

| Surface | Start here | Integration |
| --- | --- | --- |
| Browser | `web/combined.js`, `combined-source.js`, `library-links.js`, `app.js`, `sw.js` | Same-origin Wasm module in the main tab |
| Windows hybrid | `desktop-tauri/ui/libraries.js`, `src/combined.rs`, `build.rs`, `capabilities/setup.json` under that project | Native Rust via a setup-only Tauri command, shared JS renderer |
| Android shared | `android-shared/src/main/java/com/nerdflix/CombinedSources.kt` and `CombinedRequests.kt` | Small client JNI library shared by both apps |
| TV | `android-tv/app/src/main/java/com/nerdflix/tv/CombinedLibrary.kt`, `CombinedWatchlist.kt` | Preserve Compose, D-pad, source picker, retry, profile rules and Media3 |
| Phone | `android-mobile/app/src/main/java/com/nerdflix/mobile/PhoneLibraries.kt` | Preserve native picker and owner WebView, add missing Watchlist actions |
| Server contract | `server-rust/src/catalog.rs`, `account.rs`, `web/shared/home.json` | Existing APIs and profile-filtered results stay authoritative |

Keep credentials, URLs, file paths and arbitrary HTTP commands out of the Rust data contract. Preserve adult/PIN restrictions, explicit browser approval, per-origin tokens, local host opt-in, signed-in source selection and cancellation. Do not introduce a central proxy, shared database, background polling or automatic cross-server writes. Preserve single-server routes, offline downloads, TV tuner, recordings, music, books and other existing features.

## Phase 1 — Extract the shared rules

1. Add a standalone `library-core/` Rust crate with a lockfile, serde and serde_json. Keep it independent from `rust-client`, which currently pulls in Tokio and mDNS, and from both servers. Use a normal Rust library for native callers and thin separate Wasm and JNI wrappers. Avoid reshaping unrelated Cargo projects.
2. Build one versioned batch contract. Use opaque string IDs to preserve Android Long values across JS. One request contains a view generation, mode, ordered sources, requested section and normalized item descriptors. Each source carries a stable server ID, profile ID and opaque session generation. Each item has a type, media ID or show key, optional positive TMDB ID, season, episode, watchlist and progress. Keep artwork and full cards in the caller. Return ordered groups of source/item references, selected reference and display state. Validate references against the current snapshot before use. Reject unknown versions, invalid IDs, malformed inputs and stale generations without panicking.
3. Port `groupTitles` and `combinedMediaKey`. Group movies by positive TMDB ID and episodes by positive series TMDB ID plus season and episode, including season zero. Otherwise scope by source, profile, type and ID or show key. Never merge by title, bare ID or artwork. Deduplicate exact repeats within a section. Keep separate copies and resolutions selectable. Preserve input source order then server result order even when requests finish out of order. Keep an existing selection if it still exists. Never silently redirect an action when a selected copy disappears.
4. Share Home, Continue watching, Search and Watchlist assembly. Preserve supported show and track destinations and platform row limits. Trim search input, enforce the existing 200-character limit, treat blank as Home and encode once in the transport. Keep server ranking, aliases and parental filtering. Preserve any existing local filters. Skip unavailable sources, show partial results promptly and retry only the failed source. Ignore late responses from old searches or profiles.
5. Model Watchlist changes as a selected reference plus desired boolean. Resolve against the current session before dispatch. Only update matching cards for that owner after success. On removal keep other saved copies visible. Show an error on failure and keep previous state. Disable duplicate taps while pending. Never broadcast a change.
6. Create a small golden JSON fixture in `test-fixtures/hybrid/` shared by the core and adapters. Cover equal numeric IDs with different TMDB IDs, a real duplicate with two variants, incomplete episode metadata, source order, offline recovery, stale profiles, malformed IDs and a Beta-only toggle. Use synthetic sessions exclusively.

**Check once** — `rtk cargo test --locked --manifest-path library-core/Cargo.toml` after generating the lockfile. Include Phase 3 progress rules here if already implemented. Commit the core and fixture.

## Phase 2 — Wire the clients

### 2A. Browser and Windows

1. Add an injectable batch function to `combinedView`. Keep a single implementation of card rendering, keyboard search, source chips and selection. Map returned references back to original local cards. Guard asynchronous rendering with monotonically increasing generations and disposal checks. Keep the previously selected variant through refreshes and Watchlist changes.
2. Add a thin Wasm wrapper targeting `wasm32-unknown-unknown`. Use a pinned matching wasm-bindgen CLI and crate, web target, local generated JS and Wasm assets and a reproducible build command. Load lazily on the combined route. Handle incorrect Wasm MIME via byte loading. No external CDN. Make packaged files available in clean builds, including both server Docker images and Android host assets. Inspect `server-android/prepare.ps1`, `web/sw.js`, CI and release packaging. Version caches, keep optional files from breaking service worker installation and make generation reproducible from a clean checkout. Keep the current JS path as an explicit compatibility fallback when Wasm is unavailable. Surface which engine ran in test diagnostics.
3. Add the native core dependency in `desktop-tauri/Cargo.toml` and refresh its lockfile. Register the pure batch command in `src/main.rs`, `build.rs` and the local setup capability. Apply the same hybrid and local-document checks as `combined_library`. Invoke from `ui/libraries.js`. Keep the separate player command for authenticated operations. Edit shared files in `web/` because build.rs copies them into the setup bundle. Avoid static imports of browser-only glue from the shared renderer.
4. Keep the allowlisted operations in `web/combined-source.js` self-contained. Rust embeds this file using include_str and strips its default export. Keep approval in `library-links.js` and token/profile checks in the owning tab or player. Only the validated owner may open a title or call PUT/DELETE on `/api/watchlist/{id}`.

**Check once per transport** — extend `server/scripts/combined-smoke.mjs` to assert Wasm in Chrome and native Rust in Windows, including a correct Wasm response in the fixture server. Keep its duplicate ID 7, outage, retry, Beta-only write and title assertions. Include the progress refresh assertion from Phase 3 before running if practical. Use Chrome and playwright-core from the existing environment. If needed, the prior temporary Node module directory was `$env:TEMP\nerdflix-combined-check\node_modules`. Use a separate PowerShell process for these variables.

```powershell
$env:TAURI_CONFIG = Get-Content desktop-tauri/tauri.hybrid.conf.json -Raw
rtk proxy cargo build --locked --features hybrid-host --manifest-path desktop-tauri/Cargo.toml --target-dir desktop-tauri/target/combined-check
$env:NERDFLIX_TAURI_BIN = $null
rtk proxy node server/scripts/combined-smoke.mjs
$env:NERDFLIX_TAURI_BIN = (Resolve-Path desktop-tauri/target/combined-check/debug/nerdflix-desktop-preview.exe).Path
rtk proxy node server/scripts/combined-smoke.mjs
```

### 2B. TV and phone

1. Add a small JNI cdylib and one Kotlin adapter under the shared Android sources. Use one JSON call per batch off the UI thread. Return a typed error on invalid input or native failure. Do not pass tokens to JNI. Reuse the NDK target and 16 KiB alignment settings in `server-android/prepare.ps1`. Give the client library a distinct filename and staging directory. Existing server JNI is hostDebug-only. Ordinary clients must work without starting or packaging a server.
2. Wire both Gradle projects to generated client libraries for supported ABIs. Keep normal debug, hostDebug, release and JVM tests usable. Check ABI exclusions and CI preparation. Preserve the Kotlin fallback on unsupported devices or missing native libraries and make fallback visible in diagnostics. Use one shared adapter for both apps.
3. Replace duplicated grouping and selection decisions in TV and phone. Preserve the existing three-request semaphore, timeout, cancellation, explicit retry, owner validation and Compose focus. Share the existing TV watchlist request logic with phone where practical. Supply phone add/remove actions on the selected copy. Keep the existing TV dialog and profile checks. Match shared results without removing platform-specific rows or actions.

**Check once** — use one small JNI fixture on an available disposable Android target or host JVM with the JNI library loaded. Assert actual Rust output against the golden fixture. Use one Gradle invocation per project from its directory. TV runs `rtk proxy .\gradlew.bat :app:testDebugUnitTest --tests "*Combined*" :app:assembleDebug`. Phone runs `rtk proxy .\gradlew.bat :app:assembleDebug`. Inspect packaging for the client .so in the intended ABI. Report any untested ABI or device. Never count a Kotlin fallback pass as JNI coverage.

## Phase 3 — Refresh playback state safely

1. Scope synchronization to the same server and profile across clients. A grouped duplicate can represent different cuts or different viewers. Keep progress and watched state per variant. Never copy a position to another server. Cross-server replication would need a separate opt-in design for profile mapping, edition matching and conflicting writes.
2. Trace `web/player.js`, `web/app.js`, TV Media3 callbacks and the phone owning WebView. Keep the existing player as the only writer. The server already accepts PUT `/api/media/{id}/progress` in seconds and POST `/api/media/{id}/watched`. Respect its watched and resumable flags. Never emit synthetic writes from a combined results page.
3. Refresh the affected source on return from playback or explicit refresh. Coalesce duplicate focus events, cancel outdated loads and retain unrelated sources, selection and scroll position. For approved remote tabs use the existing channel for an invalidation signal if necessary. Ignore late results after profile changes, disconnect, sign-out or view disposal. Accept the latest valid server snapshot even when the viewer intentionally rewound or reset a title. Never choose the greatest position across copies.
4. Extend the small fixture with a Beta resume change, a rewind, completion, a stale response and an unchanged Alpha. Assert that Continue watching updates and no other source receives a write.

**Check once** — fold these assertions into the existing checks whenever possible. If already run, use a targeted progress-only case. Update [combined library documentation](../combined-libraries.md) with build steps, fallback behavior and limits. Commit the final phase and report local commit IDs, engines actually exercised, remaining risks and unverified platforms.

## Testing budget and stop rules

- One focused pass per listed check. On a concrete failure make one targeted correction and retry only that failed check once. Then record the failure and continue independent work. Skip unavailable toolchains after one prerequisite check. Never loop on acceptance, rerun passing suites, do soak tests or wait for devices.
- Use disposable data and isolated build directories. No live databases, real tokens, port changes, installer replacement, emulator wipes, release uploads or pushes. Do not install or modify system-wide toolchains without approval. Prefer repository-local tools.
- Run `rtk git diff --cached --check` on staged changes at each checkpoint. End with `rtk git status --short --branch`. Leave a concise progress entry and stop. Mark incomplete work accurately if a native binding, packaging path or device check could not be verified.
