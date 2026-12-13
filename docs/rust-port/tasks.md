# Implementation queue

Read [README.md](README.md) first. Follow [the wave order and mandatory replay checks](decisions.md). This file groups acceptance criteria by feature. Numbers in parentheses count explicit registrations in [routes.csv](routes.csv). Source names below are relative to server/src, omit .ts and include matching tests. Every ID also requires the shared comparison and quality gates. Split long IDs by the CSV operations. Record which operations passed so another run can resume mid-task.

## Foundation

### F0 — Freeze the reference and build the inventory

Pin Rust Anything 5.3.1 and rerun the whole-app analysis. Compare with analysis.md and log drift. After the launcher is ready, record the health suite and replay it against the reference as described in decisions.md.

1. Record git SHA, dirty paths, tool versions, OS and baseline commands. Check server/package.json, Dockerfile, docker-compose*.yml, .env.example, .github/workflows, docs/release.md and README.md. Compare current changes against the planning SHA. Update ownership for drift and preserve a diff summary.
2. Create progress.md and the compat runner's inventory and reference modes. Enumerate routes, TypeScript files, tests, environment variables, SQL initialization sites, external commands and timers. Start with the 87 non-test TypeScript files and 58 test files under server/src. Include the web tests located in logic/. Track each handler by method and template, never by line alone.
3. Build the fixture launcher and test it twice with a simple health and seeded library read. Verify fixture reset and cleanup after a forced failure. Record Node startup, idle RSS, scan wall time, search latency and first playable segment on fixed inputs. Keep measurement scripts for V2.

### F1 — Rust crate, configuration, storage and runner

1. Scaffold the crate and lockfile. Implement typed configuration mirroring index, db and every module-level environment read. Test absent, blank, explicit and invalid options. Derive test paths from a fresh temporary root. Provide clean shutdown and injected process, HTTP and time dependencies.
2. Reproduce openDb in library and initialization in app, auth, agents, books, collections, comics, edits, games, invites, libraries, photos, playlists, podcasts, recordings, remotes and webhooks. Include person_bio, indexes, defaults, seeds, settings keys, old profile migrations and additive columns. Search again for SQL outside these files. Preserve database identities and existing data formats. Use WAL on disk, foreign keys and the 10000 ms busy timeout. Test in-memory separately.
3. Create a clean fixture, old pre-profile fixture and populated current fixture using TypeScript. Make consistent closed copies through SQLite backup or snapshot APIs. Compare schema metadata, indexes, foreign keys, logical rows and generated IDs after two Rust starts. Run integrity_check and foreign_key_check. Reopen a Rust-written copy in TypeScript and confirm reads and writes. No irreversible schema change.
4. Implement compare mode, case mapping, failure summaries, timeout cleanup and per-side variable binding. Prove comparator sensitivity with a deliberately mismatched test fixture. Keep that assertion as a harness test. F2 supplies the first live Rust HTTP comparison.

### F2 — HTTP shell, static UI and API description (2)

Replay F0's health recording against the Rust fixture binary. Add alias, static and error cases. Wire the same mandatory replay check into the runner for each subsequent route task.

Build the router with per-route metadata, static web root, index, ETag revalidation, no-cache, baseline headers, proxy settings, body parsers and reference errors. Match version-prefix rewriting before route policy. Implement health and openapi from registered endpoints using openapi.ts. Compare only implemented paths during development and require the full spec in V1. Test unknown API versus static responses, HEAD, query preservation and alias boundary. Keep incomplete servers loopback-only in tests. Install A1 policy before exposing any protected operation.

## Identity and permissions

### A1 — Request policy, profiles and devices (8)

Port index first-run admin handling, auth, logic/profile, logic/ratelimit and app hooks. Preserve legacy migration, synthetic first-run behavior, saved device identities, signing formats, expiry and settings. Centralize PUBLIC_ROUTES, admin/manager/device rights, profile selection, kids restrictions and direct-listener policy. Public classification alone never replaces handler-specific checks. Implement me, profile and device operations. Build a reusable role matrix with two separate profiles. Verify isolation, profile deletion effects, revocation, persistence and denials across both prefixes. Redact sensitive test output.

### A2 — Pairing and invites (7)

Port invites and pending pairing state. Drive creation, pending poll, approval, successful poll and paired request using fresh values. Check expiry, capacity, one-time delivery, invite use and revocation against auth and app tests. Exercise rate-limit reset with a controlled clock.

