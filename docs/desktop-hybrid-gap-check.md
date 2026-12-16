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
| **Ad blocker in the in-app browser** (`adblock.js`) | none | **Missing** |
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

## Decision needed

A PC can run helpers (ffmpeg, rclone) that a TV cannot. Options for the Hybrid's own server:

1. Keep `local_only` (small, safe, but a second-class server).
2. Use a `standalone` profile on Windows once ffmpeg is installed (the Hybrid already has a helper installer), so every panel above appears. This makes the Hybrid a full server on the PC.
3. Middle: enable metadata, profiles, PIN, devices and library actions, keep tunnels, backup and remote shares off.

Retiring the Electron installer waits on: the ad blocker, a media-key test, the in-place upgrade, and this decision.
