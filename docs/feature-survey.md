# Feature survey: what the reference app offers vs. what we have

Sources: (1) two passes of screenshots of the reference desktop app's own UI on 2026-10-12 (second pass scrolled one wheel click at a time and opened every filter menu and the player settings); (2) the Rea module-name scan in `rea-notes.md`. Behaviour and layout only. Pro, pairing, Settings, Profile and Inbox screens were not opened, and the live-TV section was not entered. Not seen: the video picture itself (it is rendered by a native layer and shows black in screenshots), fullscreen, and the pop-out/mini-player icons' own menus.

## What the UI shows

**Shell:** dark theme; left rail (Home, Movies, a live-TV section; Profile / Inbox / Settings at the bottom); global search bar; back button; notification bell; library-folder button; account avatar; native menu bar. A floating **mini-player** (title, fullscreen, settings, seek bar) stays in the corner when you leave the player page, so playback survives navigation.

**Home** (top to bottom): greeting; library card (item count, total runtime and size, library source path with free/total disk space, per-type tile with "N in progress"; device chips showing where playback can go); Recently Added (NEW badges); a rail per library type with "See all"; **History** rail with thin progress bars under posters and "See all".

**Movies** (top to bottom): rotating hero (backdrop, logo art, year, runtime, synopsis, Watch Now); studio-logo rail (acts as a filter); filter bar; Continue Watching (count badge, progress bars); Recently Added; All Movies grid with "No Poster" tiles for unmatched files.
Filter bar: a layout toggle plus
- Genre: dropdown built from genres present in the library
- Decade, Min Rating, Rating, Language
- Resolution: multi-select (2160p / 1080p / 720p)
- Watch status: All / Unwatched / Watched
- Group by: Genre / Collection / Decade / Rating
- Sort: Shuffle / Most Popular / Best Quality / Newest First / Oldest First / A-Z
- a result count chip ("Movies (5)")

**Title page** (top to bottom): backdrop with big play (trailer); poster; logo art; year, runtime, director; genre chips; Watch Now, Watchlist, add-to-playlist, overflow menu; **resume prompt** ("Continue where you left off", Resume 0:30 / Start Over); full synopsis; **More like this** ("from your library"); **Cast** (round headshots + character names); **Crew** (producers, writer, director, composer; initial-letter placeholder when no photo); **Studios**; **Details** table (year, genres, director, tagline, runtime, TMDB rating and votes, original language, TMDB id link, audio tracks, subtitle tracks including hard-of-hearing, file name, path, size, date added). Clicking a Continue Watching card skips the title page and opens the player at the saved position.

**Player** (embedded at the top of the title page): title, close; top-right icons for pop-out, fullscreen, cast, settings, mini-player, volume (slider + mute); large centre transport (back, play/pause, forward) with a "Pause (Space)" tooltip; seek bar with elapsed and total time. Settings panel:
- Display: Fit to screen / Fill screen
- Quality: Original (direct play), plus transcode options when needed
- Subtitles: Off + one entry per track (e.g. British, British / SDH, Canadian, Canadian / SDH)
- Audio: track list, with a note when the file has only one
- Audio output: Autoselect + each system device (+ AirPlay note on macOS)
- Speed: 0.5x, 0.75x, Normal, 1.25x, 1.5x, 2x
- Cast: searches the LAN for TVs

**Errors:** plain-language message with a "Technical details" expander and Dismiss (seen when the media share was offline).

**Behaviour notes:** resume position is written continuously (it moved by one second per visit); the library lives on a network share; hover zooms cards.

## Gap analysis

