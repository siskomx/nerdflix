# Releasing and running a published image

- **CI** (`.github/workflows/ci.yml`): type-check and `npm test` on every push and pull request.
- **Release** (`.github/workflows/release.yml`): push a tag such as `v0.2.0`. After the tests pass, GitHub builds `ghcr.io/<owner>/<repo>-server:0.2.0` and `:latest` for amd64 and arm64 (web client baked in), the Windows installer, and the signed TV and phone APKs, then creates a GitHub release with the installer and APKs attached.
- **Before a release:** bump `version` in `server-rust/Cargo.toml` (the tag must match it) and `versionCode`/`versionName` in both `app/build.gradle.kts` files, or installed apps will not offer the update.
- **Updates for installed apps:** TV, phone and Windows apps ask their server for updates, not GitHub. A published server image downloads the installers of its own release into `data/apps` within an hour of starting. A server built from a checkout has no release address, so copy the files there by hand.
- **APK signing:** repo secrets `ANDROID_KEYSTORE_B64` (base64 of `release.keystore`) and `ANDROID_KEYSTORE_PASSWORD`; alias `nerdflix`. Every release must use the same key, or installed apps cannot update. Local release builds read `keystore.properties` (git-ignored) in each Android folder.
- **Use it:** in `.env` set `HMP_IMAGE=ghcr.io/<owner>/<repo>-server:0.2.0`, then `docker compose pull server && docker compose up -d`. Without `HMP_IMAGE`, `docker compose up -d --build` builds from the checkout as before.
- The compose file still mounts `./web` over the baked copy; remove that line when running purely from the published image (for example on Unraid without the repo).
- The image package is linked to this repo and inherits its public visibility: `docker pull ghcr.io/<owner>/<repo>-server` works without a login.

## Android host builds

Release APKs include the Rust host and web assets. Before assembling either app, install Android NDK 29.0.14206865 and run these PowerShell commands from the repository root with `ANDROID_HOME` set to the SDK directory.

```powershell
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
foreach ($abi in 'arm64-v8a', 'armeabi-v7a', 'x86_64') {
    ./server-android/prepare.ps1 -Release -Abi $abi
}
```

## Rust server and Windows preview

The Rust server rehearsal uses the local tags and disposable state in the [Rust release checklist](rust-port/release.md). The desktop preview's Windows CI job produces a separately named installer artifact from `desktop-tauri`. It uses its own application identifier and does not replace the Electron installer. See the [desktop acceptance checklist](rust-port/desktop.md) and [candidate record](rust-port/progress.md). The tag workflow publishes the Rust server, the Electron client and the Hybrid installer. The TypeScript image remains available for rollback testing.
