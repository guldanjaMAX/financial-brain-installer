# Real owner path on a disposable Windows desktop; never run on an owner PC.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows.ps1')
. (Join-Path $PSScriptRoot 'calibration.ps1')
$configuration = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$script:Output = $configuration.output
$script:Node = $configuration.node
$script:Clock = [Diagnostics.Stopwatch]::StartNew()
$script:OffsetMs = [long]([DateTime]::UtcNow - [DateTime]::Parse($configuration.startedUtc).ToUniversalTime()).TotalMilliseconds
$script:Setup = $null
$script:CaptureNo = 0
$script:LastTitle = ''
$script:EnteredMs = 0
$script:State = [ordered]@{ brainName = 'Visual rehearsal'; slug = $configuration.slug;
    folderName = 'VisualE2ESynthetic'; folderPicked = $false; lastTitle = ''; enteredMs = 0; nowMs = 0 }
$snapshotPath = Join-Path $configuration.scratch 'snapshot.json'
$statePath = Join-Path $configuration.scratch 'state.json'
$exitCode = 1

function Observe-Setup {
    if ($script:Clock.Elapsed.TotalMinutes -gt 18) { throw 'E2E_TOTAL_REHEARSAL_TIMEOUT' }
    $snapshot = Read-SetupSnapshot
    $script:State.lastTitle = $script:LastTitle
    $script:State.enteredMs = $script:EnteredMs
    $script:State.nowMs = $script:Clock.ElapsedMilliseconds
    Write-RehearsalJson $snapshotPath $snapshot
    Write-RehearsalJson $statePath $script:State
    $decision = Invoke-RehearsalPolicy 'decide' $snapshotPath $statePath
    if ($decision.stalled) { throw 'E2E_SCREEN_STALL_OVER_120_SECONDS' }
    if ($decision.title -cne $script:LastTitle) {
        $script:LastTitle = $decision.title
        $script:EnteredMs = $script:Clock.ElapsedMilliseconds
        Write-RehearsalJson (Join-Path $configuration.scratch 'heartbeat.json') ([ordered]@{
            title = $script:LastTitle; enteredAtMs = $script:OffsetMs + $script:EnteredMs })
        if ($null -ne (Get-SetupWindow)) { Save-SetupCapture $decision.title 'screen' }
    }
    return $decision
}
function Start-ExactSetup {
    # The supported flag prevents the updater substituting a different build
    # after the dispatcher's SHA/signature check. All owner setup screens run.
    if ((Get-FileHash -LiteralPath $configuration.exe -Algorithm SHA256).Hash.ToLowerInvariant() -cne $configuration.sha256) {
        throw 'E2E_EXE_CHANGED_AFTER_VERIFICATION'
    }
    $script:Setup = Start-Process -FilePath $configuration.exe -ArgumentList '--skip-update' -PassThru
    $script:LastTitle = ''
    $script:EnteredMs = $script:Clock.ElapsedMilliseconds
    if ([HostedDesktop]::Integrity($script:Setup.Handle) -ne 8192 -or
        [HostedDesktop]::ProcessSid($script:Setup.Handle) -cne $configuration.desktopSid -or
        $script:Setup.SessionId -ne $configuration.expectedSession) { throw 'E2E_SETUP_TOKEN_MISMATCH' }
    Write-RehearsalJson (Join-Path $script:Output 'setup-token.json') ([ordered]@{ pid = $script:Setup.Id;
        sid = [HostedDesktop]::ProcessSid($script:Setup.Handle); integrityRid = [HostedDesktop]::Integrity($script:Setup.Handle);
        session = $script:Setup.SessionId })
    Add-RehearsalEvent ([ordered]@{ type = 'launch'; pid = $script:Setup.Id; skipUpdate = $true })
}

