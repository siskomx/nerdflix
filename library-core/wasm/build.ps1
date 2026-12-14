$ErrorActionPreference = 'Stop'
$version = rtk proxy wasm-bindgen --version
if ($LASTEXITCODE -ne 0 -or $version -ne 'wasm-bindgen 0.2.123') {
    throw 'Use wasm-bindgen-cli 0.2.123 on PATH.'
}
$target = Join-Path $PSScriptRoot 'target'
rtk proxy cargo build --locked --release --target wasm32-unknown-unknown --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target-dir $target
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$web = Join-Path $PSScriptRoot '../../web/library-wasm'
rtk proxy wasm-bindgen --target web --no-typescript --out-dir $web --out-name library_core (Join-Path $PSScriptRoot 'target/wasm32-unknown-unknown/release/nerdflix_library_wasm.wasm')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
