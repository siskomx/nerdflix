# All libraries on web, Windows and Android

## Choose how this device works

| Mode | What happens |
| --- | --- |
| Client only | Browse the remote libraries you have paired. Returning to client mode stops the local host. |
| Host this device | Open media from folders you grant to the local server. It starts on this device only. |
| Mesh | Use All libraries to browse this device together with paired remote libraries. Each source keeps its own media, permissions, progress and watchlist. |

Mesh combines results on the client. It does not copy libraries by itself, share credentials between servers or publish a remote library through the local host. To let another client reach this device, separately enable **LAN sharing** on a trusted network and approve the pairing code on the host. Keep LAN sharing off for local-only use.

## Windows hybrid preview

Launch the extracted Windows hybrid package with **Start Nerdflix.cmd**. For a development build, set `NERDFLIX_HYBRID_WEB` to the absolute path of the updated `web` directory before launching the hybrid executable.

Open **Settings · Servers** from the tray. Connect and sign in to remote libraries in client mode first. Choose **Host this device** or **Mesh**, save the mode, then **Start hosting** and grant access to your media. Use **All libraries** in mesh mode to select paired libraries. For LAN sharing, select the private IPv4 address of the local network interface and the port. Revoking a device ends its open streams within seconds. Other devices keep watching.

Sharing returns when Nerdflix starts again, with the same address and port, until you choose **Stop server**. Turn on **Start Nerdflix with Windows and share again** to do this after every sign-in. It is off by default. With FFmpeg installed, the PC converts videos that a guest's player cannot read and serves embedded subtitles.

A saved server can have **Other addresses**, such as its Tailscale name or domain. Nerdflix prefers the home network address and uses another one when that does not answer. Each address asks you to sign in once. Add only addresses of the same server.

## Web

Serve the updated web assets on each server. Open **Settings → Servers**. Enter a trusted server address including its port and choose **Add server**. Allow the pop-up, sign in if prompted, verify the requesting origin and choose **Allow**. Keep the tab open and choose **All libraries** to browse. You can also return through **Profile → All libraries** (`#/libraries`). Reloading the main page reconnects by itself while the approved tabs stay open. After you close the browser, choose **Reconnect** in Settings → Servers and approve again. Browsers can combine approved servers. Starting a server requires a hosting-enabled native app.

Approval lets the requesting site read catalog results and progress, open titles, and change your watchlist. Each server keeps its own credentials. Use **Disconnect** to end sharing. Signing out or switching browser profiles also disconnects the link.

## Android TV and phone

For files on the TV or a USB drive, select **Device** and press OK, or choose **Device library** before pairing. This works without hosting.

In the hosting-enabled app, open **Servers** in Settings, or choose **Host this device** on the initial TV connection screen. Choose **Add read-only library**, select a folder, choose **Start hosting**, then **Open local library** or **Mesh**. To use mesh, pair a remote library first. Use **Stop hosting and switch to Client only** when finished. Android hosting runs while Nerdflix is visible. It is unsuitable for unattended background service.

Open **Libraries → All libraries** and select the profiles to include. TV keeps its PIN check on the owning server. The phone uses paired, unlocked adult device profiles and opens each title in that library's WebView. Add or remove a title using the Watchlist action for its source. From a phone title opened in All libraries, use Back to return to the native library list.

## Save a copy

**Save a copy** on a film or episode asks its server for a temporary link, then your own server fetches the original file into the library folder that you choose. **Save episodes** opens a series to choose from. It is available on the web, Windows and TV. The phone's All libraries has no admin libraries to save to.

- The owner allows copying per profile in **Settings → Account & profiles → Allow copying**. It is off by default, and a kids profile can never copy. Turning it off stops copies in progress. Finished copies stay.
- You need to be an admin or manager of the server that saves the file, and an admin allows each new server once. **Settings → My libraries → Servers you copy from** removes one.
- The saving server connects to the other one itself, at the address that your app uses for it. If only your device has Tailscale, or the library is shared only on its own device, the copy cannot start.
- Files arrive in checked pieces. A copy continues after a lost connection or a restart, and a stopped one keeps what has arrived until you choose **Retry** or **Clear** under **Video → Add-ons**.
- Subtitles inside the file come along. Separate subtitle files do not.

## Shared behavior

- Home, Continue watching, Watchlist and search use the selected sources. Choose **Retry** on an unavailable library or **Refresh** to update the selected libraries. When you return from playback, the view refreshes the owning source and keeps the rest of the results. A connected browser tab can also notify the view when its saved progress changes.
- **See all** on Movies or Series lists the complete libraries. A warning shows which library is offline or runs an older version.
- Movies, series and episodes with matching TMDB IDs group together. A series that is on several servers opens one page with the episodes of all of them. Episodes also need matching season and episode numbers. Choose the source under a title before opening it or editing its watchlist status. Items without a reliable match stay separate.
- Titles open in the source player. Each copy displays the latest progress and Watchlist status from its own server and profile, including rewinds or resets. Finishing a copy can remove it from Continue watching while another copy remains.
- Use an unlocked adult profile. Admin sessions with an admin PIN are excluded.

## Build and diagnostics

The manual [hybrid artifact workflow](../.github/workflows/hybrid-artifacts.yml) builds a Linux AMD64 Rust Docker archive, a portable Windows hybrid app, and separate Android TV and phone hostDebug APKs. The APKs use the isolated `.host` application IDs. This workflow uploads CI artifacts only. Standard tag releases still use the TypeScript server, Electron installer and regular Android apps.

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