| Area | Reference | Ours now | Gap |
|---|---|---|---|
| Layout | rail, hero, rails, mini-player | single grid | big |
| Watch progress, Continue Watching, History, resume prompt | yes | none | big (needs progress table) |
| Filters, sort, group by, studio filter | 9 controls + studio rail | none | big |
| Title page (cast, crew, similar, studios, details) | yes | none | big |
| Player settings (subtitle/audio track, speed, quality, output device) | yes | bare `<video>` | big |
| Artwork | poster, backdrop, logo, headshots | poster | medium |
| Metadata | TMDB: tagline, rating, votes, language, credits | tmdb id, poster, overview | medium |
| Watchlist, playlists | yes | none | medium |
| Library stats and source/disk card | yes | none | small |
| Track info from probing | audio + subtitle lists, resolution | none | medium (ffprobe already used) |
| Error UX | friendly + technical details | raw status text | small |
| Search | global bar | FTS + fuzzy | done |
| Skip intro, next episode | yes | yes | done |
| Pairing, per-device tokens | yes | yes | done |
| Cast to TVs | LAN discovery | none | later |
| Live TV, discs, games, books, podcasts | yes | none | out of phase 1 |

## Proposed order (ours, own design)
1. **Watch progress**: table `progress(device_id, media_id, pos, duration, updated)`, written every ~10 s; Continue Watching, History, resume prompt.
2. **Home and Movies layout**: hero, rails, library card, filter bar with Genre / Decade / Resolution / Watch status / Sort first.
3. **Title page**: store TMDB credits, tagline, rating, language, similar; ffprobe tracks and resolution; Details table.
4. **Player settings panel**: subtitle and audio track pick (needs track metadata), speed, display mode.
5. Watchlist; mini-player.
6. **HLS transcode fallback** (the "Quality" menu depends on it).
7. Equalizer, cast.

All artwork, names, copy and styling will be original; only the information architecture above is borrowed as an idea.

## Third pass: Settings screen (observed, view only)

Pro, pairing and licence sections were not opened. Gaming, Security and Help tabs were not surveyed (out of phase-1 scope).
Tabs seen: Pro, General, Customize, Library, Audio, Gaming, Security, Help, Beta Testing, Report a Problem, Request a Feature, Update, About.

- **General**: manage profiles; crash/error report opt-in; start at login; keep computer awake while devices are paired; run in background (tray) so closing the window does not drop paired devices; "instant playback" (wake sleeping drives before play).
- **Customize**: display size (percent zoom); background themes (artwork-blur, animated brand, night, OLED black, light); group Movies/Shows into rows or one long list; toggles for Recently Added row, Continue Watching row, watchlist row on grids; separate Anime library; combine Movies and Shows on one page; AmpTV channels built from the library; live-TV provider (M3U/XMLTV), not planned; default audio language (prefer a language / original) and subtitle policy (off, only when audio is not in your language, always, learn from last pick); Edit Mode (click a poster to fix title/artwork/match); offer to rename files after a manual match.
- **Library**: watch/listen history (view/clear); find duplicate songs; library issues (missing or unplayable files); refresh details and artwork; account state kept in one local file with automatic backup and a "move it from here" action.
- **Audio**: volume leveling; equalizer with presets (Flat, headphones, Late night, Vocal boost, Bass enhancer, Classical, Rock, Jazz), 3 simple sliders plus a 10-band mode; scrobbling to Last.fm/ListenBrainz.

### Backlog from this pass (ranked for my build)
1. Default audio/subtitle language policy (server-side pick of tracks; setting stored per household).
2. Continue/Recently-added/watchlist row toggles and display zoom (client settings).
3. Library tools: history clear, library issues list (soft-deleted/unprobeable), duplicate finder, manual match/edit mode.
4. Audio: volume leveling (ffmpeg loudnorm or ReplayGain tags) and EQ (Web Audio BiquadFilter chain in the web player).
5. Tray/start-at-login/keep-awake: Docker handles background; keep-awake is a host concern, document only.
6. Later: scrobbling, themes, anime split, combined Watch page, channels (AmpTV equivalent).

