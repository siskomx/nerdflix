param([ValidateSet("arm64-v8a","x86_64","armeabi-v7a")][string] $Abi="arm64-v8a", [switch] $ReuseNative, [switch] $Release)
$ErrorActionPreference="Stop"
$repo=Split-Path $PSScriptRoot
$sdk=if($env:ANDROID_HOME){$env:ANDROID_HOME}else{Join-Path $env:LOCALAPPDATA 'Android/Sdk'}
$hostTag = if ($IsLinux) { 'linux-x86_64' } elseif ($IsMacOS) { 'darwin-x86_64' } else { 'windows-x86_64' }
$ext = if ($hostTag -eq 'windows-x86_64') { '.exe' } else { '' }
$ndk=Join-Path $sdk "ndk/29.0.14206865/toolchains/llvm/prebuilt/$hostTag/bin"
$target=switch($Abi){"arm64-v8a"{"aarch64-linux-android"}"armeabi-v7a"{"armv7-linux-androideabi"}default{"x86_64-linux-android"}}
$clangTarget=if($Abi -eq "armeabi-v7a"){"armv7a-linux-androideabi"}else{$target}  # ponytail: armv7 clang triple differs from the Rust one
$rustKey=$target.ToUpperInvariant().Replace('-','_')
$cKey=$target.Replace('-','_')
$clang=Join-Path $ndk "clang$ext"
if (!(Test-Path -LiteralPath $clang)) { throw "Android NDK 29 is unavailable" }
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${rustKey}_LINKER",$clang,'Process')
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${rustKey}_RUSTFLAGS","-C link-arg=--target=${clangTarget}26 -C link-arg=-Wl,-z,max-page-size=16384",'Process')
[Environment]::SetEnvironmentVariable("CC_$cKey",$clang,'Process')
[Environment]::SetEnvironmentVariable("CFLAGS_$cKey","--target=${clangTarget}26",'Process')
[Environment]::SetEnvironmentVariable("AR_$cKey",(Join-Path $ndk "llvm-ar$ext"),'Process')
$env:CARGO_TARGET_DIR=Join-Path $repo 'server-rust/target'
$profile = if ($Release) { "release" } else { "debug" }
if (!$ReuseNative) {
    $cargoArgs = @("build", "--locked", "--manifest-path", (Join-Path $PSScriptRoot 'Cargo.toml'), "--target", $target)
    if ($Release) { $cargoArgs += "--release" }
    if (Get-Command rtk -ErrorAction SilentlyContinue) { rtk proxy cargo @cargoArgs }
    else { cargo @cargoArgs }
    if($LASTEXITCODE -ne 0){ exit $LASTEXITCODE }
}
$jni=Join-Path $PSScriptRoot "build/jni/$Abi"
$null=New-Item -ItemType Directory -Force -Path $jni
$strip = Join-Path $ndk "llvm-strip$ext"
$stripArgs = @("--strip-debug", "-o", (Join-Path $jni 'libnerdflix_server_android.so'), (Join-Path $env:CARGO_TARGET_DIR "$target/$profile/libnerdflix_server_android.so"))
if (Get-Command rtk -ErrorAction SilentlyContinue) { rtk proxy $strip @stripArgs }
else { & $strip @stripArgs }
if($LASTEXITCODE -ne 0){ exit $LASTEXITCODE }
& (Join-Path $repo 'library-core/jni/prepare.ps1') -Abi $Abi -Ndk (Join-Path $sdk 'ndk/29.0.14206865')
