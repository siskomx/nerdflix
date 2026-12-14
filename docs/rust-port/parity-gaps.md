# Parity with HomeMedia (old app at 40d2594)

This checklist records the implementation review against Home Media Player. Checked items describe code coverage. Device behaviour still needs hands-on verification.

## Shared Rust rules

- [x] `library-core/src/live_selection.rs` handles recent channel ordering, category matching, remote number selection and channel switching. History stays with the owning server and profile. Legacy server-only history is ignored because it has no reliable profile owner.
- [x] `library-core/src/device_sequence.rs` chooses previous, next and autoplay targets from the visible items. A filtered-out current item has no target.
- [x] `library-core/src/browser_filter.rs` owns browser host and URL rules. Native clients handle rendering and OS integration.

Run `library-core/jni/prepare.ps1` before building Android locally to include the shared Rust rules. Without JNI the TV can browse the base lineup but loses Rust-driven history and channel controls. The Android release workflow already stages JNI. Rebuild the checked-in web module with `library-core/wasm/build.ps1` after changing the core.

Electron loads the filter through Wasm. The Windows WebView2 helper loads a Rust DLL built by `npm run browser` in `desktop`. Tauri uses the Rust library directly. Its subresource hook is Windows-specific.

## TV app
- [x] Live TV: category rail, info panel, favourites, errors and retry, channel list on Left, recents, more channels
- [x] Movies: genre, decade, sort filters
- [x] + Watchlist on movie page
- [x] Music: Albums, Radio, Music videos, Home videos as their own sections
- [x] Smaller Home posters
- [x] Browser: No JS per site, ad URL blocking, ad box cleanup
- [x] Settings editable against a HomeMedia server; remote-friendly text boxes
- [x] TV logic tests cover profile compatibility and live playback. Shared rule tests live with the Rust modules.
- [ ] Not exercised on the device: time/country pickers, Last-channel key, player error card, OK-to-type keyboard

## Phone and desktop
- [x] Phone browser: No JS, ad URL blocking, ad box cleanup, ad-host list
- [x] Desktop browser: ad-host list and ad-path patterns
- [x] Desktop: device library link on the unreachable page
- [x] Phone: local playback survives backgrounding; screen on + immersive for fullscreen
- [x] Device library: season grouping, previous/next, auto-play next, photo arrows, resume/watched marks
- [x] Web Browser page: search terms, "Open browser" button
- [x] Desktop: Windows WebView2 helper (`desktop/webview2`). Protected playback on individual sites remains unverified.
- [-] Device library saved TMDB key and automatic posters after restart: kept memory-only, the port does this on purpose
- [-] Device library artist/album views: the native bridges expose file names only, no tags or folders

## Server
- [x] Queue channel health checks after playlist refreshes, including when a scan is already running.
- [x] M3U import: skip Religious/Shop; split "News;Public" groups
- [x] Country from tvg-id suffix, language from iptv-org feeds
- [x] EPG match by display name when tvg-id differs
- [x] Tailscale 100.64/10 clients get the 720p remote cap
- [x] Device rename (PUT /devices/{id} name)

## Web
- [x] TV guide: show-more paging, "Has guide" filter, listings first; no preview autoplay on phones
- [x] "My languages" default on movies/TV filters; language prompt at first sign-in
- [x] Studios pill collapses the studio strip
- [x] Device rename + "This device" badge; search settings box
- [-] More/Manage menus and styled confirm/prompt dialogs: skipped, cosmetic (native dialogs do the same job)
- [x] Extras: deploy/free-mx.m3u, server/scripts/archive-films.mjs