### A3 — PINs and handoff (7)

Port logic/pin, admin and profile PIN operations, handoff creation and retrieval. Test existing stored formats, change and clear, wrong profile, expiry, replay behavior and restart semantics. Verify role matrix again after enrollment.

## Libraries and metadata

### S1 — Roots, library management and scanning (9)

Treat S1, M1, M2 and M3 as one implementation group. Complete all four together before S2. Reuse the wave 3 domain code and the wave 4 scan worker.

1. Port categories, ownership, root checks, browse, rename and removal in libraries. Preserve selection and visibility filters. Keep inaccessible roots distinct from empty ones.
2. Port library scan, logic/filename, title, fuzzy and the category-specific scanners used by scanAll, including music videos, books, photos, games and comics. Bring forward required discovery code from M1–M3. Preserve IDs, relative paths, missing flags, timestamps, counts and progress across rescans.
3. Replace scanWorker with a bounded background worker and shared in-flight result as in scan. Test simultaneous scans, offline mounts, recovery, repeated scans and a concurrent health request. Repeat with an active stream after P2. Keep the five-second storage timeout where app uses it.

### S2 — Probe and metadata (3)

Implement jobs, logic/probe, tmdb, markers and art dependencies. Reproduce ffprobe invocation, chapter and track parsing, lazy probe, batch limits, local artwork, manual match overrides and refresh. Use recorded synthetic provider responses and generated files. Verify unmatched, retry, corrupt file and rescan behavior with SQL comparisons.

### S3 — Analysis jobs (4)

Port detect, logic/fingerprint, duplicates, loudness and truncated. First compare fingerprint bytes and commonRun indices for silence, shifted intros, ties, partial frames and no match. Then compare marker times, loudness and issues after real FFmpeg runs. Preserve manually edited markers and batch behavior according to reference tests. Benchmark analysis independently.

### S4 — Edits and file mutations (7)

Port edits, rename, logic/rename, uploadName and app upload/delete handlers. Preserve streaming upload, naming, collisions, edits, merge/split and associated DB updates. Use only disposable writable fixture trees. Compare before/after trees and rows for success, partial upload, missing file, read-only storage and failed moves. Verify unrelated siblings remain intact.

## Catalog and profile state

### C1 — Browse and search (11)

Port media, logic/similar, upnext and related queries. Cover movies, facets, shows, episodes, people, albums, videos, search, detail and next. Preserve precise key encoding, ordering, grouping, pagination, filter combinations, missing items, metadata and per-profile visibility. Exercise duplicates and equal sort keys.

### C2 — Home and viewing state (13)

Port continue, logic/progress, home, settings, history, watchlist, watched and resume writes. Check partial playback, completion threshold, rewatch, continue dismissal, history deletion and next episode. Compare immediately and after restart for two profiles. Repeat playback-related webhook assertions after X3.

### C3 — Collections and playlists (15)

Port collections and playlists. Cover CRUD, item membership, duplicate handling, explicit order, missing items, cross-profile visibility and deletion cascades. Verify readback after restart.

## Playback

### P1 — Playback decisions and activity (2)

Implement logic/playback, langpolicy, limits, demuxer and the complete app playback handler. Preserve default and supplied capabilities, track selection, profile hours, height, stream slots, forced encoding, seek, cast base and session replacement. Port HlsManager start, encoder detection and argument builders from hls here. Test selection and activity with a controlled process runner and actual short files. Verify all generated URLs end to end in P2 and P3 before closing playback.

### P2 — Direct streams and HLS (3)

1. Implement signed and authenticated file responses. Compare GET and implicit HEAD, full, bounded, open-ended, suffix and unsatisfiable ranges, MIME, length and actual bytes. Use the observed TypeScript behavior even where framework defaults differ.
2. Implement session registry, output directories, manifest and segment serving, wait deadlines, last access, sweep, explicit stop and shutdown. Preserve encoder fallback and failure reporting. Test two sessions, seek replacement, early disconnect, missing input and child exit. Check no stale child or orphan session remains after cleanup.
3. Run generated media through software FFmpeg. Fetch a manifest and referenced segments, decode and verify audio/video. Repeat while scanning. Compare first-segment time and peak memory. Test hardware argument construction locally and track actual acceleration separately.

### P3 — Associated media and offline files (11)

