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

## Recommended, not done

1. Search opens with focus on the header icon; put focus on the first key so typing can start straight away.
2. Moving down from the Movies tabs lands on a middle genre chip, not "All". Focus should enter a row at its first item.
3. Focus rings differ by area (white, green, red). Use one ring colour.
4. The focus ring on the movie details tabs ("More like this") is clipped on the left edge.
5. Settings sidebar: the open section is only a thin green bar; focus and selection look alike. Make the open section a filled row.
6. Player icons (audio, subtitles, settings) have no labels. Show a label for the focused icon.
7. (Checked: the badge already has a dark gradient; the overlap seen was text baked into one poster image.)
8. (Done, see above.)
9. The same movie can appear twice when two files exist in the library (data duplicate, not a UI bug). Consider merging variants into one card.
10. The app reopens on the last tab used instead of Home; say so in the startup-screen setting.
