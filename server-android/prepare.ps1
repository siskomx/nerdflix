param([ValidateSet("arm64-v8a","x86_64","armeabi-v7a")][string] $Abi="arm64-v8a", [switch] $ReuseNative)
$ErrorActionPreference="Stop"
$repo=Split-Path $PSScriptRoot
$sdk=if($env:ANDROID_HOME){$env:ANDROID_HOME}else{Join-Path $env:LOCALAPPDATA 'Android/Sdk'}
$ndk=Join-Path $sdk 'ndk/29.0.14206865/toolchains/llvm/prebuilt/windows-x86_64/bin'
$target=switch($Abi){"arm64-v8a"{"aarch64-linux-android"}"armeabi-v7a"{"armv7-linux-androideabi"}default{"x86_64-linux-android"}}
$clangTarget=if($Abi -eq "armeabi-v7a"){"armv7a-linux-androideabi"}else{$target}  # ponytail: armv7 clang triple differs from the Rust one
$rustKey=$target.ToUpperInvariant().Replace('-','_')
$cKey=$target.Replace('-','_')
$clang=Join-Path $ndk 'clang.exe'
if (!(Test-Path -LiteralPath $clang)) { throw "Android NDK 29 is unavailable" }
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${rustKey}_LINKER",$clang,'Process')
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${rustKey}_RUSTFLAGS","-C link-arg=--target=${clangTarget}26 -C link-arg=-Wl,-z,max-page-size=16384",'Process')
[Environment]::SetEnvironmentVariable("CC_$cKey",$clang,'Process')
[Environment]::SetEnvironmentVariable("CFLAGS_$cKey","--target=${clangTarget}26",'Process')
[Environment]::SetEnvironmentVariable("AR_$cKey",(Join-Path $ndk 'llvm-ar.exe'),'Process')
$env:CARGO_TARGET_DIR=Join-Path $repo 'server-rust/target'
if (!$ReuseNative) {
    rtk proxy cargo build --locked --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target $target
    if($LASTEXITCODE -ne 0){ exit $LASTEXITCODE }
}
$jni=Join-Path $PSScriptRoot "build/jni/$Abi"
$assets=Join-Path $PSScriptRoot 'build/assets'
$web=Join-Path $assets 'host-web'
$null=New-Item -ItemType Directory -Force -Path $jni,$web
rtk proxy (Join-Path $ndk 'llvm-strip.exe') --strip-debug -o (Join-Path $jni 'libnerdflix_server_android.so') (Join-Path $env:CARGO_TARGET_DIR "$target/debug/libnerdflix_server_android.so")
if($LASTEXITCODE -ne 0){ exit $LASTEXITCODE }
$webSource=Join-Path $repo 'web'
Copy-Item -Path "$webSource/*" -Destination $web -Recurse -Force
$treeHashes=(Get-ChildItem -LiteralPath $web -File -Recurse | Sort-Object FullName | ForEach-Object {
    ($_.FullName.Substring($web.Length)) + (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
}) -join "`n"
$version=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($treeHashes))).ToLowerInvariant()
Set-Content -LiteralPath (Join-Path $assets 'host-web-version') -Value $version -NoNewline -Encoding ascii
