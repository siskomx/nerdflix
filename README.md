# Nerdflix

**[See what it does and download the apps](https://siskomx.github.io/nerdflix/)**

Nerdflix is a self-hosted media library for the web, Windows, Android phones and Android TV. Browse movies, shows, music, photos, books and Live TV from one server, or combine libraries from several paired servers.

**[v0.2.15](https://github.com/siskomx/nerdflix/releases/tag/v0.2.15) is the current release.** Since v0.2.0, Rust is the default server for Docker Compose and the published AMD64 and ARM64 images. One Windows installer contains both the player and optional hosting. The Android phone and TV APKs also include optional hosting.

## Choose a setup

- **One server** — run Docker below or [run Rust directly](server-rust/README.md). FFmpeg handles playback conversion.
- **Multiple servers** — pair each server separately, then choose the libraries you want to browse together. Each server keeps its own credentials and media.
- **Local playback** — open the device library on a supported client for files on the device. See [shared clients](docs/shared-clients.md) and [hybrid hosting](docs/hybrid-server.md) for platform coverage.
- **A device of its own** — turn an old laptop or tablet into a Nerdflix device that starts straight into the app. See [Nerdflix OS](nerdflix-os/README.md).

## Run (Docker)

For `nerdflix.local` and automatic discovery on TV, phone and desktop, see [LAN discovery with mDNS](docs/mdns.md).

For an existing installation, back up the data volume and database before upgrading. Stop the old server before opening its database with another build. Keep media read-only unless you intend to enable writes.

To use the published image, set `HMP_IMAGE=ghcr.io/siskomx/nerdflix-server:0.2.7` in `.env`, run `docker compose pull server`, then `docker compose up -d --no-build`. The checkout mounts its own web assets, so use the matching tag. To build from source instead, run the following commands.

```bash
cp .env.example .env     # edit MEDIA_DIR at least
docker compose up -d --build
docker compose logs server   # first run prints the admin token once
```

Open http://127.0.0.1:8080 and paste the admin token. Other devices pair with a 6-digit code (Settings > Devices on the admin browser approves it).

For the native server, see the [Rust quick start](server-rust/README.md). The TypeScript reference remains available for compatibility tests with Node 22 and FFmpeg.

```bash
cd server && npm ci
MEDIA_ROOT=/path/to/media DATA_DIR=./data WEB_DIR=../web npx tsx src/index.ts
npm test
```

### Windows without Docker

**Windows app** — install `Nerdflix.Setup.<version>.exe`. It is one app that can connect to a server, host your own, or do both. Earlier releases shipped a separate Electron client; uninstall it first. Its settings are not carried over, so sign in once.

For builds from this branch, open **Servers** and choose how to use Nerdflix.

- **Connect to a server** finds an existing library or lets you enter its address.
- **Share media from this PC** opens the folder picker or starts your saved library. To share with a TV or phone, choose **Enable home network sharing** on a trusted network and approve the device code. Keep the app running.
- **Combine libraries** opens **All libraries** so you can browse your paired servers together.
- **Save a copy** in All libraries saves a film or episode from a linked server in your own library. The other server's admin allows it per profile in **Settings → Account & profiles**, and your server must be able to reach theirs.

In the Windows installer, choose **Host this device** or **Mesh**, then **Save mode** and **Start hosting**.

The embedded server supports direct play. For FFmpeg transcoding, run the standalone server below.

**Android TV and phone hosting from source** — [Build the release APKs](docs/release.md#android-host-builds). Choose **Share media from this TV** or **Share media from this device** during setup. On a connected phone, open **Servers & libraries** first.

Choose **Start server**, then **Add media from this device**. Open the local library or choose **Combine my libraries** to include paired servers. To share over a trusted network, choose **Allow other devices to connect**. Leaving Nerdflix stops the Android server, so keep the app visible while sharing or recording. Choose **Stop server** to stop manually.

To pair a TV with the standalone server, sign in on your phone and choose **Pair a device** in the profile menu. You can also find it under **Settings → Servers & devices**. Enter the code shown on the TV and approve the profile you want to use.

To let one TV open every profile without pairing each one, tick **Shared TV** next to it under **Settings → Servers & devices → Devices**. **Who’s watching?** on that TV then lists every profile. Profile PINs still apply, and a Kids profile cannot open a grown-up’s profile that has no PIN unless the TV has already opened it. Unticking it, or revoking the TV, signs out the profiles opened this way. The TV asks for a profile’s PIN each time the app starts, after five minutes away from the app, and after someone signs out.

#### Standalone Rust server

Install stable Rust with the MSVC build tools and FFmpeg. From the repository root, set your media directory and start the server in PowerShell.

```powershell
$env:MEDIA_ROOT="D:\Media"
$env:DATA_DIR="$PWD\data"
$env:DB_PATH="$env:DATA_DIR\library.db"
$env:WEB_DIR="$PWD\web"
$env:BIND="127.0.0.1"
New-Item -ItemType Directory -Force $env:DATA_DIR | Out-Null
cargo run --release --locked --manifest-path server-rust/Cargo.toml
```

This example listens on loopback. Set `BIND` to a trusted LAN interface to allow other devices to connect. Remote mounts require Linux FUSE and CD ripping requires `cdparanoia`. For Tailscale, install the Windows Tailscale client.

## Settings (`.env` / environment)

| Var | Meaning |
|---|---|
| `MEDIA_DIR` | Host folder mounted read-only at `/media`. Prefer a WSL/Linux path on Windows; `C:\` bind mounts are slow. |

Several folders under it can be added as separate libraries (Movies, Anime, Music, Books or your own categories) in Settings > My libraries. Remote shares: see [docs/external-libraries.md](docs/external-libraries.md).
| `PORT`, `BIND` | Host port and bind address. Default `127.0.0.1`. |
| `TMDB_API_KEY` | Your own TMDB key, for posters and metadata. |
| `BACKUP_COPY_DIR` | A folder (mounted NAS/cloud share) that also receives each nightly database backup. |
| `BACKUP_PUT_URL` | WebDAV-style URL that each nightly backup is PUT to; `https://user:pass@host/dir` works. |
| `HEARTBEAT_URL` | A dead-man's-switch URL (healthchecks.io, Uptime Kuma push) pinged every 5 minutes while healthy; the monitor alerts you when pings stop. |
| `HW_ENCODER` | `auto` (default), `off`, `h264_nvenc`, `h264_qsv`, `h264_amf`. Docker Desktop on Windows only supports NVIDIA (NVIDIA Container Toolkit); otherwise it falls back to libx264. |
| `ADMIN_TOKEN` | Optional fixed admin token. Default: generated on first run, only its hash is stored. |
| `TRUST_PROXY` | Set `1` behind a reverse proxy/tunnel so rate limits see the real client IP. |
| `LIVE_MAX_PER_SOURCE` | Default simultaneous live streams per source (default 2; Xtream providers report their own cap). |
| `TS_AUTHKEY` | Tailscale auth key for the sidecar. |
| `CLOUDFLARED_TOKEN` | Tunnel token for the optional `public` profile. |

## Remote access

- **Tailscale (default, private):** set `TS_AUTHKEY`, `docker compose up -d`. The sidecar publishes the server over tailnet HTTPS (`tailscale/serve.json`).
- **Tailscale from Settings (admin):** Settings, Remote, Tailscale, Connect. The image runs `tailscaled` in userspace mode (no extra privileges); open the sign-in link it shows (or paste an auth key, used once and not kept) and the server joins your tailnet as `nerdflix`, published at its `https://…ts.net` name (needs HTTPS enabled for the tailnet, otherwise plain http). The node state is kept in the data volume. The `tailscale` compose sidecar still works as an alternative.
- **From Settings (admin):** Settings, Remote shows a button to start a quick tunnel (shows the address) or to start one from a Cloudflare tunnel token you paste. The server image includes `cloudflared`; the choice survives restarts. The token is stored on the server and never shown again.
- **Quick public URL (no account):** `docker compose --profile quick up -d`, then `docker compose logs cloudflared-quick` and look for `https://<random>.trycloudflare.com`. It needs no Cloudflare login or token, but the address changes on every restart and comes with no uptime promise. Use it for trying things out; set `TRUST_PROXY=1` and keep your devices paired by token. Verified on Docker Desktop with the real `cloudflared-quick` service: health 200, API without token 401, with token 200, an HLS transcode segment streamed through the tunnel.
- **Public tunnel (optional):** `docker compose --profile public up -d` with `CLOUDFLARED_TOKEN`. Every API route already requires a token, but also set `TRUST_PROXY=1`. Check Cloudflare's terms before streaming video through it.

The server image and `cloudflared-quick` have run end to end on Docker Desktop (build, healthy, scan, ffmpeg HLS transcode, public URL). The Tailscale sidecar (needs `TS_AUTHKEY`) and the token tunnel (needs `CLOUDFLARED_TOKEN`) are config-validated only.

## Connect to TV (development branch)

On phone, Windows or the web, choose **Connect to TV** in the header or player. Open Nerdflix on the receiving device and select the same unlocked adult profile on the same Rust server. The receiver list uses the server connection. No IP entry or separate discovery service is needed.

- Android TV receives while the app is in the foreground. Change **Settings → Advanced → Device name** to distinguish TVs or turn **Nerdflix Connect** off there.
- Windows, phone and web players can opt in under **Connect to TV → Receive on this device**. Keep the player visible. Everyone using that profile can then view playback status, search and control playback. Native browsers can also receive website links.
- Start a library title, Live TV channel or supported web video, select a receiver and choose **Play on…**. Use **Play here** to bring it back. **Disconnect** leaves playback running. The available controls depend on the media and receiver. Search enters a library query, without injecting keystrokes into other apps or websites.
- From Browser or bookmarks, use **Send to TV** and choose a device. The TV can open a page from Home. An acknowledgment means the app accepted the command. It does not guarantee that a website or stream loaded. Older players can only queue requests without confirmation.

### Local TVs without the Nerdflix app

Choose **Connect to TV → TVs on the local network → Scan for TVs** on the web, phone or Windows. On Android TV, open **Connect to TV** from the library player's menu and scan. Start a library video and choose the target. Playback controls depend on the receiver.

| Receiver | How it connects |
| --- | --- |
| DLNA / UPnP | The TV must advertise a MediaRenderer with AVTransport. TVs that only browse a media server cannot accept a handoff. |
| AirPlay | The server supports classic AirPlay HTTP video receivers. For receivers that require pairing or AirPlay 2, use **AirPlay via Safari** on a compatible Apple device. |
| Roku | Use AirPlay on [supported models](https://support.roku.com/article/screen-mirror-your-apple-device-with-airplay), or [sideload and pair the Roku receiver](roku/README.md). Open the receiver to appear as a paired player. No Roku ECP commands are sent. |

Scanning uses the Rust server's private IPv4 network. Enable multicast between the server and TV (SSDP and mDNS). A Docker bridge, guest Wi-Fi or client isolation can block discovery. The receiver must be able to fetch the playback URL. Use H.264/AAC MP4 for broad compatibility. Transcoding requires a host that supports it and a receiver that accepts HLS. Website links, Live TV and web video still need a full Nerdflix receiver.

## Add-ons

Open **Video → Add-ons**. An admin turns on the **Internet Archive** with one click, or adds other add-ons in **Settings → My libraries → Add-ons**.

- **Internet Archive:** curated film, TV and cartoon collections, limited to items that their uploader marked as public domain or Creative Commons. The uploader sets that label, so check the item page if it matters. With a TMDB key, films that match by name and year get their poster and description. **Show everything** adds uploads without a label, whose rights are unclear.
- **Other add-ons:** paste the add-on's link (`https://…/manifest.json`). Only direct http(s) video links play. Torrents, and add-ons on private network addresses, are not supported. Add-ons run no code on the server.
- **Save to library:** admins and managers can download a video into a writable library folder. Downloads run one at a time and resume after a dropped connection, but not after a server restart.

Playing add-on videos needs a server that can convert video, such as the Docker image.

## Google Cast

The Android phone and TV apps can send library media to Google Cast receivers. Compatible browsers offer their own remote playback picker. For Live TV, web video and remote search, use a Nerdflix receiver. Offline downloads and titles from another server are excluded from transfer.

Chromecast and Google TV receivers fetch media directly from the server. For LAN access, set `BIND=0.0.0.0` and `PUBLIC_URL=http://<this-pc-LAN-ip>:8080`. Stream URLs are HMAC-signed and short-lived. Not yet tested on a real receiver.

## Naming files

Folders do not matter; the file name does.

- Movies: `Title (2019).mkv`, `Title.2019.1080p.BluRay.x264.mkv`
- Episodes: `Show Name S02E05.mkv` or `Show Name 2x05.mkv`
- Music: tags are read with ffprobe; untagged files fall back to the file name.
- Quality tags (`1080p`, `x265`, `HDR`, ...) after the title/year are ignored.

Subtitles are read from tracks embedded in the video file (text formats only; sidecar files are not scanned). Chapters named like "Intro" or "Credits" become skip markers; edit them by hand in the player if missing.

## Books

Put `.epub` or `.pdf` files anywhere in the media folder and scan. Books appear under **Books**. EPUBs open in a built-in reader (chapter list, text size, dark/sepia/light, position saved per profile; arrow keys change chapter). PDFs open in the browser's own viewer without saved position. Book markup is untrusted: it is served without scripts or outside requests. Kids profiles do not see books. DRM-protected files and EPUBs over 4 GB (zip64) cannot be read.

## Live TV

Admin > Settings > Live sources. Live channels appear on the TV page next to channels made from your library (filter "My channels"). Three types:

- **HDHomeRun:** enter the box's IP. Auto-discovery (UDP) does not cross Docker Desktop's NAT, so type the IP. The guide comes from SiliconDust's cloud (`api.hdhomerun.com`), asked with the device's own guide key, so the server needs internet; nothing else is sent.
- **IPTV (Xtream Codes):** server URL, username, password. The provider's connection limit is respected.
- **M3U:** URL or pasted list; guide comes from the list's `x-tvg-url` or an XMLTV URL you set.

Streams are transcoded to HLS by the server; provider URLs and credentials are never sent to clients. Private addresses are refused unless they are the source's own host. Kids profiles never see Live TV. Checked with a real HDHomeRun and the iptv-org playlists. Not yet tried with an Xtream provider.

## Development and releases

Enable [local privacy checks](docs/privacy.md) after cloning with `git config --local core.hooksPath .githooks`. Node 22 and Git are sufficient. The hooks check staged content, commit messages and outgoing history. CI checks the source again before publishing.

See [release instructions](docs/release.md), [server migration and rollback](docs/rust-port/release.md) and [design notes](docs/spec.md).

Direct access can be swapped for a Pangolin tunnel, see [docs/pangolin.md](docs/pangolin.md).

## License

MIT, see [LICENSE](LICENSE). Third-party components and data sources: see [LICENSES.md](LICENSES.md) (hls.js Apache-2.0; metadata from TMDB, not endorsed by TMDB).

## API

Everything the web client does goes through the HTTP API. Use the stable `/api/v1/...` prefix in your own scripts (`/api/...` is the same thing). The OpenAPI description is at `/api/openapi.json`, generated from the server's routes. Authenticate with `Authorization: Bearer <admin or device token>`.

## Webhooks

Admin API: `POST /api/webhooks` with `{"url": "https://...", "events": ["item.added", "playback.start", "playback.stop"]}` (events optional = all) returns an `id` and a `secret` shown once. Each event is a JSON POST `{event, time, data}` with `X-HMP-Signature`, the hex HMAC-SHA256 of the body using the secret. Only public hosts are allowed (no localhost or LAN addresses). One attempt per event; `GET /api/webhooks` shows the last status. `playback.stop` is sent when a player stops reporting, so it can lag by a couple of minutes.

## Retro games

Add a library with the **Games** category (ROM files you own; supported: NES, SNES, Game Boy/Color/Advance, Mega Drive, Master System, Game Gear, N64, DS, PC Engine, Atari 2600). Games run in the browser with [EmulatorJS](https://emulatorjs.org) and its emulator cores. The emulator is not part of this project and is not shipped: download an EmulatorJS release and unpack its `data` folder to `web/vendor/emulatorjs/data/` (or mount it at that path). The cores are LGPL/GPL and carry their own licenses; check them before redistributing an image that contains them.

No ROMs or console BIOS files are provided. Only use games and BIOS dumps you are legally entitled to. Save states made in the emulator's menu are stored on the server per profile and game, and loaded when the game starts. Kids profiles cannot open Games.

## CD ripping

Admin API, Linux host with an optical drive. Set `RIP_DIR` (a writable folder, add it as a library to play the files) and optionally `RIP_DEVICE` (default `/dev/cdrom`), and pass the drive into the container with `devices: ["/dev/sr0:/dev/cdrom"]`. `GET /api/rip/disc` reads the disc and looks up track names on MusicBrainz; `POST /api/rip` rips every track to `RIP_DIR/Artist/Album/NN Title.flac` and `GET /api/rip/disc` shows progress in `status`. Unknown discs are named `Track N`.

## Desktop app

`desktop-tauri/` is the Windows app (Tauri and WebView2, with the Rust server built in). It has a tray icon (closing the window keeps playback going), single instance, an update check, a built-in browser with an ad filter, tuner and folder sharing, and disc import.

```powershell
cd desktop-tauri
npx --yes --package @tauri-apps/cli@2.13.1 tauri build --bundles nsis --config tauri.hybrid.conf.json --features hybrid-host -- --locked
```
