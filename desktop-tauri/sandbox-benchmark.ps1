if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Run the desktop benchmark inside Windows Sandbox only.' }

function Start-BenchmarkSite {
    param([string] $Signals)
    Start-Job -ArgumentList $Signals -ScriptBlock {
        param($Signals)
        $ErrorActionPreference = 'Stop'
        $web = 'C:\Input\web'
        $index = [IO.File]::ReadAllText((Join-Path $web 'index.html'))
        $signal = @"
<script>
function benchmarkReady() {
  const login = document.querySelector('#login');
  if (!login || login.hidden || !login.querySelector('.login-card')?.getClientRects().length) {
    setTimeout(benchmarkReady, 50);
    return;
  }
  fetch('/_benchmark/ready', { method: 'POST' });
}
addEventListener('load', benchmarkReady, { once: true });
</script>
"@
        $index = $index.Replace('</body>', $signal + '</body>')
        $mime = @{
            '.js' = 'text/javascript'; '.css' = 'text/css'; '.json' = 'application/json'
            '.webmanifest' = 'application/manifest+json'; '.svg' = 'image/svg+xml'; '.png' = 'image/png'
        }
        $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $socket.Start()
        $port = $socket.LocalEndpoint.Port
        $socket.Stop()
        $origin = "http://127.0.0.1:$port"
        $listener = [Net.HttpListener]::new()
        $listener.Prefixes.Add("$origin/")
        $listener.Start()
        [IO.File]::WriteAllText((Join-Path $Signals 'origin.txt'), $origin)
        $trace = Join-Path $Signals 'requests.txt'
        try {
            while ($listener.IsListening) {
                $request = $listener.GetContext()
                $url = $request.Request.Url.AbsolutePath
                $response = $request.Response
                $response.Headers['Cache-Control'] = 'no-store'
                $body = $null
                $stop = $false
                switch ($url) {
                    '/' {
                        $response.ContentType = 'text/html; charset=utf-8'
                        $body = [Text.Encoding]::UTF8.GetBytes($index)
                    }
                    '/api/health' {
                        $response.ContentType = 'application/json'
                        $body = [Text.Encoding]::UTF8.GetBytes('{"ok":true}')
                    }
                    '/api/endpoints' {
                        $response.ContentType = 'application/json'
                        $body = [Text.Encoding]::UTF8.GetBytes('{"lan":"' + $origin + '","direct":null}')
                    }
                    '/_benchmark/ready' {
                        if ($request.Request.HttpMethod -eq 'POST') {
                            [IO.File]::WriteAllText((Join-Path $Signals 'rendered.txt'), '')
                            $response.StatusCode = 204
                        } else {
                            $response.StatusCode = 405
                        }
                    }
                    '/_benchmark/stop' {
                        if ($request.Request.HttpMethod -eq 'POST') {
                            $response.StatusCode = 204
                            $stop = $true
                        } else {
                            $response.StatusCode = 405
                        }
                    }
                    '/sw.js' { $response.StatusCode = 404 }
                    default {
                        $relative = [Uri]::UnescapeDataString($url.TrimStart('/'))
                        $path = [IO.Path]::GetFullPath((Join-Path $web $relative))
                        if ($path.StartsWith($web + '\', [StringComparison]::OrdinalIgnoreCase) -and [IO.File]::Exists($path)) {
                            $type = $mime[[IO.Path]::GetExtension($path)]
                            $response.ContentType = if ($type) { $type } else { 'application/octet-stream' }
                            $body = [IO.File]::ReadAllBytes($path)
                        } else {
                            $response.StatusCode = 404
                        }
                    }
                }
                try {
                    if ($body) {
                        $response.ContentLength64 = $body.Length
                        if ($request.Request.HttpMethod -ne 'HEAD') { $response.OutputStream.Write($body, 0, $body.Length) }
                    }
                } catch [System.Net.HttpListenerException] {
                    # A renderer can disconnect while its window is stopping.
                } finally {
                    [IO.File]::AppendAllText($trace, "$($request.Request.HttpMethod) $url $($response.StatusCode)" + [Environment]::NewLine)
                    $response.Close()
                }
                if ($stop) { break }
            }
        } finally {
            $listener.Close()
        }
    }
}

function Get-DesktopSample {
    param([int] $RootId, [string] $Profile, [string] $Name)
    $table = @(Get-CimInstance Win32_Process)
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    $pending = [System.Collections.Generic.Queue[int]]::new()
    $pending.Enqueue($RootId)
    if ($Name -eq 'Tauri') {
        # WebView2 may start through the runtime broker. Include only processes from this launch's profile.
        foreach ($webview in $table.Where({
            $_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and
            $_.CommandLine.IndexOf($Profile, [StringComparison]::OrdinalIgnoreCase) -ge 0
        })) {
            $pending.Enqueue([int]$webview.ProcessId)
        }
    }
    while ($pending.Count) {
        $next = $pending.Dequeue()
        if ($ids.Add($next)) {
            foreach ($child in $table.Where({ $_.ParentProcessId -eq $next })) {
                $pending.Enqueue([int]$child.ProcessId)
            }
        }
    }
    $browser = if ($Name -eq 'Tauri') { 'msedgewebview2.exe' } else { 'Nerdflix.exe' }
    $processes = @(Get-Process -Id @($ids) -ErrorAction SilentlyContinue)
    $liveIds = @($processes.Id)
    $renderers = @($table.Where({
        $_.ProcessId -in $liveIds -and $_.Name -eq $browser -and $_.CommandLine -match '(^|\s)--type=renderer(\s|$)'
    }))
    if ($RootId -notin $liveIds -or !$renderers.Count) {
        throw "$Name had no live browser renderer in the measured process set."
    }
    [ordered]@{
        workingSetBytes = ($processes | Measure-Object -Property WorkingSet64 -Sum).Sum
        processes = $processes.Count
        renderers = $renderers.Count
    }
}

function Get-Median {
    param([long[]] $Values)
    $sorted = @($Values | Sort-Object)
    $middle = [int][Math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2) { return $sorted[$middle] }
    [long][Math]::Round(($sorted[$middle - 1] + $sorted[$middle]) / 2)
}

function Invoke-BenchmarkLaunch {
    param([string] $Name, [string] $Bin, [int] $Number)
    $dir = Join-Path $env:TEMP ('nf-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
    $profile = Join-Path $dir 'profile'
    New-Item -ItemType Directory -Path $profile -Force | Out-Null
    $site = Start-BenchmarkSite -Signals $dir
    $process = $null
    $origin = $null
    try {
        $originFile = Join-Path $dir 'origin.txt'
        $rendered = Join-Path $dir 'rendered.txt'
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while (!(Test-Path -LiteralPath $originFile) -and $site.State -in 'NotStarted', 'Running' -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 100
        }
        if (!(Test-Path -LiteralPath $originFile)) {
            $detail = (Receive-Job -Job $site -ErrorAction SilentlyContinue -ErrorVariable siteErrors | Out-String).Trim()
            throw "The loopback benchmark site did not start. $detail $siteErrors"
        }
        $origin = Get-Content -LiteralPath $originFile -Raw
        $null = Invoke-WebRequest -UseBasicParsing -Uri "$origin/api/health" -TimeoutSec 3
        $firstWindow = $null
        $arguments = @{ RedirectStandardError = (Join-Path $dir 'app-stderr.txt') }
        if ($Name -eq 'Tauri') {
            $env:NERDFLIX_DESKTOP_PROFILE = $profile
            $env:NERDFLIX_TEST_DISABLE_DISC_WATCH = '1'
            [IO.File]::WriteAllText((Join-Path $profile 'servers.json'), ('["' + $origin + '"]'))
        } else {
            $env:HMP_SERVER = $origin
            $arguments.ArgumentList = @('--user-data-dir="{0}"' -f $profile)
        }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $process = Start-Process -FilePath $Bin @arguments -PassThru
        while ($timer.ElapsedMilliseconds -lt 60000) {
            if ($process.HasExited) { throw "$Name exited before rendering the Nerdflix sign-in page." }
            $process.Refresh()
            if ($null -eq $firstWindow -and $process.MainWindowHandle -ne 0 -and $process.MainWindowTitle) {
                $firstWindow = $timer.ElapsedMilliseconds
            }
            if ($null -ne $firstWindow -and (Test-Path -LiteralPath $rendered)) { break }
            if ($site.State -ne 'Running') { throw 'The loopback benchmark site stopped while the app was launching.' }
            Start-Sleep -Milliseconds 50
        }
        if ($timer.ElapsedMilliseconds -ge 60000) {
            $profileExists = Test-Path -LiteralPath (Join-Path $profile 'webview')
            throw "$Name did not render the sign-in page. Window $firstWindow title '$($process.MainWindowTitle)' profile $profileExists ready signal $(Test-Path -LiteralPath $rendered)."
        }
        $ready = $timer.ElapsedMilliseconds
        Start-Sleep -Seconds 5
        $samples = @(
            for ($sample = 0; $sample -lt 5; $sample++) {
                Get-DesktopSample -RootId $process.Id -Profile $profile -Name $Name
                if ($sample -lt 4) { Start-Sleep -Seconds 1 }
            }
        )
        [ordered]@{
            firstWindowMs = $firstWindow
            signInReadyMs = $ready
            idleTreeBytes = Get-Median -Values @($samples.workingSetBytes)
            samples = $samples
        }
    } catch {
        foreach ($log in 'requests.txt', 'app-stderr.txt') {
            $path = Join-Path $dir $log
            if (Test-Path -LiteralPath $path) {
                [IO.File]::WriteAllLines((Join-Path 'C:\Output' "$Name-$Number-$log"), @(Get-Content -LiteralPath $path -Tail 30))
            }
        }
        throw
    } finally {
        try {
            if ($process -and !$process.HasExited) {
                $process.Kill()
                if (!$process.WaitForExit(20000)) { throw "$Name did not stop after the measurement." }
            }
        } finally {
            $env:NERDFLIX_DESKTOP_PROFILE = $null
            $env:NERDFLIX_TEST_DISABLE_DISC_WATCH = $null
            $env:HMP_SERVER = $null
            if ($origin -and $site.State -eq 'Running') {
                try {
                    Invoke-WebRequest -UseBasicParsing -Uri "$origin/_benchmark/stop" -Method Post -TimeoutSec 3 | Out-Null
                } catch [System.Net.WebException] {
                    # Remove the isolated job below if the local endpoint stopped responding.
                }
                Wait-Job -Job $site -Timeout 5 | Out-Null
            }
            Remove-Job -Job $site -Force
        }
    }
}
