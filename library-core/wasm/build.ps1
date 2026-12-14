$ErrorActionPreference = 'Stop'
$version = rtk proxy wasm-bindgen --version
if ($LASTEXITCODE -ne 0 -or $version -ne 'wasm-bindgen 0.2.123') {
    throw 'Use wasm-bindgen-cli 0.2.123 on PATH.'
}
$target = Join-Path $PSScriptRoot 'target'
$original = $env:CARGO_ENCODED_RUSTFLAGS
try {
    # Rust embeds dependency source locations in panic messages, even in release builds.
    $repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME '.cargo' }
    $flags = if ($original) { $original.Split([char]31) } elseif ($env:RUSTFLAGS) { $env:RUSTFLAGS -split '\s+' }
    $env:CARGO_ENCODED_RUSTFLAGS = (@($flags) + @(
        "--remap-path-prefix=$HOME=/build/home-dir",
        "--remap-path-prefix=$cargoHome=/build/cargo",
        "--remap-path-prefix=$repo=/build/nerdflix"
    ) | Where-Object { $_ }) -join [char]31
    rtk proxy cargo build --locked --release --target wasm32-unknown-unknown --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --target-dir $target
    if ($LASTEXITCODE -ne 0) { throw 'WebAssembly build failed.' }
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $original
}
$web = Join-Path $PSScriptRoot '../../web/library-wasm'
rtk proxy wasm-bindgen --target web --no-typescript --out-dir $web --out-name library_core (Join-Path $PSScriptRoot 'target/wasm32-unknown-unknown/release/nerdflix_library_wasm.wasm')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
