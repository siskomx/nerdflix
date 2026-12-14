param(
    [Parameter(Mandatory)] [string] $TauriInstaller,
    [Parameter(Mandatory)] [string] $ElectronInstaller,
    [string] $WebViewRuntimeInstaller,
    [ValidateRange(1, 9)] [int] $Launches = 3,
    [switch] $PowerRequests
)
$ErrorActionPreference = 'Stop'
$sandbox = Get-Command WindowsSandbox.exe -ErrorAction Stop
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('nerdflix-installer-' + [guid]::NewGuid())
$inputPath = Join-Path $trial 'input'
$outputPath = Join-Path $trial 'output'
New-Item -ItemType Directory -Path $inputPath, $outputPath | Out-Null
Copy-Item -LiteralPath (Resolve-Path -LiteralPath $TauriInstaller) -Destination (Join-Path $inputPath 'tauri-setup.exe')
Copy-Item -LiteralPath (Resolve-Path -LiteralPath $ElectronInstaller) -Destination (Join-Path $inputPath 'electron-setup.exe')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../web') -Destination (Join-Path $inputPath 'web') -Recurse
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sandbox-benchmark.ps1') -Destination $inputPath
Set-Content -LiteralPath (Join-Path $inputPath 'launches.txt') -Value $Launches -Encoding ascii
if ($PowerRequests) {
    $node = Get-Command node.exe -ErrorAction Stop
    Copy-Item -LiteralPath $node.Source -Destination (Join-Path $inputPath 'node.exe')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'power-fixture.mjs') -Destination $inputPath
}
if ($WebViewRuntimeInstaller) {
    $runtime = Resolve-Path -LiteralPath $WebViewRuntimeInstaller
    $signature = Get-AuthenticodeSignature -LiteralPath $runtime
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN=Microsoft Corporation,*') {
        throw 'Use the Authenticode-valid Microsoft WebView2 Evergreen standalone installer.'
    }
    Copy-Item -LiteralPath $runtime -Destination (Join-Path $inputPath 'webview2-x64.exe')
}
$guestScript = @'
$ErrorActionPreference = 'Stop'
if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Run the install checks inside Windows Sandbox only.' }
. 'C:\Input\sandbox-benchmark.ps1'
function Invoke-Trial {
    param([string] $Name, [string] $File, [string] $Exe)
    $installDir = Join-Path $env:LOCALAPPDATA ($Name + '-fixture')
    $fixtureSetup = Join-Path $env:TEMP $File
    Copy-Item -LiteralPath (Join-Path 'C:\Input' $File) -Destination $fixtureSetup
    "Installing $Name" | Set-Content -LiteralPath 'C:\Output\stage.txt'
    $installer = Start-Process -FilePath $fixtureSetup -ArgumentList @('/S', "/D=$installDir") -PassThru -WindowStyle Hidden
    if (!$installer.WaitForExit(90000)) { throw "$Name installer timed out." }
    if ($installer.ExitCode -ne 0) { throw "$Name installer exited with $($installer.ExitCode)." }
    $bin = Join-Path $installDir $Exe
    if (!(Test-Path -LiteralPath $bin)) { throw "$Name executable did not appear in the requested installation folder." }
    $installed = (Get-ChildItem -LiteralPath $installDir -Recurse -File | Measure-Object Length -Sum).Sum
    $launchCount = [int](Get-Content -LiteralPath 'C:\Input\launches.txt')
    $measurements = @()
    for ($launch = 1; $launch -le $launchCount; $launch++) {
        "Measuring $Name launch $launch of $launchCount" | Set-Content -LiteralPath 'C:\Output\stage.txt'
        $measurements += Invoke-BenchmarkLaunch -Name $Name -Bin $bin -Number $launch
        ConvertTo-Json -InputObject $measurements -Depth 6 |
            Set-Content -LiteralPath (Join-Path 'C:\Output' "$Name-measurements.json") -Encoding UTF8
    }
    $powerStatus = $null
    if ($Name -eq 'Tauri' -and (Test-Path -LiteralPath 'C:\Input\power-fixture.mjs')) {
        'Testing Tauri playback and sharing power requests' | Set-Content -LiteralPath 'C:\Output\stage.txt'
        $node = Join-Path $env:TEMP 'nerdflix-fixture-node.exe'
        Copy-Item -LiteralPath 'C:\Input\node.exe' -Destination $node
        $env:NERDFLIX_TAURI_BIN = $bin
        $powerResult = 'C:\Output\power-result.json'
        $env:NERDFLIX_FIXTURE_POWER_RESULT = $powerResult
        try {
            $probe = Start-Process -FilePath $node -ArgumentList 'C:\Input\power-fixture.mjs' -PassThru -WindowStyle Hidden -RedirectStandardOutput 'C:\Output\power.log' -RedirectStandardError 'C:\Output\power.err'
            # Keep the process handle so Windows PowerShell can read its exit code after it exits.
            $null = $probe.Handle
            $finished = $probe.WaitForExit(230000)
            if (!$finished) { $probe.Kill() }
            $checks = if (Test-Path -LiteralPath $powerResult) { Get-Content -LiteralPath $powerResult -Raw | ConvertFrom-Json }
            $powerStatus = if ($finished -and $probe.ExitCode -eq 0 -and $checks.playback -and $checks.sharing) { 'PASS' } else { 'FAIL' }
            [ordered]@{ finished = $finished; exitCode = $(if ($finished) { $probe.ExitCode }); checks = $checks } |
                ConvertTo-Json | Set-Content -LiteralPath 'C:\Output\power-process.json' -Encoding UTF8
        } finally {
            $env:NERDFLIX_TAURI_BIN = $null
            $env:NERDFLIX_FIXTURE_POWER_RESULT = $null
        }
    }
    "Removing $Name" | Set-Content -LiteralPath 'C:\Output\stage.txt'
    $uninstall = Get-ChildItem -LiteralPath $installDir -File -Filter '*uninstall*.exe' | Select-Object -First 1
    if (!$uninstall) { throw "$Name did not install an uninstaller." }
    $removal = Start-Process -FilePath $uninstall.FullName -ArgumentList '/S' -PassThru -WindowStyle Hidden
    if (!$removal.WaitForExit(90000) -or $removal.ExitCode -ne 0) { throw "$Name uninstaller failed." }
    # NSIS can relaunch the uninstaller from the guest's temporary directory.
    $removalDeadline = [DateTime]::UtcNow.AddSeconds(45)
    $removed = $false
    do {
        try {
            $removed = !(Test-Path -LiteralPath $bin -ErrorAction Stop)
        } catch {
            if ($_.CategoryInfo.Category -ne 'PermissionDenied' -and $_.Exception -isnot [UnauthorizedAccessException]) { throw }
        }
        if ($removed) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $removalDeadline)
    $status = if ($removed) { 'PASS' } else { 'FAIL' }
    [ordered]@{
        app = $Name
        installedBytes = $installed
        coldWindowMs = Get-Median -Values @($measurements.firstWindowMs)
        signInReadyMs = Get-Median -Values @($measurements.signInReadyMs)
        idleTreeBytes = Get-Median -Values @($measurements.idleTreeBytes)
        launches = $measurements
        uninstall = $status
        powerRequests = $powerStatus
    }
}
$results = @()
$errors = @()
try {
    if (Test-Path -LiteralPath 'C:\Input\webview2-x64.exe') {
        try {
            $localRuntime = Join-Path $env:TEMP 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
            Copy-Item -LiteralPath 'C:\Input\webview2-x64.exe' -Destination $localRuntime
            'Installing offline WebView2 prerequisite' | Set-Content -LiteralPath 'C:\Output\stage.txt'
            $webview = Start-Process -FilePath $localRuntime -ArgumentList @('/silent', '/install') -PassThru -WindowStyle Hidden
            if (!$webview.WaitForExit(240000)) { throw 'WebView2 prerequisite timed out.' }
            if ($webview.ExitCode -ne 0) { throw "WebView2 prerequisite exited with $($webview.ExitCode)." }
        } catch {
            $errors += $_.Exception.Message
            foreach ($log in @("$env:TEMP\msedge_installer.log", "$env:ProgramData\Microsoft\EdgeUpdate\Log\MicrosoftEdgeUpdate.log")) {
                if (Test-Path -LiteralPath $log) {
                    Get-Content -LiteralPath $log -Tail 25 | Add-Content -LiteralPath 'C:\Output\webview2.log'
                }
            }
        }
    }
    foreach ($candidate in @(
        @{ Name = 'Tauri'; File = 'tauri-setup.exe'; Exe = 'nerdflix-desktop-preview.exe' },
        @{ Name = 'Electron'; File = 'electron-setup.exe'; Exe = 'Nerdflix.exe' }
    )) {
        try {
            "Testing $($candidate.Name)" | Set-Content -LiteralPath 'C:\Output\stage.txt'
            $results += Invoke-Trial @candidate
        } catch {
            $stage = Get-Content -LiteralPath 'C:\Output\stage.txt' -Raw
            $errors += "$($stage.Trim()) failed at line $($_.InvocationInfo.ScriptLineNumber) with $($_.Exception.Message)"
        }
    }
} catch {
    $errors += $_.Exception.Message
} finally {
    $status = if ($errors.Count -eq 0 -and $results.Count -eq 2 -and
        ($results | Where-Object { $_.uninstall -ne 'PASS' -or $_.powerRequests -eq 'FAIL' } | Measure-Object).Count -eq 0) { 'PASS' } else { 'FAIL' }
    @{ status = $status; errors = $errors; results = $results } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath 'C:\Output\result.json' -Encoding UTF8
    # This script is mapped to the disposable guest. Shut down only after the user check above.
    shutdown.exe /s /t 0
}
'@
Set-Content -LiteralPath (Join-Path $inputPath 'run.ps1') -Value $guestScript -Encoding UTF8
$source = [System.Security.SecurityElement]::Escape($inputPath)
$destination = [System.Security.SecurityElement]::Escape($outputPath)
$config = Join-Path $trial 'trial.wsb'
@"
<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$source</HostFolder><SandboxFolder>C:\Input</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$destination</HostFolder><SandboxFolder>C:\Output</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Input\run.ps1</Command></LogonCommand>
</Configuration>
"@ | Set-Content -LiteralPath $config -Encoding UTF8
Start-Process -FilePath $sandbox.Source -ArgumentList ('"' + $config + '"') -WindowStyle Hidden
Write-Output (Join-Path $outputPath 'result.json')
