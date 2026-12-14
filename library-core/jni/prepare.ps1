param(
    [ValidateSet('arm64-v8a','x86_64','armeabi-v7a')][string[]] $Abi = @('arm64-v8a','x86_64','armeabi-v7a'),
    [string] $Ndk = $env:ANDROID_NDK_HOME
)
$ErrorActionPreference = 'Stop'
if (!$Ndk) {
    $sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android/Sdk' }
    $Ndk = Join-Path $sdk 'ndk/29.0.14206865'
}
$hostTag = if ($IsLinux) { 'linux-x86_64' } elseif ($IsMacOS) { 'darwin-x86_64' } else { 'windows-x86_64' }
$extension = if ($hostTag -eq 'windows-x86_64') { '.exe' } else { '' }
$clang = Join-Path $Ndk "toolchains/llvm/prebuilt/$hostTag/bin/clang$extension"
if (!(Test-Path -LiteralPath $clang)) { throw "Android NDK clang is unavailable at $clang" }
$manifest = Join-Path $PSScriptRoot 'Cargo.toml'
$targetDir = Join-Path $PSScriptRoot 'target'
foreach ($name in $Abi) {
    $target = switch ($name) { 'arm64-v8a' { 'aarch64-linux-android' } 'armeabi-v7a' { 'armv7-linux-androideabi' } default { 'x86_64-linux-android' } }
    $clangTarget = if ($name -eq 'armeabi-v7a') { 'armv7a-linux-androideabi' } else { $target }
    $key = $target.ToUpperInvariant().Replace('-', '_')
    [Environment]::SetEnvironmentVariable("CARGO_TARGET_${key}_LINKER", $clang, 'Process')
    [Environment]::SetEnvironmentVariable("CARGO_TARGET_${key}_RUSTFLAGS", "-C link-arg=--target=${clangTarget}26 -C link-arg=-Wl,-z,max-page-size=16384", 'Process')
    if (Get-Command rtk -ErrorAction SilentlyContinue) {
        rtk proxy cargo build --locked --release --manifest-path $manifest --target-dir $targetDir --target $target
    } else {
        cargo build --locked --release --manifest-path $manifest --target-dir $targetDir --target $target
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $out = Join-Path $PSScriptRoot "build/android/$name"
    $null = New-Item -ItemType Directory -Force -Path $out
    Copy-Item -LiteralPath (Join-Path $targetDir "$target/release/libnerdflix_library_jni.so") -Destination $out -Force
}
