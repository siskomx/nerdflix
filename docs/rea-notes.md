# Architecture notes from Rea scan (study only)

Source: Rea `analyze-javascript-application` on the extracted Electron app code of the reference product. Evidence is **module/file names only**; Rea hit its result-size limits so semantic detail is mostly missing. Nothing here is copied code. Pairing, licensing, auth and crypto modules were filtered out of the summary on purpose, and the two API key files were never opened.

## Shape
- Electron main process split into many small single-purpose modules (~240), plus a `coreCjs/` folder of pure shared logic (browse filters, up-next, dedup, search index, naming rules) usable in both UI and main.
- Desktop playback goes through an embedded **libmpv** native renderer, not `<video>`.
- A LAN HTTP service (`lan*` modules) serves other devices: route errors, port ownership, discovery guard, volume roots.
- Library persisted in SQLite-style store (`libraryStore*`, schema, update, bulk) with a **separate read worker pool and a write worker**, and a mirror/view layer for the UI.
- Streaming: `hls*` modules (encode plan, route, runs, subtitles, folder keeper) and `hwEncoder` for hardware-encoder detection.
- Image subtitles (PGS/VobSub) get their own pipeline (`imageSubs/*`: mkv reader, cue index).
- Watchdogs for UI freezes and heap use.
- Out of phase-1 scope there: disc (DVD/Blu-ray), live TV/DVR, game streaming, ebooks, audiobooks.

## Ideas to carry over (my own design)
| Idea | My plan |
|---|---|
| Encode plan chosen per client capability | `decidePlayback(file, client)` → direct play / remux / transcode, then ffmpeg HLS |
| Hardware encoder detection at startup | probe ffmpeg encoders (nvenc/vaapi/qsv), fall back to libx264 |
| Image-based subtitles need special handling | burn in with ffmpeg overlay, or OCR later |
| Separate DB read/write paths | not needed with SQLite WAL at my scale; revisit if scans block reads |
| Trigram search index | SQLite FTS5 trigram tokenizer |
| "Up next" and video dedup as pure logic | keep as pure functions, unit-tested |
| Shared pure-logic package | `web/` and server could share one `shared/` TS package later |

## Batched re-run (9 batches, 0 analysis failures)
Rea was re-run on code split into 9 small folders (heap capped at 512 MB, one process at a time, 5-28 s each). The first full-app run hit result-size limits; the batched run did not. Per-module export names are available; import edges were not captured by my summary script.

Pure-logic library (`coreCjs`, 25 modules) shows which small, unit-testable functions a media library needs. Capability list only, to be written independently:
- **Title matching:** normalize titles (leading articles, roman/arabic numerals), fuzzy match (Jaro-Winkler, edit distance, token-set ratio), trigram search index.
- **Filename parsing:** release-tag stripping (codecs, containers), season/episode parsing, episode-name cleanup, bonus-feature naming.
- **Grouping:** show grouping by canonical slug, movie dedup by edition, franchise ordering, album-artist keys (strip "feat.").
- **Browse/UX logic:** filters and sort options, rails per genre/collection, featured-item rotation, studio brand filter.
- **Playback logic:** up-next resolution and skip-marker resolution (the skip-intro feature lives here).
- **Music:** radio queue builders (by artist, by decade), similarity-based recommendations.

Phase-1 mapping: `normalizeTitle`, filename/season-episode parsing, fuzzy match, `getUpNext`/skip markers, FTS5 search. Everything under `disc/`, `game*`, `liveTv*`, `myTv*`, `cast*` is out of scope.
