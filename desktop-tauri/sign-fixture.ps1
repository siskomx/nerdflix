param([string] $Installer)

$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([System.IO.Path]::GetTempPath()) ('nerdflix-sign-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $fixture | Out-Null
$private = Join-Path $fixture 'fixture.key'
$payload = Join-Path $fixture 'payload.bin'
$env:NERDFLIX_SIGN_FIXTURE = $fixture
try {
    if ($Installer) {
        $source = Get-Item -LiteralPath $Installer
        if ($source.PSIsContainer -or $source.Extension -ne '.exe') { throw 'Expected a Windows installer file.' }
        Copy-Item -LiteralPath $source.FullName -Destination $payload
        $hash = (Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash.ToLowerInvariant()
        Write-Output "Testing a disposable signature for $($source.Name) with SHA-256 $hash"
    } else {
        Set-Content -LiteralPath $payload -Value 'Synthetic Nerdflix preview payload' -Encoding UTF8
    }
    # The dummy password is used only for a key generated and removed by this fixture.
    & npx --yes --package @tauri-apps/cli@2.13.1 tauri signer generate --ci -w $private -p fixture-test-password | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not generate the disposable key.' }
    & npx --yes --package @tauri-apps/cli@2.13.1 tauri signer sign -f $private -p fixture-test-password --app-version 9.8.7 $payload | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not sign the disposable fixture.' }
    & cargo test --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml') --locked verifies_a_versioned_signature_without_installing -- --ignored
    if ($LASTEXITCODE -ne 0) { throw 'Disposable signature verification failed.' }
} finally {
    foreach ($name in @('fixture.key', 'fixture.key.pub', 'payload.bin', 'payload.bin.sig')) {
        Remove-Item -LiteralPath (Join-Path $fixture $name) -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $fixture -ErrorAction SilentlyContinue
    Remove-Item Env:NERDFLIX_SIGN_FIXTURE -ErrorAction SilentlyContinue
}
