# Tasks

Order = build order. Each task ends with tests passing (`npm test` in `server/`) and a commit. Status: [ ] todo, [~] doing, [x] done.

## A. Settings and player polish (small, high value)
- [x] A1 Audio/subtitle language policy: settings store (`settings` table, key/value), `GET/PUT /api/settings`, server picks default audio track by preferred language (never commentary/description), subtitle mode off / only when audio not in my language / always / learn from last pick; player uses it.
- [x] A2 Client display settings: row toggles (Recently Added, Continue Watching, watchlist row), display zoom, group-into-rows vs one list; stored per device in localStorage.
- [x] A3 Settings page restructure into tabs (General, Customize, Library, Audio) matching the survey.
- [x] A4 Fix known player gaps: clock past duration (1:02 / 1:00), test skip credits and auto-next. (clock clamped; auto-next verified in browser incl. queue countdown; credits skip verified in browser with a credits marker)

## B. Library tools
- [x] B1 History: view and clear (`DELETE /api/history`, per item remove).
- [x] B2 Library issues: missing/unprobeable files list (`GET /api/library/issues`), rescan action.
- [x] B3 Duplicate songs finder (same artist+title+duration, keep best bitrate).
- [x] B4 Manual match / Edit Mode: search TMDB, pick, store override so rescans keep it; rename offer after a match (always asks; needs `MEDIA_MODE=rw`; files + same-name subtitles renamed in place).
- [x] B5 Backup/restore: export state (settings, history, watchlist, overrides, devices) to one JSON, import it; clear-cache action.

## C. Audio
- [x] C1 Volume leveling (ReplayGain tags first, ffmpeg loudnorm fallback) toggle.
- [x] C2 Equalizer in web player (Web Audio BiquadFilter chain): presets, 3 simple sliders, 10-band mode.
- [x] C3 Music album art (embedded cover extraction + cache).
- [x] C4 Scrobbling: ListenBrainz token first, Last.fm after. (ListenBrainz done; Last.fm not built)

## D. Profiles and security
- [x] D1 Schema: `profiles`, `profile_id` on history/watchlist/devices; migration keeps current data as admin profile.
- [x] D2 Kids profile: read-only flag, max rating (TMDB certification), per-library allow-list; enforced server-side on every list/stream route.
- [x] D3 Device to profile binding at pairing; profile switcher in web UI.
- [x] D4 Optional admin PIN; per-IP rate limit on auth endpoints; hash admin token at rest. (PIN is a lock for a shared browser; real isolation = kids device tokens. TRUST_PROXY=1 needed behind a proxy for per-IP limits.)

