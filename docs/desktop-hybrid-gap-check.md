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
3. Client gaps from the first table (ad blocker, media keys, in-place upgrade).
4. Retire the Electron installer.

TV and phone follow automatically from step 1 for everything that does not need ffmpeg or helpers.
