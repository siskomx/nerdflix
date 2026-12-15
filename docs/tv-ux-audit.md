# TV usability audit

Walked every top-level screen of the Android TV app with a remote (Home, Movies, Series, Live TV, My Library, Browser, Search, Settings, profile menu, movie details, player) on a real TV.

## Fixed

| Finding | Change |
|---|---|
| A finished title showed "0 min left" on the Home hero and cards | The label is hidden when nothing is left. |
| Settings sidebar truncated "Appearance & playb…" | Renamed "Look & playback". |
| Saved libraries and the profile menu showed a truncated URL (`http://…25…`) | They show the bare host. |
| My Library had a "Browser" chip that duplicates the top-level Browser tab | Removed. |
| "This TV: Server stopped / Set up hosting" was jargon | Now "Not sharing", "Start sharing" and "Share this TV's media with other devices on your home network". |

| Search opened with focus on the header icon | Focus now starts on the first key. |
| Moving down into the genre chips landed on a middle chip | Chip rows (Movies, Series) take focus on "All" first, then remember the last chip. |
| Focus rings were white, green or red depending on the area | Buttons, cards, cover flow and player controls all use one white ring. |
| Details tabs ("More like this") had the ring clipped on the left | The tab row has padding for the ring. |
| The open Settings section was only a thin green bar | It is now a filled row, apart from the white focus ring. |
| Player icons had no labels | The focused icon shows its name (for example "Audio: English", "Subtitles: Off") next to it. |
| The startup setting did not say what it does | It now says Nerdflix opens on that screen each time. |
| "1 servers" | Singular when there is one. |

## Left alone

- The same movie can appear twice when two files exist in the library (data duplicate, not a UI bug). Merging variants into one card is a larger change.
- The badge overlap seen on one poster is text baked into the poster image.
