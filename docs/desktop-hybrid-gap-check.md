# Windows: Electron client vs Hybrid

Goal: ship one Windows app (the Hybrid) and retire the Electron client. This lists what the Hybrid still lacks. Checked by reading the code; nothing here was run on a Windows install except where marked.

## Client features

| Electron (`desktop/`) | Hybrid (`desktop-tauri/`) | Status |
|---|---|---|
| Tray, single instance, close keeps playback | `main.rs` tray, single instance | Present |
| Update check (`updater.js`) | `updates.rs` | Present |
| Find the server on the LAN (`discover.js`), address ladder (`ladder.js`) | `discover_servers`, `/api/endpoints` | Present |
| Upload files to a library (`uploader.js`) | `upload.rs` `upload_files` | Present |
| Rip/import discs (`ripper.js`, `videorip.js`, cyanrip, MakeMKV) | `nerdflix_agent::optical` via `upload_disc*` | Present |
| Play a disc folder in mpv (`discs.js`) | `disc.rs` `play_folder` | Present |
| Share a tuner and folders (`agent.js`) | `sharing.rs`, with resume and approve-by-code | Present |
| In-app browser with bookmarks | `browser.rs` | Present |
| Combined libraries / link a library (`library-links.js`) | `combined.rs` | Present (different design, not compared line by line) |
| Device library (local files) | `device-library.js` | Present |
| Ad blocker in the in-app browser (`adblock.js`) | `browser.rs` uses the shared `library-core` `browser_filter` | Present (corrected: an earlier version of this table said missing) |
| **OS media keys** (Electron relies on Chromium's Media Session) | none in the code | **Unverified**: WebView2 may route them itself. Test on Windows. |
| Name, app ID, install location | different | Needs a decision so the Hybrid upgrades the Electron install in place |

## Server settings

The web Settings page hides most server administration when the page is talking to a hosted-on-this-device server (`/api/host` reports `capabilities`). The Hybrid's "My server" runs with `HostCapabilities::local_only()`: direct play only, no transcoding, no helpers, library not writable. The server also refuses these API families in that mode (`http.rs`): `direct`, `pangolin`, `upload`, `remotes`, `rip`, `agent(s)`, `tunnel`, `domain`, `dns`, `tailscale`, `backup`, `keys`, `app`, `update`, `metadata`, `tmdb`, `webhooks`, `scrobble`, `youtube`, `podcasts`, `librivox`, `download`, `trickplay`, `subtitles`, and writes to `library`, `libraries`, `settings`.

So on "My server" these Settings panels are missing:

| Panel | Hidden on the local server |
|---|---|
| Account & profiles | Profiles, admin PIN |
| Look & playback | Content languages, loudness, Last.fm scrobbling |
| My libraries | Scan / refresh metadata / detect intros, add library, remote shares, upload, web sources, duplicates |
| Servers & devices | Device list, rename, roles |
| Live TV | TV channels, VPN, sharing apps |
| Advanced | API keys, DNS, backup, TMDB key, remote access (Pangolin, Tailscale, tunnel) |
| Not available at all | Transcoding, trickplay, subtitle search, metadata fetch, podcasts, YouTube, downloads |

When the Hybrid is connected to a normal server such as the home server, all of these show as usual. The gap is only the Hybrid's own server.

## Goal for every app

Each app (Windows, TV, phone) should be able to run in three modes and the user chooses:

| Mode | What it does |
|---|---|
| Client only | Browse other servers. No local server. |
| Host (full server) | The device runs its own complete server for its own media. |
| Mesh / hybrid | Host and show other servers together under "All libraries". |

## Where each app stands

| | Client only | Host | Mesh | Host is a full server? |
|---|---|---|---|---|
| Windows Hybrid | yes | yes | yes | **no**, reduced |
| Windows Electron | yes | no | no | n/a |
| Android TV | yes | yes (`ServerActivity`, "My server") | yes | **no**, reduced |
| Android phone | yes | yes (same shared host code) | yes | **no**, reduced |
| Web browser | yes | cannot host | combines servers | n/a |

All three hosts start the same server with `ServerConfig::local(...)`, which means `HostCapabilities::local_only()`. So the reduced server settings above are the same on Windows, TV and phone. One change in `server-rust` fixes all three.

## Proposed fix: replace the single "embedded" switch

Today one flag (`embedded()` = no platform helpers) hides about 25 API families together. Most of them need no special hardware. Split it:

| Capability | Covers | Windows | TV / phone |
|---|---|---|---|
| `admin` | profiles, PIN, devices, metadata and TMDB, library actions, settings writes, scrobble, webhooks, keys, backup, podcasts, YouTube, LibriVox, downloads, subtitle search | on | on |
| `ffmpeg` | transcoding, trickplay, HLS, subtitle extraction, DVR | on after the helper install | off |
| `helpers` | remote shares (rclone), web adapters, VPN proxy | optional | off |
| `exposure` | Pangolin, tunnel, domain, DNS, Tailscale, direct access | opt-in | off |

The web Settings page would then show a panel when its capability is on, instead of hiding everything for "embedded". On the TV and phone the panels that stay off would say why ("needs ffmpeg, available on the PC") instead of disappearing.

## Order of work

1. Split `HostCapabilities` in `server-rust/src/host.rs` and the gate in `http.rs`; turn `admin` on for all hosts. Update the web Settings checks to use the flags. Test on the Hybrid first.
2. Windows: build the full profile (ffmpeg via the helper installer, optional helpers and exposure).
3. Client gaps from the first table (media-key test, in-place upgrade).
4. Retire the Electron installer.

TV and phone follow automatically from step 1 for everything that does not need ffmpeg or helpers.

## Keep the logic in the Rust core

Rule: shared behaviour lives in Rust (`server-rust`, `library-core`, `desktop-native`, `rust-client`). A platform only adds what it must: windows and input, files and permissions, the system player, background lifecycle.

Where it stands (lines of code, excluding generated files):

| Shared Rust | Platform code |
|---|---|
| `server-rust` 25k, `desktop-native` 2.8k, `library-core` 2.5k, `rust-client` 0.3k | Android TV 12.4k Kotlin, phone 2.0k, `android-shared` 3.0k, Hybrid 4.8k Rust + 2.0k JS, Electron 1.9k JS, web client 7.0k JS, legacy Node server 11.4k |

Already shared correctly:
- The server runs as one Rust crate on the NAS, in Docker, in the Hybrid and on Android (JNI `ServerService`).
- The in-app browser filter (`browser_filter`) is used by the Hybrid and by Android (`BrowserRules.kt`) through the same code.
- Live-channel selection (`live_selection`) is used by the server and by the TV.
- Sharing, disc import, upload and tuner discovery are in `desktop-native` and used by the Hybrid.

Duplicated and worth moving into the Rust core:

| Logic | Copies today |
|---|---|
| Saved servers and address fallback | `ServerRegistry.kt` (11 KB) and `server_registry.rs` (6 KB) and the Electron `ladder.js` |
| Combined libraries (grouping, selection, requests) | `CombinedLibrary.kt` (18 KB), `CombinedRequests.kt`, `combined.rs` (12 KB), `web/combined.js` (23 KB; the Hybrid copies it at build time, so it is one source) |
| Device library (local files, catalogue) | `DeviceLibraryActivity.kt` (19 KB), `web/device-library.js` (18 KB; the Hybrid copies it at build time), `device.rs` |
| API client and models for the TV | `Api.kt` (53 KB): requests, JSON models, presentation rules |
| Pairing and approval, endpoint ladder | Kotlin and JS and Rust each |
| The whole Electron app | `agent.js`, `uploader.js`, `ripper.js`, `videorip.js`, `discover.js`, `ladder.js` each duplicate a Rust module that the Hybrid already uses; deleting Electron removes them |

`library-core` exposes one `batch` entry point to Kotlin (JNI) and the web (wasm); each new shared rule is one more action there, so the pattern scales. The server already returns ready-made screen data for the TV (`presentation`), which is the right direction.

Suggested order:
1. Retire Electron (removes six duplicate modules at once).
2. Capability split (above).
3. Move server registry and combined-library logic behind `library-core` actions; keep the UIs thin.
4. Move the TV's `Api.kt` request and model code into `rust-client` over JNI, one screen at a time (Home first), keeping the UI in Compose.

## Status

- Electron retired: the Windows release ships one installer (`Nerdflix.Setup.<version>.exe`, built from `desktop-tauri`).
- Capability split done: `HostCapabilities` now has `admin` and `exposure` next to `direct_play`, `transcode`, `writable_media`, `dvr`, `platform_helpers`. Route families map to one flag each in `http.rs`; Settings panels in `web/app.js` use the same flags. Device hosts (Hybrid, TV, phone) keep `admin` (profiles, keys, backup, metadata) and lose `exposure` (tunnels, DNS, sharing apps). The Windows full-server profile only needs `HostCapabilities::standalone()` once ffmpeg is installed.

## Steps 3 and 4: what a closer look found

- The `combined.js`, `device-library.js` and `library-engine.js` copies in `desktop-tauri/ui/` are generated by `build.rs` and are not tracked, so there is one source in `web/`.
- The saved-server registries (`ServerRegistry.kt`, `server_registry.rs`) differ where it matters: Android keeps encrypted credentials in the keystore and Windows keeps a WebView profile folder per library. The shared part is a few lines of ordering and de-duplication, so moving it into `library-core` would add a JNI call for little gain. Left as is.
- `Api.kt` is mostly session state and HTTP calls for the Compose screens. Replacing it with a Rust client needs a device to verify every screen, so it should be done one screen at a time with the TV connected (Home first), not in one batch.
- Better use of effort: add each new rule to `library-core` as an action (the `batch` entry point), and have the server return ready-made screen data (`presentation`) so clients render instead of compute.
