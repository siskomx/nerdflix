# All libraries on Windows and web

## Windows hybrid preview

Sign in to each server first. From the tray choose **Switch server → All libraries**, then select the saved libraries to include. Select a library again to remove it from the view. **Back to connections** clears the selection.

For local media, launch the hybrid build with `NERDFLIX_HYBRID_WEB` set to the absolute path of the updated `web` directory. Start **This device** in the connection window before selecting it in All libraries.

## Web

Serve the updated web assets on each server. From your profile menu open **All libraries** (`#/libraries`). Enter a trusted server address including its port and choose **Add server**. Allow the pop-up, sign in if prompted, verify the requesting origin and choose **Allow**. Keep the tab open. Reloading the main page ends the connections.

Approval lets the requesting site read catalog results and progress, open titles, and change your watchlist. Each server keeps its own credentials. Use **Disconnect** to end sharing. Signing out or switching browser profiles also disconnects the link.

## Shared behavior

- Home, Continue watching, Watchlist and search use the selected sources. Choose **Retry** on an unavailable library or **Refresh** to pick up changes after playback.
- Movies and episodes with matching TMDB IDs group together. Episodes also need matching season and episode numbers. Choose the source under a title before opening it or editing its watchlist status. Items without a reliable match stay separate.
- Titles open in the source player. Progress and watchlists remain on that server. No database migration or media copy is required.
- Use an unlocked adult profile. Admin sessions with an admin PIN are excluded.

## Focused check

Run `node server/scripts/combined-smoke.mjs` with Chrome and `playwright-core` available. Set `NERDFLIX_TAURI_BIN` to the hybrid executable to exercise Windows instead. The check uses two temporary loopback servers and synthetic sessions with colliding media IDs. It verifies duplicate grouping, partial failure, retry, source selection, watchlist ownership and title routing.