### Settings pass 2 (slow re-survey, view only; remaining tabs)
- **Library extras**: backup/restore of the whole state to one file ("save a copy now" / "restore from a copy"); offline-metadata mode (export all details+artwork to a chosen folder and read from it); clear cache; factory reset (danger zone, media files untouched).
- **Customize extras**: Live TV via M3U playlist or provider login plus optional XMLTV guide (out of scope); kids profiles hide it.
- **Audio extras**: scrobbling via pasted code (ListenBrainz) or key+secret (Last.fm).
- **Gaming**: per-console BIOS drop zone (out of scope).
- **Security**: optional admin PIN guarding the admin profile and what others see. Idea: PIN on Settings/pairing screens.
- **Help**: 3-step onboarding (add library, mobile app, TV) and a "how to organize files" guide: Movies any folder with year in name `Title (1999).mkv`; Shows one folder per show, `S01E01` marker; Music read from tags; Audiobooks one folder per book.
- **Update**: version check. **Beta/Report/Request**: feedback forms (skip). **About**: legal and open-source attributions (we show TMDB attribution; add a licenses page for hls.js).

Backlog additions: backup/restore export, admin PIN, clear-cache action, licenses page.

### Profiles & devices screen (observed, view only)
Sections named in its header: admin controls, add devices, remote access, library sharing, privacy controls, family & guests, remote invites (last three involve the paid remote feature; not opened).
- **Admin profile** (name editable, badge ADMIN, SWITCH to change active profile): "controls every profile below". Actions: add a device, create remote invite, privacy controls, create a profile.
- **Devices per profile**: list with name, date added, Remove; per-device toggle "works away from home" (remote allowed); per-device library scope ("1 of 1 library").
- **Extra profile (Kids)**: badges READ-ONLY and a content cap ("PG-13 and under"); own devices; Permissions panel = tap each library to allow/hide it ("Select all" / "No access"); Delete profile.
- **Privacy controls**: libraries marked shared reach every newly paired device automatically; unshare one and it stays hidden until granted per device.
- Profile = watch history/resume/watchlist owner; kids never see live TV.

Backlog (mine, after the single-household phase-1): profiles table; per-profile history/watchlist; device -> profile binding; per-profile library allow-list and max rating (needs TMDB certification); read-only flag; optional admin PIN. My current model is one household profile, so this needs a schema change: add `profile_id` to history/watchlist/devices.

### AmpTV (observed, view only)
"Your library as a TV broadcast": virtual channels scheduled from the user's own files, playing "live".
- **Now-playing panel**: channel number, logo, name, tagline; current title with start-end clock and a progress bar ("1 h 31 min" left); live preview video in the corner with a channel bug. Buttons: Start over (restart the current programme), Open (title page), Info, Last (previous channel), Ch down / Ch up.
- **Guide**: time-grid (columns every 30 min) with one row per channel; current-time line; programmes show title, start time, year, length; "Off air until 10 PM" blocks; star to favourite a channel; nav Previous / Now / Next, "Tomorrow 8 PM", "Tomorrow morning"; Channels button.
- **Channels manager**: find a channel; per row: number (editable, up/down), logo, name, tagline, film count, Edit, On/Off. Buttons: New channel, **Reshuffle what is on**, Live TV (M3U/XMLTV, skip), Commercials (user's own adverts/bumpers, 5 s to 3 min, played only inside AmpTV).
- **Default channels**: 1 broadcast day (cartoons in the morning, films at night), 2 Late Night (horror/thriller/crime after 10 PM, off air by day), 30 Movies (every film back to back).
- **Channel editor**: name, number, tagline, logo upload or presets, logo-on-picture shown/hidden, breaks between programmes on/off; "What's on" = list of sources with time-of-day window and on/off, add shows/movies/more, see/edit every title; "How it plays": play order (episodes in order / oldest first / shuffle), keep-to filters (kind, rating, years, anime); preview of tomorrow's schedule; total titles and hours; Save/Cancel.
- Schedule is deterministic from the clock (everyone sees the same programme), sources rotate shows an hour at a time with films in between.

Backlog for mine (phase 2, after core): `channels` + `channel_sources` tables; schedule generator = seeded shuffle of the channel's items laid end to end from a fixed epoch, so "what is on at time T" is a pure function (no state, testable); `GET /api/tv/guide?from=&to=`, `GET /api/tv/now/:ch`; play via existing HLS with `start = T - programme_start`; guide grid + channel up/down in web and D-pad on TV (natural fit for the TV client). Skip commercials and Live TV.
