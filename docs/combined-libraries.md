# All libraries on web, Windows and Android

## Windows hybrid preview

Sign in to each server first. From the tray choose **Switch server → All libraries**, then select the saved libraries to include. Select a library again to remove it from the view. **Back to connections** clears the selection.

For local media, launch the hybrid build with `NERDFLIX_HYBRID_WEB` set to the absolute path of the updated `web` directory. Start **This device** in the connection window before selecting it in All libraries.

## Web

Serve the updated web assets on each server. From your profile menu open **All libraries** (`#/libraries`). Enter a trusted server address including its port and choose **Add server**. Allow the pop-up, sign in if prompted, verify the requesting origin and choose **Allow**. Keep the tab open. Reloading the main page ends the connections.

Approval lets the requesting site read catalog results and progress, open titles, and change your watchlist. Each server keeps its own credentials. Use **Disconnect** to end sharing. Signing out or switching browser profiles also disconnects the link.

## Android TV and phone

Open **Libraries → All libraries** and select the profiles to include. TV keeps its PIN check on the owning server. The phone uses paired, unlocked adult device profiles and opens each title in that library's WebView. Add or remove a title using the Watchlist action for its source. From a phone title opened in All libraries, use Back to return to the native library list.

## Shared behavior

- Home, Continue watching, Watchlist and search use the selected sources. Choose **Retry** on an unavailable library or **Refresh** to update the selected libraries. When you return from playback, the view refreshes the owning source and keeps the rest of the results. A connected browser tab can also notify the view when its saved progress changes.
- Movies and episodes with matching TMDB IDs group together. Episodes also need matching season and episode numbers. Choose the source under a title before opening it or editing its watchlist status. Items without a reliable match stay separate.
- Titles open in the source player. Each copy displays the latest progress and Watchlist status from its own server and profile, including rewinds or resets. Finishing a copy can remove it from Continue watching while another copy remains.
- Use an unlocked adult profile. Admin sessions with an admin PIN are excluded.

## Build and diagnostics

The browser lazily loads the checked-in Wasm JS and binary from the same origin. Both server images and Android host assets include these files through the existing web directory copy. To regenerate them from the locked Rust sources, install the `wasm32-unknown-unknown` Rust target and put `wasm-bindgen-cli` version `0.2.123` on PATH. Run the following from the repository root.

```powershell
rtk proxy powershell.exe -NoProfile -File library-core/wasm/build.ps1
```

Windows builds the core through the local Tauri setup command. Chromium and WebView2 expose the active engine on the All libraries element through `data-library-engine`. The shared renderer uses its JavaScript compatibility engine if the Rust binding is unavailable.

Android builds the client library separately from the opt-in host. With Android NDK 29.0.14206865 and the `aarch64-linux-android`, `x86_64-linux-android` and `armv7-linux-androideabi` Rust targets installed, stage the native libraries before running Gradle.

```powershell
rtk proxy powershell.exe -NoProfile -File library-core/jni/prepare.ps1
```

Both apps package the staged libraries in ordinary debug and release APKs. Host APKs also apply their existing host ABI filters. Builds with no staged library and devices without a supported library use the Kotlin fallback. The `NerdflixLibraries` log reports the engine when the adapter first loads.

## Focused check

Run `node server/scripts/combined-smoke.mjs` with Chrome and `playwright-core` available. Set `NERDFLIX_TAURI_BIN` to the hybrid executable to exercise Windows instead. The check uses two temporary loopback servers and synthetic sessions. It verifies the active Rust engine, duplicate grouping, retry, source selection, Watchlist ownership and title routing. With `--progress-only`, it verifies that a remote progress notification in Chrome or a return to setup in WebView2 refreshes only that source, preserves other copies and accepts a rewind and completion. Physical Android playback and remote-control focus still require device acceptance.
