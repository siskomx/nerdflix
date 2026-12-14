# Unified Nerdflix 0.101 progress

The write branch is `IQx/nerdflix-rust-server`, based on `2822e3f`. The reference is Home Media Player `40d2594`. The existing ARMv7 server preparation edit remains outside this work.

| Slice | Code map | Status |
| --- | --- | --- |
| 1 · Profile contract | `library-core/src/preferences.rs`, `server-rust/src/profile_preferences.rs`, movie catalog language filter | Profile routes and owner-scoped preferences implemented. Service routes follow in slice 2. |
| 2 · Server media and network | `webvideo.rs`, `live.rs`, `playback.rs`, `vpn.rs`, `pangolin_connector.rs` | Web catalog and trusted adapter protocol, bounded playback failover, live filters, recent channels and health, opt-in VPN and Newt lifecycle. Locked server library compile passed after correcting preference reads. Runtime binaries and opt-in configuration belong to slice 6. |
| 3 · Shared UI | `library-core/src/client_ops.rs`, `web/app.js`, `web/webvideo.js`, `web/profile-tools.js`, `web/device-library.js` | Versioned portable device, browser and live operations; web video, profile controls, VPN, guide filters and shared device library. Node syntax check passed. Platform folder grants and bridge packaging follow in slices 4–6. |
| 4 · Android | `DeviceLibraryActivity.kt`, `BrowserRules.kt`, TV `WebCatalogue.kt`, `ProfileSettings.kt`, `Guide.kt`, `PlayerScreen.kt`, and phone bridge | Persisted SAF folders with scoped Range, shared local UI, TV Web browse and audio selection, settings, bookmarks and TV-open, Live TV filters and public fallback. Narrow Kotlin compilation passed for phone and TV. Platform behavior remains unverified on devices. |
| 5 · Windows and Electron | `desktop-native/src/device.rs`, Tauri `device.rs` and `browser.rs`, Electron `device.js` and `stage-device.js`, shared `web/device-library.js` | Both desktop shells use the same Rust index, scoped loopback Range service, and browser policy. Tauri and agent compilation and Electron syntax checks passed. WebView2 provides native navigation and request filtering. Protected playback depends on the installed browser runtime. |