Port trickplay, logic/trickplay, download, lrc, art, subtitles, chapter/marker reads and edits, lyrics, cached images and offline downloads. Assert link lifetime, content disposition, poster sizes, cache hits, sprite geometry, subtitle text and missing-data fallback. Recheck P1 links using unchanged web/player.js expectations.

## Other media

### M1 — Books and comics (8)

Port books, comics and logic/epub. Reuse epubfixture. Test metadata, archive member paths, MIME, page ordering, signed resources, missing or malformed archives, cover and separate reading progress. Verify scan counts from S1.

### M2 — Photos (3)

Port photos and logic/exif. Compare albums, timestamps, ordering, original and resized content, orientation, cache reuse and absent EXIF. Verify access for private libraries.

### M3 — Games (5)

Port games, supported system metadata, gamefile, state upload and retrieval. Compare exact bytes, state size boundary, empty state, persisted profile separation and the unchanged web/emu.js contract.

## Providers and automation

### X1 — Video search (1)

Port youtube and search handler. Compare query validation, provider result mapping, empty and failed responses using local fixtures.

### X2 — Podcasts and audiobooks (8)

Port podcasts, logic/rss, ssrf, LibriVox and episode audio. Preserve outbound request policy and guard tests. Use injected fixture transport. Test feed refresh deduplication, subscription deletion, progress, redirects, audio ranges and failure cleanup.

### X3 — Scrobbling and webhooks (6)

Port logic/scrobble, webhooks and stop tracking. Cover registration, settings, events, payload ordering, duplicate suppression and idle timeouts using local collectors. Exercise C2 and P1 flows. Confirm unavailable receivers do not block playback and timers close cleanly.

### X4 — Disc import (2)

Port rip and logic/discid. Test disabled operation, disc metadata, naming, subprocess arguments, progress, cancellation and partial failure with a fake drive and real generated audio. Keep physical-drive validation separate. Leave the desktop ripper unchanged.

## Network storage and agents

### N1 — Desktop agent protocol (11)

Port agents, AgentHub and app relay routes, including explicit HEAD and GET outside /api. Consult desktop/agent.js and agent.test.js. Cover registration, key rotation, long polling, job completion, relay ranges, folder lifecycle, HDHomeRun discovery, timeout, cancellation and disconnect. Run unchanged desktop agent against a loopback server and synthetic share. Recheck integration after N2 and L2.

### N2 — Remote shares (4)

Port remotes and Mounts. Preserve configuration formats, masked responses, mount startup, retry and unmount behavior. Exercise offline S1 and P2 paths. Mirror .github/workflows/ci.yml rclone job with disposable WebDAV and FUSE on Linux. Read a real file, disconnect, recover and verify cleanup. Record a blocked real mount separately if unsupported.

## TV and DVR

### L1 — Generated channels (9)

Port tv and logic/channel. Verify generated and manual schedules, favorites, timezone and day boundaries, guide windows and now-playing selection with fixed clocks. Compare channel ordering and per-profile state.

### L2 — Live providers (10)

Port live, livenet, logic/m3u, xmltv, xtream, hdhr and discovery. Test source lifecycle, tuning data, disabled channels, EPG offsets, radio checks and partial refresh failure. Implement hourly refresh for enabled sources older than 12 hours. Simulate ticks and retry. Verify agent-backed tuner behavior.

### L3 — Live playback (2)

Port icy, live stream resolution, hls live arguments, track parsing, source tags, limits and now-playing. Use a local finite feed plus disconnecting provider. Verify manifest updates, stream replacement, station metadata, unavailable sources and slot release. Share the session manager with P2.

### L4 — Recording (4)

Port recordings and logic/recordings. Implement one-off and recurring rules, padding, conflict handling, retention, restart recovery, immediate starts and 15-second ticks. Share source limits with L3. Record a local fixture into temporary Recordings, probe it and verify completion triggers scan. Test cancellation, full storage and shutdown with an active child.

## Administration and operations

### O1 — Backup and storage (4)

Port backup, dbbackup, offsite and storage reporting. Distinguish JSON state export/import from full SQLite backup. Test cross-runtime round trips, failed import, startup and daily copies, newest-seven retention, offsite copy and PUT outcomes, backup_last and five-minute health heartbeat. Use a local sink. Restore a closed snapshot and verify profiles, watch history and library state.

