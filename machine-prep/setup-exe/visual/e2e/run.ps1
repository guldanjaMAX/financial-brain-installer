[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ExeUrl,
    [Parameter(Mandatory=$true)][string]$ExpectedSha256,
    [Parameter(Mandatory=$true)][string]$Output
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows.ps1')
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows') { throw 'E2E_DISPOSABLE_GITHUB_WINDOWS_RUNNER_ONLY' }
$workspace = $env:GITHUB_WORKSPACE
$runId = $env:GITHUB_RUN_ID
$sourceSha = $env:GITHUB_SHA
$script:Node = (Get-Command node.exe -ErrorAction Stop).Source
$script:Output = [IO.Path]::GetFullPath($Output)
$script:Clock = [Diagnostics.Stopwatch]::StartNew()
$started = [DateTime]::UtcNow
$null = New-Item -ItemType Directory -Path $script:Output -Force
$null = New-Item -ItemType Directory -Path (Join-Path $script:Output 'screenshots') -Force
if (Test-Path -LiteralPath (Join-Path $script:Output 'events.ndjson')) { throw 'E2E_OUTPUT_MUST_BE_FRESH' }
$scratch = Join-Path $workspace '.visual-e2e-scratch'
$scratchHome = Join-Path $workspace '.visual-e2e-home'
if (Test-Path -LiteralPath $scratch) { throw 'E2E_SCRATCH_MUST_BE_FRESH' }
$null = New-Item -ItemType Directory -Path $scratch -Force
$ffmpeg = $null; $video = $null; $videoErrors = $null
$workerPid = 0; $workerComplete = $false
$controllerFailed = $false
$configPath = Join-Path $scratch 'config.json'

function Copy-SetupLogs {
    # Exact paths from SetupHelp.cs: preview launch logs prefer ProgramData,
    # then LocalAppData; the interruption note is a metadata-only local record.
    # Never collect browser profiles, kit caches, manifests or credential stores.
    $logs = Join-Path $script:Output 'logs'
    $null = New-Item -ItemType Directory -Path $logs -Force
    $locations = @(
        @{ label = 'local'; path = (Join-Path $env:LOCALAPPDATA ('FinancialBrainSetup/test-logs/' + $env:USERNAME)) },
        @{ label = 'common'; path = (Join-Path $env:PROGRAMDATA ('FinancialBrain/test-logs/' + $env:USERNAME)) }
    )
    $inventory = New-Object 'System.Collections.Generic.List[object]'
    foreach ($location in $locations) {
        $found = @()
        if (Test-Path -LiteralPath $location.path) {
            $found = @(Get-ChildItem -LiteralPath $location.path -Filter 'launcher-*.log' -File |
                Where-Object { $_.LastWriteTimeUtc -ge $started -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
        }
        foreach ($file in $found) { Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $logs ($location.label + '-' + $file.Name)) }
        $inventory.Add([ordered]@{ source = ($location.label + '-preview-launcher-logs'); copied = $found.Count })
    }
    $note = Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup/interrupted-setup-v1.txt'
    if ((Test-Path -LiteralPath $note) -and (Get-Item -LiteralPath $note).LastWriteTimeUtc -ge $started) {
        Copy-Item -LiteralPath $note -Destination (Join-Path $logs 'interrupted-setup-v1.txt')
    }
    Write-RehearsalJson (Join-Path $logs 'inventory.json') ([ordered]@{ entries = @($inventory.ToArray());
        note = 'Launcher file logs exist only in preview builds. No raw CLI transcript or browser profile is uploaded.' })
}
function Stop-WorkerTree {
    if ($workerPid -gt 0 -and $null -ne (Get-Process -Id $workerPid -ErrorAction SilentlyContinue)) {
        & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $workerPid /T /F | Out-Null
    }
}

try {
    Set-RehearsalEnvironment $scratchHome
    if ($ExpectedSha256 -cnotmatch '^[a-fA-F0-9]{64}$') { throw 'E2E_EXPECTED_SHA256_REQUIRED_64_HEX' }
    $expected = $ExpectedSha256.ToLowerInvariant()
    $uri = $null
    if (-not [Uri]::TryCreate($ExeUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -cne 'https' -or $uri.UserInfo) { throw 'E2E_HTTPS_EXE_URL_REQUIRED' }
    $exe = Join-Path $scratch 'FinancialBrainSetup-Rehearsal.exe'
    try {
        $null = Invoke-WebRequest -UseBasicParsing -Uri $ExeUrl -OutFile $exe -TimeoutSec 300 -MaximumRedirection 5
    } catch { throw 'E2E_EXE_DOWNLOAD_FAILED' }
    $actual = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw 'E2E_EXE_SHA256_MISMATCH' }
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { throw 'E2E_AUTHENTICODE_INVALID' }
    $publisher = $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
    if ($publisher -cne 'Financial Brain LLC') { throw 'E2E_AUTHENTICODE_PUBLISHER_MISMATCH' }
    Write-RehearsalJson (Join-Path $script:Output 'build.json') ([ordered]@{ schema = 1; sourceSha = $sourceSha;
        sha256 = $actual; expectedSha256 = $expected; signature = 'Valid'; publisher = $publisher;
        signerThumbprint = $signature.SignerCertificate.Thumbprint; exeUrlWithoutQuery = $uri.GetLeftPart([UriPartial]::Path);
        bytes = (Get-Item -LiteralPath $exe).Length; skipUpdate = $true })
    Add-RehearsalEvent ([ordered]@{ type = 'trust'; sha256 = $actual; authenticode = 'PASS'; publisher = $publisher })

    if ([RehearsalDesktop]::GetShellWindow() -eq [IntPtr]::Zero) { throw 'E2E_INTERACTIVE_EXPLORER_REQUIRED' }
    $desktop = [RehearsalDesktop]::OpenInputDesktop(0, $false, 1)
    if ($desktop -eq [IntPtr]::Zero) { throw 'E2E_INPUT_DESKTOP_UNAVAILABLE' }
    $null = [RehearsalDesktop]::CloseDesktop($desktop)
    $ffmpeg = (Get-Command ffmpeg.exe -ErrorAction Stop).Source
    $screen = [Windows.Forms.SystemInformation]::VirtualScreen
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $ffmpeg
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardError = $true
    $videoPath = Join-Path $script:Output 'video.mp4'
    $start.Arguments = '-hide_banner -loglevel warning -y -f gdigrab -framerate 4 -draw_mouse 1 ' +
        '-offset_x ' + $screen.Left + ' -offset_y ' + $screen.Top + ' -video_size ' + $screen.Width + 'x' + $screen.Height +
        ' -i desktop -t 1200 -an -c:v libx264 -preset ultrafast -crf 28 -pix_fmt yuv420p ' +
        '-vf "pad=ceil(iw/2)*2:ceil(ih/2)*2" -movflags +frag_keyframe+empty_moov "' + $videoPath + '"'
    $video = [Diagnostics.Process]::Start($start)
    $videoErrors = $video.StandardError.ReadToEndAsync()
    Start-Sleep -Seconds 1
    if ($video.HasExited) { throw 'E2E_VIDEO_CAPTURE_FAILED_TO_START' }

    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    Write-RehearsalJson $configPath ([ordered]@{ output = $script:Output; scratch = $scratch; scratchHome = $scratchHome;
        node = $script:Node; exe = $exe; sha256 = $actual; runnerSid = $identity.User.Value;
        startedUtc = $started.ToString('o'); slug = ('visual-rehearsal-' + $runId) })
    $powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $workerScript = Join-Path $PSScriptRoot 'desktop.ps1'
    if ($workerScript.Contains('"') -or $configPath.Contains('"')) { throw 'E2E_UNSAFE_ARGUMENT_PATH' }
    $arguments = '-NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "' + $workerScript + '" -Config "' + $configPath + '"'
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        # Use the existing Explorer's medium token. Shell.Application alone can
        # be elevated; the desktop Document.Application belongs to Explorer.
        $shell = New-Object -ComObject Shell.Application
        $shellHandle = 0
        $shellDesktop = $shell.Windows().FindWindowSW(0, 0, 8, [ref]$shellHandle, 1)
        if ($null -eq $shellDesktop) { throw 'E2E_UNELEVATED_DESKTOP_SHELL_UNAVAILABLE' }
        $shellDesktop.Document.Application.ShellExecute($powershell, $arguments, $workspace, 'open', 0)
    } else {
        $child = Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $workspace -WindowStyle Hidden -PassThru
        $workerPid = $child.Id
    }
    $wait = [Diagnostics.Stopwatch]::StartNew()
    $resultPath = Join-Path $scratch 'worker-result.json'
    do {
        $pidPath = Join-Path $scratch 'worker-pid.json'
        if ($workerPid -eq 0 -and (Test-Path -LiteralPath $pidPath)) {
            $workerPid = [int](Get-Content -LiteralPath $pidPath -Raw | ConvertFrom-Json).pid
        }
        if (Test-Path -LiteralPath $resultPath) {
            $result = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
            $workerComplete = $true
            if ($result.exitCode -ne 0) { throw 'E2E_DESKTOP_REHEARSAL_FAILED' }
            break
        }
        if ($wait.Elapsed.TotalSeconds -gt 120 -and $workerPid -eq 0) { throw 'E2E_DESKTOP_WORKER_DID_NOT_START' }
        if ($workerPid -gt 0 -and $null -eq (Get-Process -Id $workerPid -ErrorAction SilentlyContinue)) { throw 'E2E_DESKTOP_WORKER_EXITED_WITHOUT_RESULT' }
        # A separate process enforces the same per-screen deadline even if a
        # UIA call, CIM query or native button invocation itself stops returning.
        $heartbeatPath = Join-Path $scratch 'heartbeat.json'
        if (Test-Path -LiteralPath $heartbeatPath) {
            $heartbeat = Get-Content -LiteralPath $heartbeatPath -Raw | ConvertFrom-Json
            if ($script:Clock.ElapsedMilliseconds - $heartbeat.enteredAtMs -gt 120000) { throw 'E2E_SCREEN_STALL_OVER_120_SECONDS' }
        } elseif ($wait.Elapsed.TotalSeconds -gt 120) { throw 'E2E_FIRST_SCREEN_TIMEOUT' }
        if ($video.HasExited) { throw 'E2E_VIDEO_ENDED_BEFORE_REHEARSAL' }
        Start-Sleep -Milliseconds 500
    } while ($wait.Elapsed.TotalMinutes -lt 19)
    if (-not $workerComplete) { throw 'E2E_DESKTOP_WORKER_TIMEOUT' }
} catch {
    $controllerFailed = $true
    if (-not $workerComplete) { Stop-WorkerTree }
    $code = 'E2E_CONTROLLER_ERROR'
    if ($_.Exception.Message -cmatch '^E2E_[A-Z0-9_]+$') { $code = $_.Exception.Message }
    Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = $code; exceptionType = $_.Exception.GetType().FullName })
} finally {
    if ($null -ne $video) {
        try {
            if (-not $video.HasExited) {
                $video.StandardInput.WriteLine('q')
                $video.StandardInput.Flush()
                if (-not $video.WaitForExit(10000)) { $video.Kill(); $video.WaitForExit() }
            }
            [IO.File]::WriteAllText((Join-Path $script:Output 'ffmpeg.log'), $videoErrors.GetAwaiter().GetResult())
            if ($video.ExitCode -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $script:Output 'video.mp4'))) {
                Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = 'E2E_VIDEO_CAPTURE_FAILED' })
            } else {
                $probe = & (Get-Command ffprobe.exe -ErrorAction Stop).Source -v error -show_streams -show_format -of json (Join-Path $script:Output 'video.mp4')
                if ($LASTEXITCODE -ne 0) { throw 'E2E_VIDEO_NOT_DECODABLE' }
                $metadata = $probe | ConvertFrom-Json
                $streams = @($metadata.streams | Where-Object { $_.codec_type -eq 'video' -and $_.width -gt 0 -and $_.height -gt 0 })
                $duration = [double]::Parse($metadata.format.duration, [Globalization.CultureInfo]::InvariantCulture)
                if ($streams.Count -ne 1 -or $duration -le 0 -or $duration -gt 1201) { throw 'E2E_VIDEO_METADATA_INVALID' }
                Write-RehearsalJson (Join-Path $script:Output 'video-probe.json') $metadata
            }
        } catch { Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = 'E2E_VIDEO_FINALIZATION_FAILED' }) }
    }
    try { Copy-SetupLogs } catch { Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = 'E2E_LOG_COLLECTION_FAILED' }) }
    try { New-ContactSheet } catch { Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = 'E2E_CONTACT_SHEET_FAILED' }) }
    if (-not $workerComplete) { Add-RehearsalEvent ([ordered]@{ type = 'end' }) }
    & $script:Node (Join-Path $PSScriptRoot 'policy.mjs') finalize $script:Output
    $summaryCode = $LASTEXITCODE
}
if ($controllerFailed -or $summaryCode -ne 0) { exit 1 }
exit 0