try {
    $env:PATH = $configuration.toolPath
    Set-RehearsalEnvironment $configuration.scratchHome
    Write-RehearsalJson (Join-Path $configuration.scratch 'worker-pid.json') ([ordered]@{ pid = $PID })
    Write-RehearsalJson (Join-Path $configuration.scratch 'heartbeat.json') ([ordered]@{
        title = 'Calibrating medium desktop'; enteredAtMs = $script:OffsetMs + $script:Clock.ElapsedMilliseconds })
    $desktopEvidence = Test-NormalDesktop $configuration.desktopSid $configuration.expectedSession
    if ($desktopEvidence.sid -ceq $configuration.runnerSid) { throw 'E2E_DISTINCT_STANDARD_ACCOUNT_REQUIRED' }
    Write-RehearsalJson (Join-Path $script:Output 'desktop-token.json') $desktopEvidence
    Add-RehearsalEvent ([ordered]@{ type = 'desktop'; evidence = $desktopEvidence; automation = 'UI Automation' })
    Test-RehearsalCalibration $desktopEvidence
    Write-RehearsalJson (Join-Path $configuration.scratch 'heartbeat.json') ([ordered]@{
        title = 'Starting exact Setup'; enteredAtMs = $script:OffsetMs + $script:Clock.ElapsedMilliseconds })
    $folder = Join-Path $env:USERPROFILE $script:State.folderName
    if (Test-Path -LiteralPath $folder) { throw 'E2E_SYNTHETIC_FOLDER_MUST_BE_FRESH' }
    $null = New-Item -ItemType Directory -Path $folder
    [IO.File]::WriteAllText((Join-Path $folder 'synthetic-note.txt'), "Synthetic rehearsal only. Invoice 1001: 125 dollars. No account or customer data.`r`n")
    [IO.File]::WriteAllText((Join-Path $folder 'synthetic-sales.csv'), "date,total`r`n2026-01-01,125`r`n2026-01-02,75`r`n")
    # This is intentionally cleared by the shipped launcher. We never bypass
    # that security boundary or alter registry/policy to expose the WebView.
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'
    Start-ExactSetup
    $attempts = @{}
    while ($true) {
        $decision = Observe-Setup
        $action = $decision.action
        if ($action.kind -ceq 'blocked') { throw ('E2E_' + $action.reason) }
        if ($action.kind -ceq 'stop') {
            # Stop at the visible screen. Never invoke OAuth, open a browser or consent.
            Save-SetupCapture 'Sign in to Cloudflare - terminal stop'
            $terminalSnapshot = Read-SetupSnapshot
            Write-RehearsalJson $snapshotPath $terminalSnapshot
            Write-RehearsalJson (Join-Path $script:Output 'stop-uia.json') $terminalSnapshot
            $terminal = Invoke-RehearsalPolicy 'decide' $snapshotPath $statePath
            if ($terminal.title -cne 'Sign in to Cloudflare' -or $terminal.action.kind -cne 'stop') { throw 'E2E_TERMINAL_SCREEN_CHANGED' }
            $stop = [ordered]@{ status = 'PASS'; title = $decision.title; buttonEnabled = $true; buttonVisible = $true;
                clickAttempted = $false; setupPid = $script:Setup.Id }
            Write-RehearsalJson (Join-Path $script:Output 'stop-evidence.json') $stop
            Add-RehearsalEvent ([ordered]@{ type = 'stop'; result = $stop })
            $oauthNotRun = [ordered]@{ status = 'NOT_RUN'; reason = 'STOP_BEFORE_SIGN_IN'; clickAttempted = $false }
            $resumeNotRun = [ordered]@{ status = 'NOT_RUN'; reason = 'SIGN_IN_SCREEN_ONLY' }
            Write-RehearsalJson (Join-Path $script:Output 'oauth-evidence.json') $oauthNotRun
            Write-RehearsalJson (Join-Path $script:Output 'resume-evidence.json') $resumeNotRun
            Add-RehearsalEvent ([ordered]@{ type = 'oauth'; result = $oauthNotRun })
            Add-RehearsalEvent ([ordered]@{ type = 'resume'; result = $resumeNotRun })
            break
        }
        if ($action.kind -ceq 'folder') {
            if (-not $script:State.folderPicked) {
                Select-SyntheticFolder $folder
                $script:State.folderPicked = $true
                Add-RehearsalEvent ([ordered]@{ type = 'action'; kind = 'folder'; synthetic = $true })
            }
        } elseif ($action.kind -ceq 'reveal') {
            Reveal-SetupElement $script:Elements[[int]$action.index]
        } elseif ($action.kind -ne 'wait') {
            $key = $decision.title + '|' + $action.kind + '|' + $action.name
            if (-not $attempts.ContainsKey($key)) { $attempts[$key] = 0 }
            # Repeated actions never reset the screen's independent 120s timer.
            if ($attempts[$key] -lt 3) {
                Invoke-VisibleControl $action
                $attempts[$key]++
                Add-RehearsalEvent ([ordered]@{ type = 'action'; kind = $action.kind; name = $action.name; attempt = $attempts[$key] })
            }
        }
        Start-Sleep -Milliseconds 500
    }
    Add-RehearsalEvent ([ordered]@{ type = 'complete' })
    $exitCode = 0
} catch {
    Add-RehearsalFailure $_ 'E2E_DESKTOP_AUTOMATION_ERROR'
    try { Save-DesktopCapture 'failure' } catch { }
    try { Save-SetupCapture ('Failure - ' + $script:LastTitle) } catch { }
} finally {
    # Cleanup is not sign-in or resume evidence.
    if ($null -ne $script:Setup) {
        try {
            $script:Setup.Refresh()
            if (-not $script:Setup.HasExited) {
                $null = $script:Setup.CloseMainWindow()
                if (-not $script:Setup.WaitForExit(5000)) {
                    & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $script:Setup.Id /T /F | Out-Null
                }
            }
        } catch { }
    }
    try { Copy-SetupLogs ([DateTime]::Parse($configuration.startedUtc).ToUniversalTime()) }
    catch { Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = 'E2E_LOG_COLLECTION_FAILED' }); $exitCode = 1 }
    Add-RehearsalEvent ([ordered]@{ type = 'end' })
    Write-RehearsalJson (Join-Path $configuration.scratch 'worker-result.json') ([ordered]@{ exitCode = $exitCode })
}
exit $exitCode