### O2 — Updates and client distribution (7)

Port update and app release handlers for TV, phone and desktop. Use fixture release metadata and tiny synthetic assets. Match version checks, redirects or streamed bytes, MIME, file names, caching, availability and per-route permissions. Never publish or install an update.

### R1 — Direct listener and endpoints (4)

Port direct, directctl, directtls, directmap and logic/net. Read docs/direct-access.md and direct-access-test.md. Preserve listener identity, endpoint advertisement, certificate lifecycle, saved state, mapping renewal and retry. Cover PCP, NAT-PMP and UPnP fallback. Verify library support before choosing dependencies. Use local test certificates, mock DNS, ACME and gateway adapters. Exercise the real TLS listener on loopback and compare permissions. No live DNS, ACME issuance or gateway changes.

### R2 — Provider configuration (7)

Port cloudflare, pangolinctl and TMDB key settings. Preserve settings precedence, validation, redaction, setup, persistence and failure behavior. Test with local API doubles and fixture credentials. Keep the TV DNS filter setting separate from Cloudflare record management. The TV client resolves its own requests. Reuse provider adapters across R1 and R3 where applicable.

### R3 — Tunnels and Tailscale (10)

Port tunnel, tailscale and domain handlers. Preserve quick and managed modes, status parsing, state directories, saved restart, disconnect and token deletion semantics. Test process start, exit, failure, reconnect and shutdown using controlled local binaries. Verify service arguments without connecting to a real account.

### O3 — Production lifecycle

Wire index completely. Audit every environment variable, default path, startup order, worker, shutdown hook and periodic task against F0. Restore enabled integrations once, propagate cancellation and stop children. Test a clean start, second start, missing optional tools, interrupted backup, SIGTERM while active and immediate restart. Use disposable container data with no live network integrations.

## Acceptance and release candidate

### V1 — Close coverage

Require the reference and Rust replay totals, independent case mappings for every route, all cross-task reruns and the D1–D8 evidence. Fail on unaccounted routes, empty recordings or skipped required checks. Preserve the reports for V3.

Run inventory, full comparison, original suites and Rust gates from README.md. Verify both API prefixes, static resources, relay, implicit methods, roles and OpenAPI. Reconcile every test and module, including logic helpers and integration tests. Search for unimplemented code, placeholders and unintended Node dependencies. Exercise the actual web client through sign-in, browse, playback, seek, progress, resume and logout. Check desktop agent/upload and Android client request fixtures. Report actual device checks separately. Recheck upstream drift.

### V2 — Operational evidence

Repeat F0 on identical inputs, concurrency and hardware with release builds. Record versions, sample counts, median and tail latency, idle/peak RSS for server and full process tree, scan time, time to first segment, CPU and image size. Run at least three comparable trials and a repeated play/stop soak. Check child counts, temp space and DB integrity after faults. Investigate regressions and describe tradeoffs. Do not infer speedups from language choice.

### V3 — Package and rehearse rollback

Apply the replay protocol to the packaged build after the image is built. Include pinned record/replay steps in CI. Keep the existing TypeScript deployment default.

1. Add server-rust/Dockerfile, an opt-in compose override with a distinct local image tag and documented native Windows launch. Retain web assets, non-root volume access, ports, data paths, FUSE, optional devices, FFmpeg/ffprobe, rclone, cdparanoia, Mesa, CA certificates, cloudflared and Tailscale. Replace the Node health command. Check .dockerignore and image contents. Never bake local databases or credentials into images.
2. Extend CI alongside existing jobs with locked Rust gates, Linux comparison, WebDAV, software playback and Windows checks. Prepare local or CI build validation for linux/amd64 and linux/arm64 matching release.yml. Keep release publishing and default Compose selection unchanged. Test the image with no Node runtime and no source mount.
3. In an isolated Compose project create a populated Node volume, stop writers, snapshot DB and relevant state, boot Rust on a clone, play and save progress, then stop Rust. Boot Node on the updated clone and verify new progress. Separately restore the original snapshot to another fresh volume and verify pre-migration state. Never run two schedulers on one volume. Document restore data-loss window and preserve post-switch data.
4. Deliver exact build, launch, health, switch-back and restore commands tested on those volumes. Include remaining manual checks for hardware, accounts and devices. Record the final status in progress.md. End at a verified local release candidate or a precise list of unresolved IDs.
