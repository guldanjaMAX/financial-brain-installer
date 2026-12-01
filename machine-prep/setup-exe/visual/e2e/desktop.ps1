# Real owner path on a disposable Windows desktop; never run on an owner PC.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Config)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows.ps1')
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
    Add-RehearsalEvent ([ordered]@{ type = 'launch'; pid = $script:Setup.Id; skipUpdate = $true })
}
function Close-SetupNormally {
    $closeClock = [Diagnostics.Stopwatch]::StartNew()
    $lastCloseMs = -2000
    while (-not $script:Setup.HasExited) {
        if ($closeClock.Elapsed.TotalSeconds -gt 120) { throw 'E2E_SETUP_DID_NOT_CLOSE' }
        try { $null = Observe-Setup }
        catch {
            $script:Setup.Refresh()
            if ($_.Exception.Message -ceq 'E2E_SETUP_EXITED' -and $script:Setup.HasExited) { break }
            throw
        }
        if ($closeClock.ElapsedMilliseconds - $lastCloseMs -ge 1500) {
            $null = $script:Setup.CloseMainWindow()
            $lastCloseMs = $closeClock.ElapsedMilliseconds
        }
        Start-Sleep -Milliseconds 300
        $script:Setup.Refresh()
    }
    Add-RehearsalEvent ([ordered]@{ type = 'closed'; pid = $script:Setup.Id; forced = $false })
}
function Watch-Cloudflare($Action, [string]$ExpectedTitle) {
    $baseline = Get-OAuthProcessSnapshot
    $samples = New-Object 'System.Collections.Generic.List[object]'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    Invoke-VisibleControl $Action
    Add-RehearsalEvent ([ordered]@{ type = 'oauth-click'; name = $Action.name; pid = $script:Setup.Id })
    $lastSampleMs = -500
    do {
        if ($watch.ElapsedMilliseconds - $lastSampleMs -ge 400) {
            $probe = Get-OAuthProcessSnapshot
            $oldSockets = @($baseline.listeners | ForEach-Object { '{0}:{1}:{2}' -f $_.pid, $_.address, $_.port })
            $newSockets = @($probe.listeners | Where-Object { ('{0}:{1}:{2}' -f $_.pid, $_.address, $_.port) -notin $oldSockets })
            $samples.Add([ordered]@{ elapsedMs = $watch.ElapsedMilliseconds; processes = $probe.processes; listeners = $newSockets })
            $lastSampleMs = $watch.ElapsedMilliseconds
            $null = Observe-Setup
        }
        Start-Sleep -Milliseconds 100
    } while ($watch.ElapsedMilliseconds -lt 30000)
    # An explicit sample after 30s prevents a nominal 30s loop ending with its
    # last evidence sample at 29.6s. Query strings never reach the artifact.
    $probe = Get-OAuthProcessSnapshot
    $newSockets = @($probe.listeners | Where-Object { ('{0}:{1}:{2}' -f $_.pid, $_.address, $_.port) -notin $oldSockets })
    $samples.Add([ordered]@{ elapsedMs = $watch.ElapsedMilliseconds; processes = $probe.processes; listeners = $newSockets })
    Save-DesktopCapture 'cloudflare-browser-after-30s'
    Save-SetupCapture 'Cloudflare handoff after 30 seconds'
    $evidencePath = Join-Path $script:Output 'oauth-evidence.json'
    Write-RehearsalJson $evidencePath ([ordered]@{ clickAttempted = $true; baseline = $baseline.processes;
        baselineListeners = $baseline.listeners; samples = @($samples.ToArray()) })
    $oauth = Invoke-RehearsalPolicy 'oauth' $evidencePath
    Add-RehearsalEvent ([ordered]@{ type = 'oauth'; result = $oauth })

    # Failure of the launch check must still produce close/reopen evidence.
    $oldPid = $script:Setup.Id
    Close-SetupNormally
    Start-ExactSetup
    $resumeClock = [Diagnostics.Stopwatch]::StartNew()
    $observed = $false; $actual = ''; $actionable = $false
    $last = ''; $sameCount = 0
    do {
        $decision = Observe-Setup
        $actual = $decision.title
        if ($actual -ceq $last) { $sameCount++ } else { $sameCount = 0; $last = $actual }
        if ($actual -notin @('Opening Setup', 'Waiting for accessible Setup screen', 'Checking saved progress', 'Checking the next step') -and $sameCount -ge 2) {
            $observed = $true
            $actionable = $decision.action.kind -ceq 'oauth'
            break
        }
        Start-Sleep -Milliseconds 300
    } while ($resumeClock.Elapsed.TotalSeconds -lt 120)
    Save-SetupCapture ('Resume - ' + $actual)
    $resumePath = Join-Path $script:Output 'resume-evidence.json'
    Write-RehearsalJson $resumePath ([ordered]@{ observed = $observed; closed = $true; oldPid = $oldPid; newPid = $script:Setup.Id;
        expectedTitle = $ExpectedTitle; actualTitle = $actual; actionable = $actionable; replayedOnboarding = $false })
    $resume = Invoke-RehearsalPolicy 'resume' $resumePath
    Add-RehearsalEvent ([ordered]@{ type = 'resume'; result = $resume })
    if ($oauth.status -cne 'PASS') { throw 'E2E_CLOUDFLARE_BROWSER_NOT_LAUNCHED' }
    if ($resume.status -cne 'PASS') { throw 'E2E_RESUME_DID_NOT_RETURN_TO_SAME_SCREEN' }
}

try {
    Set-RehearsalEnvironment $configuration.scratchHome
    Test-NormalDesktop
    $sameUser = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ceq $configuration.runnerSid
    if (-not $sameUser) { throw 'E2E_DESKTOP_USER_DIFFERS_FROM_RUNNER' }
    Write-RehearsalJson (Join-Path $configuration.scratch 'worker-pid.json') ([ordered]@{ pid = $PID })
    Write-RehearsalJson (Join-Path $configuration.scratch 'heartbeat.json') ([ordered]@{
        title = 'Starting exact Setup'; enteredAtMs = $script:OffsetMs + $script:Clock.ElapsedMilliseconds })
    Add-RehearsalEvent ([ordered]@{ type = 'desktop'; sameRunnerUser = $sameUser; elevated = $false;
        session = [Diagnostics.Process]::GetCurrentProcess().SessionId; automation = 'UI Automation'; cdp = 'launcher-clears-environment' })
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
        if ($action.kind -ceq 'oauth') {
            Watch-Cloudflare $action $decision.title
            break
        }
        if ($action.kind -ceq 'folder') {
            if (-not $script:State.folderPicked) {
                Select-SyntheticFolder $folder
                $script:State.folderPicked = $true
                Add-RehearsalEvent ([ordered]@{ type = 'action'; kind = 'folder'; synthetic = $true })
            }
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
    $code = 'E2E_DESKTOP_AUTOMATION_ERROR'
    if ($_.Exception.Message -cmatch '^E2E_[A-Z0-9_]+$') { $code = $_.Exception.Message }
    Add-RehearsalEvent ([ordered]@{ type = 'failure'; code = $code; exceptionType = $_.Exception.GetType().FullName })
    try { Save-DesktopCapture 'failure' } catch { }
    try { Save-SetupCapture ('Failure - ' + $script:LastTitle) } catch { }
} finally {
    # Force cleanup is explicitly excluded from close/resume proof above.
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
    Add-RehearsalEvent ([ordered]@{ type = 'end' })
    Write-RehearsalJson (Join-Path $configuration.scratch 'worker-result.json') ([ordered]@{ exitCode = $exitCode })
}
exit $exitCode
