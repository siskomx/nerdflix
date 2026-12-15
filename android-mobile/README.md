# Phone/tablet client

A thin Android app: asks for the server address once, then shows the web UI in a WebView (fullscreen video, back button, external links open in the browser). Pair or sign in inside the page, the same as in a browser. Open **Servers & libraries** to switch libraries or access server settings in a host build.

## Build
First [prepare the Android host libraries](../docs/release.md#android-host-builds). Needs JDK 17 and the Android SDK (platform 36), same as `android-tv`:

```bash
cd android-mobile
JAVA_HOME=<jdk17> ./gradlew assembleRelease
```

Output: `app/build/outputs/apk/release/app-release.apk`, signed with `release.keystore` / `keystore.properties` (git-ignored copies of the TV app's). Sideload with `adb install -r`.