## E. AmpTV-style channels (phase 2)
- [x] E1 Pure schedule function `whatIsOn(channel, t)` (seeded shuffle laid from fixed epoch) + unit tests.
- [x] E2 Tables + API: channels, sources, `GET /api/tv/guide`, `GET /api/tv/now/:ch`; default channels generated from library. (channels are not in the backup file yet; schedule shifts when the library changes the channel's item set)
- [x] E3 Web: guide grid, channel up/down, start over, favourites, channel manager and editor. (verified in browser: guide, tune, CH+, start over, no history; channel manager UI not exercised)

## G. Live TV (own providers; no channels bundled)
- [x] G1 Source model: `live_sources` (type hdhomerun | xtream | m3u, name, url/host, credentials, enabled) + `live_channels` (source, number, name, logo, group, stream ref); credentials never returned by the API or logged.
- [x] G2 HDHomeRun: discover on LAN (SSDP/broadcast, or manual IP), read `/discover.json` + `/lineup.json`, import channels; stream via `http://<ip>:5004/auto/v<ch>` (ffmpeg remux/transcode to HLS, MPEG-2 to H.264); tuner-busy handling; EPG from device guide or XMLTV. (done: manual/LAN-discovery add, lineup import, live HLS via ffmpeg, tuner-busy 409, per-source cap. Not tested on real hardware; device EPG deferred to XMLTV in G3/G4)
- [x] G3 IPTV Xtream Codes: login with host/user/pass (`player_api.php`), categories + `get_live_streams`, EPG from `xmltv.php`; stream via `/live/user/pass/id.ts` through the same HLS path. (done: login, categories, channels, per-account connection cap, XMLTV guide import in logic/xmltv.ts shared with G4; tested against a fake server only)
- [x] G4 Plain M3U + XMLTV import (URL or file); refresh schedule; channel groups; hide/favourite channels. (done: URL or pasted list, x-tvg-url guide, hide/rename channels, 12 h refresh; list-supplied guide and stream hosts pass the SSRF rules)
- [x] G5 Live guide + player in web (reuse E3 grid), channel up/down, record nothing for now; kids profile never sees Live TV. (verified in browser with a local M3U: add source, guide, tune, CH+; hide button for admin. Favourites are now per profile on the server (browser list migrates once); no way to unhide in the UI yet)
- [x] G6 Safety: live streams proxied by the server (provider URL with credentials never sent to clients), SSRF guard (only the configured host), per-source connection limit. (done: ffmpeg gets only http(s) protocols, failure text scrubbed of urls, per-source cap, SSRF rules from G4. Known ceiling: a provider m3u8 can still name segment hosts on your LAN over http; use a trusted provider)

## F. Platform and delivery
- [x] F1 `docker compose` server container builds, runs healthy as non-root (scan, API, web, HLS plan checked). Tailscale sidecar and cloudflared profile: config validated only, not run (need TS_AUTHKEY / CLOUDFLARED_TOKEN).
- [x] F2 README (run, env vars, remote access, cast, file naming, live TV). Spec unchanged.
- [ ] F3 Test Cast on a real receiver.
- [x] F4 Bitmap (PGS/DVD) subtitles burned in on request (player menu, re-encode); HDR10/HLG tone-mapped to SDR when the video is re-encoded. Needs ffmpeg with zscale (Debian ffmpeg has it). Checked with real ffmpeg on synthetic HDR + overlay stream, not a real PGS rip; files probed before this change need a rescan to be flagged HDR.
- [x] F5 LICENSES.md (hls.js, ffmpeg, TMDB); in-app TMDB note already existed.
- [~] F6 Android TV client (Kotlin, Compose for TV, Media3): pairing by code, home rails (incl. shows -> seasons -> episodes), player, D-pad focus done and builds; movies/shows/music/watchlist/history tabs with the web-style top bar done; TV tab (library + live channels, OK tunes in) and search done; books, subtitle/audio pickers still to do; TV and phone layouts must match the web (user request). Profile switching on TV: one saved device token per profile (top-bar profile button), no PIN. Player: Menu key opens subtitle/audio picker (verified on emulator with subtitle track). Books deliberately not on TV.
- [x] G1 Ebooks: epub reader + pdf (server scan, signed locked-down file route, per-profile position).
- [x] H1 Libraries and categories: several folders under `MEDIA_ROOT`, each filed under a category (basic ones seeded, your own addable) in Settings > Library; category filter chips on Movies/Shows/Music/Books; per-library offline handling. Remote shares (SMB, SFTP, FTP, WebDAV, S3) connect from Settings > Library via a built-in rclone mount, see `docs/external-libraries.md` (SMB tested on Unraid; the others untested).
- [x] I1 Unraid guide (`docs/unraid.md`): Compose Manager steps, env, hardware transcode, remote access. Not run on a real Unraid box.
- [x] D5 Per-profile PIN: admin sets/removes it per non-admin profile (Settings > Profiles; `PUT /api/profiles/:id/pin`, hashed, `locked` flag on profiles and `/api/me`); the TV asks for it before switching to a saved profile (`POST /api/profile/pin/verify`, shares the 5/min guess limiter). A lock for a shared TV, not isolation (tokens live on the TV). Server tested; TV builds, PIN screen not exercised on the emulator. PIN is not part of the backup file.
- [x] I2 TV home hero like the web: up to 5 backdrop titles (recently added, then movies) rotating every 8 s with a scrim, year/rating/certification/runtime line, overview, Play/Resume and slide dots. Checked on the emulator with fake backdrop paths (layout, rotation); real artwork not seen.
- [x] G2 Audiobooks: `.m4b` scanned as audio; `GET /api/media/:id/chapters` (ffprobe, on demand); player settings gain Chapters (jump) and Sleep timer (15/30/45/60 min or end of chapter) for audio; speed and resume already apply. Podcasts (RSS) not done.
- [x] G3 Podcasts: subscribe by RSS URL (Podcasts tab), episodes list, native audio player with speed, per-profile resume; feed and audio fetched server-side through an SSRF guard (public addresses only, redirects checked), audio streamed via signed URL. Not tried against a real feed; no cover art (third-party hosts), no auto-refresh or download yet.
- [x] J1 Image publishing and CI: `server/Dockerfile` builds from the repo root with the web client baked in (smoke-tested: health + web served with no mount); `.github/workflows/ci.yml` (tsc + tests) and `release.yml` (tag `v*` -> ghcr.io amd64+arm64); `HMP_IMAGE` selects a published image in compose; `docs/release.md`. Workflows never run on GitHub yet.

## R. Gap-closing roadmap (vs Plex, Jellyfin, Ampchor)
Order inside each group is the suggested build order. Each task ends with `npm test` passing and a commit. Size: S under a day, M a few days, L a week or more.

### R1. Everyday value first
- [x] R1.1 Playlists (S): per-profile playlists of tracks and videos (create, rename, add, reorder, play); table + `/api/playlists`, web view, TV row. Done on server and web (Playlists tab, "Add to playlist" on albums and titles, reorder, rename, delete); TV row and backup inclusion not done.
- [x] R1.2 Collections (S): admin-defined collections (manual list or saved filter such as genre/year), shown as rows on Home and under Movies. Done as hand-picked collections (admin edits, Home rows, collection page, "Add to collection" on titles); saved-filter collections not done.
- [x] R1.3 Trickplay thumbnails (M): ffmpeg sprite sheet per video made lazily in the background; `/api/media/:id/trickplay`; seek-bar preview in web and TV. Done: server + web; TV client preview not done.
- [x] R1.4 Continue-watching polish (S): "Continue" row mixes movies, episodes, audiobooks and podcasts; remove-from-row action. Done: `/api/home` returns `continueExtras` (podcasts, books); `DELETE /api/continue/:type/:id`; web × button. Audiobook M4B already flows via media progress. TV client not done.
- [x] R1.5 Metadata editing (M): edit title/year/overview, pick alternate poster, merge and split titles; edits survive rescans (lock flag). Done: `media_edits` overlay re-applied after scan/TMDB fill/probe; `PUT/GET /api/media/:id/edits`, merge, split; web "Edit details". Poster is a manual TMDB path (no alternates picker); edited title not in search index.
- [x] R1.6 Synced lyrics (S): read `.lrc` next to tracks (and embedded tags); highlight line in the now-playing view. Done: `GET /api/media/:id/lyrics` (.lrc/.txt beside file, else embedded tag); player highlights current line, click seeks. Web player UI not browser-verified; TV not done.

### R2. Phones and offline
- [x] R2.1 Installable PWA (S): manifest, icons, service worker for the app shell; works as a home-screen app on Android and iOS. Done: manifest, PNG icons (made from the logo), network-first shell service worker (never caches /api). Needs HTTPS or localhost (Tailscale serve gives HTTPS). Manifest + files verified; service worker could not register in the in-app browser pane, so install is untested on a real phone.
- [x] R2.2 Offline downloads (M): choose items to keep; service worker + Cache API/OPFS with a remux/low-bitrate download profile; per-profile quota; expiry. Done: `POST /api/media/:id/download` (audio original, video 720p mp4 built on demand, signed `/api/download/:id`); web `offline.js` (Cache API + per-profile index, 2 GB default quota, 30-day expiry), Download button, Downloads view, offline playback, opens Downloads when the server is unreachable. Server path tested with real ffmpeg; the full browser download+offline playback was not exercised (dev library files are fake).
- [x] R2.3 Mobile layout pass (S): bottom nav, touch targets, mini player, tested at 375 px. Done: phones get a fixed bottom tab bar (scrolls sideways, safe-area aware), 44 px touch targets, mini player and toasts lifted above it. Checked at 375 px in the browser pane: no horizontal overflow on Home and a title page. A separate mini player redesign was not needed.
- [ ] R2.4 Native phone app decision (S): only if the PWA falls short (background audio, iOS limits); otherwise skip.

### R3. Live TV: DVR
- [x] R3.1 Recordings (L): schedule from the guide (one-off and series), ffmpeg capture to a recordings folder, conflict check against tuner count, stored as library items. Done: `recordings` + `recording_rules` tables, `POST/GET/DELETE /api/recordings`, ffmpeg stream-copy into `<media root>/Recordings/` (scan adds it to the library; custom libraries elsewhere need that folder added), tuner check per source (`max_conn`, viewers count too), series rule books every guide airing for 7 days. Web: Record buttons in the TV guide preview, Recordings page. Tested with a real ffmpeg feed; not tried on a real HDHomeRun (R3.3). Padding and retention are R3.2.
- [x] R3.2 Recording rules (M): keep N episodes, padding before/after, delete after watching. Done: series rules carry padding (up to 60 min each side, widens the booking and the tuner check), keep newest N (1-100) and delete after watching; pruning removes file, library item and list entry after each recording and on every scheduler tick. Guide preview has the options; Recordings page lists them per rule. Rules cannot be edited, only stopped and recreated.
- [ ] R3.3 Tested against a real HDHomeRun (S): needs hardware; replaces the untested note on the live tasks.

### R4. Sharing and accounts
- [x] R4.1 Invited users (M): separate users (not just household profiles) with per-library access and a revocable invite link. Done: admin makes an invite for a profile (hours 1-720, 1-10 uses); the link `/#/join/<code>` redeems into a device token on that profile, so library types and rating limits come from the profile, and guests are never admin. Only the code hash is stored, shown once. Revoking an invite signs out the devices that joined with it. Settings > Profiles has Invite and the open-invite list; the sign-in screen has a join page. Users are profiles with a device each, not separate logins; no password or email.
- [x] R4.2 Per-user limits (S): max concurrent streams, max transcode height, allowed hours. Done: per-profile `maxStreams`, `maxHeight`, `hoursFrom`/`hoursTo` (PUT /api/profiles/:id; Settings > Profiles > Limits). Checked when playback starts: hours (server local time, wraps midnight) give 403, too many devices give 429 (a device starting another item replaces its own), height caps transcodes. "Playing" is tracked in memory from playback starts and progress reports (120 s timeout), which R4.3 reuses. Live TV and direct downloads are not counted.
- [x] R4.3 Activity view (S): who is watching what now, recent history across profiles (admin only). Done: `GET /api/activity` (admin only): playing now (profile, device, title, start) from the in-memory tracker, plus the 50 latest watch updates across profiles. Web page `#/activity`, linked from Settings > Profiles. Live TV viewers are not listed. Page not opened in the browser pane.

### R5. Smarter library
- [x] R5.1 Intro and credits detection (L): audio-fingerprint repeated intros across episodes of a season; falls back to chapter titles. Done: own small fingerprint (`logic/fingerprint.ts`, 9-band Goertzel, 0.1 s frames) compares neighbouring episodes of a season over the first 8 min (intro) and last 5 min (credits); the shared stretch of 15-180 s becomes a marker (`detect.ts`). Existing markers (chapter titles from probing, hand-set) are never overwritten. Admin `POST /api/library/detect-markers`, Settings > Library "Detect intros". Tested on synthetic audio only; not tried on real episodes, boundaries may be a second or two loose.
- [x] R5.2 Recommendations (M): "because you watched" and similar-titles rows from genres and TMDB similar, local only. Done: "More like this" already existed on the details page. Added home rows "Because you watched X" (`becauseYouWatched` in `media.ts`, up to 2 rows, seeded from the profile's latest finished titles, ranked by `similarTo` on genres/collection/era, unwatched only, no repeats between rows). Uses local data only; TMDB "similar" is not fetched. Row not looked at in the browser.
- [x] R5.3 Photos (M): library type with EXIF date/place, albums, slideshow. Done: new category type `photos` (old databases get their categories table rebuilt to allow it, plus the later types comics/musicvideos/homevideos). `photos.ts` scans jpg/png/webp/gif in photo libraries only; album = folder; `logic/exif.ts` reads capture time and GPS from JPEG EXIF (else file date). API `/api/photos/albums`, `/api/photos?album=`, files and 480 px ffmpeg thumbnails (cached in `photothumbs`) via signed URLs; kids profiles get none. Web `#/photos`: album grid, date-ordered grid, viewer with arrow keys and a 4 s slideshow. Place is shown as coordinates only (no reverse geocoding, local only). Added `media.lib_type`/`taken` columns used by R5.5/R5.6. Not looked at in the browser. Note: `profiles.test.ts` leaves `hmp-legacy-<pid>.db` files in TEMP and can fail when a pid is reused.
- [x] R5.4 Comics (M): cbz/cbr reader, same pattern as the EPUB reader, per-profile position. Done for .cbz only: category type `comics`, `comics.ts` (page count at scan, natural page order), `/api/comics`, signed per-page image URLs, per-profile page via `PUT /api/comics/:id/progress`, kids get none. Web `#/comics` grid with progress bar and a reader (click halves or arrow keys, next page preloaded). .cbr (RAR) is not supported: it needs an unrar tool that is not bundled. Not looked at in the browser.
- [x] R5.5 Music videos (S): own library type linked to artist and track. Done: category type `musicvideos`. Files in such a library get `media.lib_type`, so they stay out of Movies/Shows/Home/search/issues and are skipped by TMDB lookups; "Artist - Title" file names set artist and title (`parseMusicVideo`); `GET /api/videos/music` adds `trackId` when a song with the same artist and title is in the library. Web `#/musicvideos` grid (plays the video, "Play song" button when linked). The same plumbing (`tagVideos`, `sideVideos`, `/api/videos/home`, `media.taken`) is ready for R5.6. Not looked at in the browser.
- [x] R5.6 Home videos (S): category without metadata lookups, sorted by date. Done: category type `homevideos` on the R5.5 plumbing (kept out of Movies/Home/search, no TMDB lookups). Date = file modified time (`media.taken`, set at scan); `GET /api/videos/home` newest first; web `#/homevideos`. Camera creation_time from ffprobe is not read. Not looked at in the browser.

### R6. Ampchor-style extras
- [x] R6.1 Desktop shell (M): thin Electron or Tauri wrapper around the web client with media keys and tray.
  - Done: `desktop/` Electron shell (setup page, tray, hide-on-close, single instance, external links to browser). Media keys via Media Session handlers added to `web/player.js` (also works in browsers). Not run: Electron not installed here, files only syntax-checked.
- [x] R6.2 CD ripping (M): rip to FLAC with MusicBrainz tags from a drive on the server host; Linux/Docker device passthrough.
  - Done: `rip.ts` (cdparanoia + ffmpeg -> tagged FLAC in `RIP_DIR/Artist/Album`), MusicBrainz disc ID and lookup in `logic/discid.ts`, admin `GET /api/rip/disc`, `POST /api/rip` (background, progress in `status`). Not run against a real drive or MusicBrainz; no web button yet (API only).
- [x] R6.3 Retro games (L): emulator cores in the browser (WASM), ROM library, save states per profile. Needs a legal/licensing note: no BIOS or ROMs bundled.
  - Done: Games category (`games.ts`, ROM scan by extension, signed ROM URL, save state per profile and game, kids blocked), `web/emu.html` + `emu.js` run EmulatorJS in a frame, README section with the licensing note. The emulator itself is not bundled and was not run (needs the user to install it and ROMs they own); save-state hooks follow EmulatorJS's documented callbacks and are untested.
- [x] R6.4 Pair by QR (S): show a QR with the pairing code on the TV; scan from a logged-in phone to approve.
  - Done (web): the browser pair screen shows a QR of `<server>/#/approve/<code>` (vendored qrcode-generator, MIT); the new `#/approve/<code>` page approves it through the existing `/api/pair/approve`, so no server change. Not done: the Kotlin TV app was not touched or built; it should draw the same URL as a QR (ZXing). QR scan itself untested with a phone.
- [ ] R6.5 Music radio and Last.fm (S): needs the user's Last.fm key; scrobble and similar-artist radio.

### R7. Platform and trust
- [x] R7.1 Public API docs (S): OpenAPI file generated from the routes; stable `/api/v1` prefix.
  - Done: every `/api/...` route also answers as `/api/v1/...` (URL rewrite before routing); `GET /api/openapi.json` (public) is built from the registered routes by `openapi.ts`. Covers method, path, path parameters and auth only; request/response schemas are not described.
- [x] R7.2 Webhooks (S): admin-defined URLs called on events (new item, playback start/stop), SSRF-guarded.
  - Done: `webhooks.ts`; admin `GET/POST /api/webhooks`, `DELETE /api/webhooks/:id`; events `item.added` (manual scan, first 50 items), `playback.start`, `playback.stop` (noticed when a player stops reporting, up to ~2.5 min late). Public hosts only, checked on save and again at connect time; body signed with HMAC-SHA256 (`X-HMP-Signature`); one attempt, no retries. No web UI yet (API only); tested with a fake sender, never against a real endpoint.
- [ ] R7.3 Plugin points (L): decide scope first (metadata providers only?), then a minimal loader.
- [ ] R7.4 Hardware verification pass (M): Cast on a real receiver, physical Google TV, SFTP/FTP/WebDAV/S3 against real servers, Tailscale with a real key, cloudflared token tunnel.
- [x] R7.5 Automated rclone mount test (S): disposable SFTP/WebDAV container in CI.
  - Done: new CI job `rclone` starts an `rclone/rclone` WebDAV container, mounts it through `Mounts` with real rclone + FUSE and reads a file (`remotes.integration.test.ts`, skipped unless `RCLONE_IT=1`). WebDAV only; SFTP not covered. NOT run: no rclone/FUSE here and CI has not run yet, so the first CI run may need fixes (image tag, FUSE permissions).
- [ ] R7.6 Google Drive and OneDrive (M): OAuth flows via rclone; needs the user's own client IDs.
- [ ] R7.7 YouTube per profile (L): sign-in stored on the device, not the server (designed earlier); needs the user's own API credentials.
