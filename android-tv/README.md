# Google TV client

Native Kotlin, Jetpack Compose for TV (`androidx.tv:tv-material`), Media3/ExoPlayer, D-pad focus.

What works: pair by code, home rails (continue watching, recently added, movies), playback (direct or HLS as the server decides), resume and progress saving.
Layout follows the web header: logo + Home, Movies, Shows, Music, Watchlist, History tabs (focus opens a tab), hero on Home, poster grids, album track list. Not yet: books, TV guide/channels, search, subtitles/audio picker.

## Pair
1. Open the app, enter the server address (`192.168.1.20:8080`, or the tailnet name), choose *Pair this TV*.
2. In the web app open Settings, Devices and approve the 6-digit code (choose a profile for the TV).

## Build
Needs JDK 17 (Gradle 8.13 cannot read newer Java versions) and the Android SDK (platform 36).

```bash
cd android-tv
JAVA_HOME=<jdk17> ANDROID_HOME=<sdk> ./gradlew assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

The server must be reachable from the TV: set `BIND=0.0.0.0` for LAN use, or use the tailnet name over https.

## Release APK

`./gradlew assembleRelease --offline` (JDK 17) builds `app/build/outputs/apk/release/app-release.apk`, signed with `release.keystore` using `keystore.properties` (both git-ignored; back them up, since a new keystore means uninstalling before updating). Without `keystore.properties` the APK is unsigned. Copy it to `dist/home-media-tv.apk` and sideload: `adb connect <tv-ip>:5555` then `adb install -r dist/home-media-tv.apk`, or put it on a USB stick and open it with a file manager on the TV.

## Updating without adb

From v0.2 the app checks the server for a newer build on launch and shows an "Update" button above the tabs; Android still asks to confirm the install (and, once, to allow installs from this app). To publish: bump `versionCode`/`versionName` in `app/build.gradle.kts`, run `assembleRelease`, then `sh deploy/publish-tv.sh root@<unraid>`. The first install of v0.2 must still be done with adb.
