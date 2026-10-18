# Nerdflix: spec

Original design. Inspired by the general idea of a self-hosted, artwork-first media player; no code, assets, names or text taken from any third-party product.

## Goals
- One server on my own hardware serves my music and video library.
- Clients: desktop (web UI, optionally wrapped), Google TV / Android TV (native).
- Private remote access over Tailscale by default; optional authenticated public tunnel.

## Non-goals (phase 1)
Podcasts, audiobooks, ebooks, comics, photos, games, CD ripping, multi-user accounts.

## Components
| Part | Tech | Notes |
|---|---|---|
| `server/` | Node 22, TypeScript, Fastify, `node:sqlite`, ffmpeg | REST API, range streaming, library scan, serves `web/` |
| `web/` | Static HTML/JS (grow to Vite/TS when needed) | Same UI for browser and desktop shell |
| `android-tv/` | Kotlin, Compose for TV, Media3 | D-pad focus, pairs by code |
| `tailscale` sidecar | official image | `serve` gives tailnet HTTPS |
| `cloudflared` (profile `public`) | official image | only after server auth exists |

## API
Public: `GET /` (UI), `GET /api/health`, `POST /api/pair/start`, `POST /api/pair/poll`. Everything else needs `Authorization: Bearer <token>`, except `/api/stream/:id`, which accepts a signed URL (`?exp&sig`) or a token.

| Route | Purpose |
|---|---|
| `POST /api/pair/start` `{name}` | device gets a 6-digit `code` + secret `pollSecret` (5 min, max 20 pending) |
| `POST /api/pair/poll` `{code,pollSecret}` | `pending` / `approved` (token, once) / `expired` |
| `POST /api/pair/approve` `{code}` | a signed-in principal approves a code |
| `GET /api/devices`, `DELETE /api/devices/:id` | list; revoke (admin token only) |
| `GET /api/me` | who am I (`admin` or `device`) |
| `POST /api/scan` | scan `MEDIA_ROOT`, then read chapter markers with ffprobe |
| `GET /api/library`, `GET /api/search?q=` | list; FTS5 trigram search with fuzzy typo fallback |
| `GET /api/media/:id/next` | next episode of the same show |
| `GET/PUT /api/media/:id/markers` | intro/credits ranges (manual PUT wins over probing) |
| `POST /api/metadata/refresh` | TMDB lookup (needs `TMDB_API_KEY`); one lookup per show; low-confidence matches are left blank |
| `POST /api/media/:id/stream-url` | short-lived signed URL (6 h) |
| `GET /api/stream/:id` | direct play with HTTP range |

Planned: HLS transcode fallback, subtitles, resume position, queue, equalizer (client-side).

## Auth model
- The first start generates an **admin token** (or uses `ADMIN_TOKEN`) and prints it once. The admin token signs in the first device and can revoke devices.
- Other devices pair by code: the new device shows a code, a signed-in device approves it, the new device collects its own token once. The code alone cannot collect a token (needs the poll secret).
- Device tokens are random 256-bit values, stored only as SHA-256 hashes; comparisons are constant-time.
- Media URLs carry an HMAC signature bound to media id and expiry, so tokens never appear in URLs or logs.
- Known gaps before exposing publicly: no per-IP rate limiting, no HTTPS inside the container (Tailscale `serve` or the tunnel terminates TLS), admin token stored in plain text in the DB.

## Playback strategy
Direct play when the client supports container+codec; otherwise ffmpeg transcode to HLS. NVIDIA GPU encode via NVIDIA Container Toolkit where available; software fallback elsewhere.

## Deployment
`docker compose up`: server bound to `127.0.0.1:8080`, reached from the tailnet through the Tailscale sidecar. Media mounted read-only. Windows note: keep the library on a WSL path or NAS; `C:\` bind mounts are slow.

## Secrets
TMDB/IGDB keys come from env vars (`.env`, git-ignored). Never reuse keys from other software.

## Open items
- Rea notes are in `docs/rea-notes.md`
- Decide Electron vs Tauri vs PWA for the desktop shell
- Check Cloudflare terms for video over the free tunnel; Tailscale Funnel as alternative

