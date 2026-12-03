# Native offline tests. No CLI, download, installation, browser or credential access.
[CmdletBinding()]
param([string]$BundleWorkspace)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
# Keep the existing offline fixture independent of this PC's proxy/PAC settings.
$env:BRAIN_SETUP_PROXY='direct'
$script:Pass = 0
$env:HOME=Join-Path $PSScriptRoot ('home-setup-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
$env:BRAIN_NO_WRANGLER_LOGIN='1'
function Assert-True($Value, [string]$Message) { if (-not $Value) { throw $Message } }
function Case([string]$Name, [scriptblock]$Body) { & $Body; $script:Pass++; Write-Host ('PASS ' + $Name) }
$tokens = $null; $errors = $null
foreach ($name in @('setup.ps1','build.ps1','self-test.ps1')) {
    $null = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $name), [ref]$tokens, [ref]$errors)
    Assert-True ($errors.Count -eq 0) ('Parser: ' + $name)
}
. (Join-Path $PSScriptRoot 'setup.ps1') -FunctionsOnly
$script:Round4Private=(Get-Command Confirm-Private).ScriptBlock
$script:Round4Status=(Get-Command Invoke-ClaudeAuthStatus).ScriptBlock
$script:AllowConsent=$true
function Show-YesNo([string]$Text) { $script:Calls.Add('consent'); return $script:AllowConsent }
# Every external side effect on the orchestration path is replaced, not run.
$script:Calls = New-Object 'System.Collections.Generic.List[string]'
$script:Node = @{ Present=$true; Ready=$true; Major=24; Arch='x64' }
$script:Git = $true; $script:Claude = $true; $script:Reboot = $false
function Assert-SetupPins { $script:Calls.Add('pins') }
function Assert-Platform { $script:Calls.Add('platform') }
function Refresh-Path { $script:Calls.Add('path-refresh') }
function Get-NodeState { $script:Calls.Add('node-check'); return $script:Node }
function Test-Git { $script:Calls.Add('git-check'); return $script:Git }
function Find-Claude { $script:Calls.Add('claude-check'); if ($script:Claude) { return 'fixture-claude.exe' }; return $null }
function Install-Node { $script:Calls.Add('node-install'); $script:Node.Ready=$true; return $script:Reboot }
function Install-Git { $script:Calls.Add('git-install'); $script:Git=$true }
function Invoke-ClaudeAuthStatus([string]$Claude) { $script:Calls.Add('auth-status'); return 0 }
function Install-Claude { $script:Calls.Add('claude-install'); $script:Claude=$true }
function Get-ClientBundle { $script:Calls.Add('bundle'); return 'fixture-kit' }
function Open-NumberOne([string]$kit) { $script:Calls.Add('number-one'); Assert-True ($kit -ceq 'fixture-kit') 'handoff path changed' }
Case 'present tools skip; green bundle handoff reached' {
    Invoke-Setup
    Assert-True ($script:Calls.Contains('bundle') -and $script:Calls.Contains('number-one')) 'handoff not reached'
    Assert-True (-not $script:Calls.Contains('node-install') -and -not $script:Calls.Contains('git-install') -and -not $script:Calls.Contains('claude-install')) 'present tool reinstalled'
}
Case 'all missing tools install, recheck and hand off' {
    $script:Calls.Clear(); $script:Node=@{Present=$false;Ready=$false;Major=0;Arch=''}; $script:Git=$false; $script:Claude=$false
    Invoke-Setup
    foreach ($call in @('platform','node-install','claude-install','bundle','number-one')) { Assert-True ($script:Calls.Contains($call)) ('missing call: '+$call) }
    Assert-True ($script:Calls.Contains('git-check') -and -not $script:Calls.Contains('git-install')) 'optional Git decision must not install'
    Assert-True (@($script:Calls | Where-Object { $_ -eq 'node-check' }).Count -eq 2) 'no installed-node recheck'
    Assert-True ($script:Calls.IndexOf('claude-install') -lt $script:Calls.IndexOf('auth-status') -and
        $script:Calls.IndexOf('auth-status') -lt $script:Calls.IndexOf('bundle')) 'installed Claude must sign in before handoff'
}
# Replace the removed Git installation/elevation cases with real orchestration
# decisions: missing Git, Windows elevation denial, and an unreadable executable.
foreach ($gitOutcome in @('absent','elevation-denied','unreadable')) {
    Case ('optional Git '+$gitOutcome+' reaches handoff without install or elevation') {
        & {
            $script:Calls.Clear(); $script:Node=@{Present=$true;Ready=$true;Major=24;Arch='x64'}
            $script:Claude=$true
            function Test-Git {
                $script:Calls.Add('git-check')
                if ($gitOutcome -ceq 'elevation-denied') { throw [ComponentModel.Win32Exception]::new(740) }
                if ($gitOutcome -ceq 'unreadable') { throw 'GIT_UNREADABLE' }
                return $false
            }
            function Get-VerifiedDownload { $script:Calls.Add('unexpected-download'); throw 'UNEXPECTED_DOWNLOAD' }
            function Start-Process { $script:Calls.Add('unexpected-process'); throw 'UNEXPECTED_PROCESS' }
            function Add-ClaudeUserPath { $script:Calls.Add('claude-path') }
            Invoke-Setup
            Assert-True (@($script:Calls | Where-Object { $_ -ceq 'git-check' }).Count -eq 1 -and
                $script:Calls.Contains('auth-status') -and $script:Calls.Contains('bundle') -and
                $script:Calls.Contains('number-one')) 'optional Git decision or handoff not reached'
            Assert-True ($script:Calls.IndexOf('git-check') -lt $script:Calls.IndexOf('auth-status') -and
                $script:Calls.IndexOf('auth-status') -lt $script:Calls.IndexOf('bundle') -and
                $script:Calls.IndexOf('bundle') -lt $script:Calls.IndexOf('number-one')) 'optional Git handoff ordering changed'
            Assert-True (@($script:Calls | Where-Object { $_ -like '*-install' -or $_ -like 'unexpected-*' }).Count -eq 0 -and
                @($script:Calls | Where-Object { $_ -ceq 'consent' }).Count -eq 1) 'optional Git installed, downloaded or requested elevation'
        }
    }
}
Case 'rerun skips completed prerequisite installs' {
    $script:Calls.Clear(); Invoke-Setup
    Assert-True ($script:Calls.Contains('node-check') -and $script:Calls.Contains('bundle')) 'rerun decision not reached'
    Assert-True (@($script:Calls | Where-Object { $_ -like '*-install' }).Count -eq 0) 'rerun installed a tool'
}
Case 'newer incompatible Node stops before download; decision reached' {
    $script:Calls.Clear(); $script:Node=@{Present=$true;Ready=$false;Major=25;Arch='ia32'}
    $caught=$false; try { Invoke-Setup } catch { $caught=$_.Exception.Message -eq 'NODE_INCOMPATIBLE' }
    Assert-True ($caught -and $script:Calls.Contains('node-check')) 'wrong stop or decision not reached'
    Assert-True (-not $script:Calls.Contains('node-install') -and -not $script:Calls.Contains('bundle')) 'downgrade or handoff after stop'
}
Case 'MSI reboot code stops with no bundle; node install reached' {
    $script:Calls.Clear(); $script:Node=@{Present=$false;Ready=$false;Major=0;Arch=''}; $script:Reboot=$true
    $caught=$false; try { Invoke-Setup } catch { $caught=$_.Exception.Message -eq 'REBOOT_REQUIRED' }
    Assert-True ($caught -and $script:Calls.Contains('node-install') -and -not $script:Calls.Contains('bundle')) 'reboot stop did not run'
    $script:Reboot=$false
}
# Exercise the real download/hash decision, with only transport mocked.
$scratch=Join-Path $env:HOME ('setup-test-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$script:TransportCalls=0
$script:PinChecks=0
$script:RealAssertPin=(Get-Command Assert-Pin).ScriptBlock
function Assert-Pin([string]$Url,[string]$Hash,[string[]]$Hosts) {
    $script:PinChecks++
    & $script:RealAssertPin $Url $Hash $Hosts
}
function Save-Https([string]$Url,[string]$Destination,[string[]]$AllowedHosts) {
    $script:TransportCalls++; [IO.File]::WriteAllText($Destination,'fixture-bytes')
}
try {
    $fixture=Join-Path $scratch 'fixture'; [IO.File]::WriteAllText($fixture,'fixture-bytes')
    $good=(Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash.ToLowerInvariant()
    Case 'verified download green control' {
        $script:TransportCalls=0
        Get-VerifiedDownload 'https://nodejs.org/dist/fixture' (Join-Path $scratch 'good') $good 13 @('nodejs.org')
        Assert-True ($script:TransportCalls -eq 1) 'transport not reached'
    }
    Case 'hash mismatch stops after transport' {
        $script:TransportCalls=0; $caught=$false
        try { Get-VerifiedDownload 'https://nodejs.org/dist/fixture' (Join-Path $scratch 'bad') ('0'*64) 13 @('nodejs.org') } catch { $caught=$_.Exception.Message -eq 'DOWNLOAD_HASH' }
        Assert-True ($caught -and $script:TransportCalls -eq 1) 'hash decision not reached'
    }
    Case 'size mismatch stops after transport' {
        $script:TransportCalls=0; $caught=$false
        try { Get-VerifiedDownload 'https://nodejs.org/dist/fixture' (Join-Path $scratch 'short') $good 14 @('nodejs.org') } catch { $caught=$_.Exception.Message -eq 'DOWNLOAD_SIZE' }
        Assert-True ($caught -and $script:TransportCalls -eq 1) 'size decision not reached'
    }
    Case 'unresolved pin stops before transport after pin decision' {
        $script:TransportCalls=0; $script:PinChecks=0; $caught=$false
        try { Get-VerifiedDownload 'https://nodejs.org/dist/fixture' (Join-Path $scratch 'pin') 'PIN_ME_FIXTURE_SHA256' 0 @('nodejs.org') } catch { $caught=$_.Exception.Message -eq 'PIN_REQUIRED' }
        Assert-True ($caught -and $script:PinChecks -eq 1 -and $script:TransportCalls -eq 0) 'pin decision not reached or guard failed'
    }
} finally { Remove-Item -LiteralPath $scratch -Recurse -Force }
# Original mocked orchestration green controls ran above; now decline merged consent.
Case 'merged preparation consent No stops before tool checks' {
    $script:Calls.Clear(); $script:AllowConsent=$false; $caught=$false
    try { Invoke-Setup } catch { $caught=$_.Exception.Message -ceq 'PREPARATION_NOT_APPROVED' }
    Assert-True ($caught -and $script:Calls.Contains('platform') -and $script:Calls.Contains('consent') -and
        -not $script:Calls.Contains('node-check') -and -not $script:Calls.Contains('bundle')) 'consent No did not stop'
    $script:AllowConsent=$true
}
# Reload real functions, then mock only their process/download/UI boundaries.
. (Join-Path $PSScriptRoot 'setup.ps1') -FunctionsOnly
Case 'real artifact pins pass offline release guard' {
    $script:BundleIsFixture=$false
    Assert-SetupPins
}
Case 'fixture artifact is blocked before release build or use' {
    $script:BundleIsFixture=$true; $caught=$false
    try { Assert-SetupPins } catch { $caught=$_.Exception.Message -ceq 'BUNDLE_FIXTURE_NOT_RELEASE' }
    Assert-True $caught 'fixture release decision not reached'
}

$script:Events=New-Object 'System.Collections.Generic.List[string]'
$script:Processes=New-Object 'System.Collections.Generic.List[object]'
$script:AllowReady=$true; $script:ElevationRequired=$false; $script:StartError=0; $script:ExitCode=0
function Get-WorkFolder { return $PSScriptRoot }
function Get-VerifiedDownload { param($Url,$Destination,$Hash,$Bytes,$Hosts) $script:Events.Add('verified-download') }
function Show-YesNo([string]$Text) { $script:Events.Add('ready-decision'); return $script:AllowReady }
function Refresh-Path { $script:Events.Add('refresh') }
function Start-Process {
    param($FilePath,$ArgumentList,$Verb,$WorkingDirectory,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
    $script:Events.Add('start-attempt')
    if (($script:ElevationRequired -and $Verb -cne 'RunAs') -or $script:StartError) {
        $code=if ($script:StartError) { $script:StartError } else { 740 }
        throw [ComponentModel.Win32Exception]::new($code)
    }
    $script:Processes.Add([pscustomobject]@{File=$FilePath;Args=$ArgumentList;Verb=$Verb;SameWindow=$NoNewWindow})
    return [pscustomobject]@{ExitCode=$script:ExitCode}
}
function Reset-Native {
    $script:Events.Clear(); $script:Processes.Clear(); $script:AllowReady=$true
    $script:ElevationRequired=$false; $script:StartError=0; $script:ExitCode=0
}
Case 'Node Ready Yes reaches verified MSI elevation' {
    Reset-Native; $reboot=Install-Node
    Assert-True (-not $reboot -and ($script:Events -join ',') -ceq 'verified-download,ready-decision,start-attempt,refresh' -and
        $script:Processes.Count -eq 1 -and $script:Processes[0].File.EndsWith('msiexec.exe') -and
        $script:Processes[0].Verb -ceq 'RunAs') 'Node green did not reach MSI'
}
Case 'Node Ready No reaches decision and never starts MSI' {
    Reset-Native; $script:AllowReady=$false; $caught=$false
    try { Install-Node } catch { $caught=$_.Exception.Message -ceq 'WINDOWS_NOT_READY' }
    Assert-True ($caught -and ($script:Events -join ',') -ceq 'verified-download,ready-decision' -and
        $script:Processes.Count -eq 0) 'Node No did not stop before MSI'
}
# The three reached no-Git handoff cases above retain the removed branch coverage.
Case 'Git installer is absent from the real engine' {
    $engineText=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'engine/setup.ps1') -Raw
    Assert-True ($engineText.Contains('function Use-ExistingGit') -and
        -not $engineText.Contains('function Install-Git') -and -not $engineText.Contains('$script:GitUrl')) 'Git download/install remained reachable'
}
Case 'same console number-one handoff carries consent and waits' {
    Reset-Native; Open-NumberOne $PSScriptRoot
    Assert-True ($script:Processes.Count -eq 1 -and $script:Processes[0].SameWindow -and
        $script:Processes[0].Args.EndsWith('" -SetupConsent')) 'separate window or duplicate consent'
}
Case 'number-one failure propagates without another stage' {
    Reset-Native; $script:ExitCode=1; $caught=$false
    try { Open-NumberOne $PSScriptRoot } catch { $caught=$_.Exception.Message -ceq 'NUMBER_ONE_STOPPED' }
    Assert-True ($caught -and $script:Processes.Count -eq 1 -and $script:NativeExit -eq 1) 'child stop lost'
}
# Real candidate lookup and Test-Git path, with only version execution mocked.
$script:CandidateCalls=0; $script:VersionCalls=0; $script:FoundGit=''
$script:RealCandidates=(Get-Command Get-GitCandidates).ScriptBlock
function Get-GitCandidates { $script:CandidateCalls++; & $script:RealCandidates }
function Invoke-GitVersion([string]$Path) { $script:VersionCalls++; $script:FoundGit=$Path }
function Get-Command { param($Name,$CommandType,$ErrorAction) return $null }
function Test-Path { param($LiteralPath,$PathType) return $LiteralPath -ceq $script:ExpectedGit }
foreach ($location in @('per-user folder','Program Files')) {
    Case ('Git found in '+$location) {
        $script:ExpectedGit=if ($location -ceq 'per-user folder') { Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe' } else { Join-Path $env:ProgramFiles 'Git\cmd\git.exe' }
        $script:CandidateCalls=0; $script:VersionCalls=0
        Assert-True ((Test-Git) -and $script:CandidateCalls -eq 1 -and $script:VersionCalls -eq 1 -and
            $script:FoundGit -ceq $script:ExpectedGit -and $script:GitLocation -ceq $location) 'Git location decision not reached'
    }
}
Case 'Git absent reaches both candidate checks without version execution' {
    $script:ExpectedGit=''; $script:CandidateCalls=0; $script:VersionCalls=0
    Assert-True (-not (Test-Git) -and $script:CandidateCalls -eq 1 -and $script:VersionCalls -eq 0) 'Git absence decision not reached'
}
if ($script:Pass -ne 23) { throw ('CASE_COUNT '+$script:Pass) }

# Round 4: native sign-in and repair regressions. Local scope restores earlier mocks.
& {
    $script:AuthEvents=[Collections.Generic.List[string]]::new()
    $script:AuthLines=[Collections.Generic.List[string]]::new()
    $script:AuthStates=@(0); $script:AuthIndex=0; $script:AuthLoginExit=0; $script:AuthStartFails=$false
    $script:AuthProcesses=[Collections.Generic.List[object]]::new()
    function Write-Host { param([object]$Object) $script:AuthLines.Add([string]$Object); $script:AuthEvents.Add('line:'+([string]$Object)) }
    function Invoke-ClaudeAuthStatus([string]$Claude) {
        $script:AuthEvents.Add('status'); $index=$script:AuthIndex; $script:AuthIndex++
        if ($index -ge $script:AuthStates.Count) { throw 'UNEXPECTED_STATUS_CALL' }
        return $script:AuthStates[$index]
    }
    function Start-Process {
        param($FilePath,$ArgumentList,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
        $script:AuthEvents.Add('login')
        if ($script:AuthStartFails) { throw 'FIXTURE_START_FAILED' }
        $script:AuthProcesses.Add([pscustomobject]@{File=$FilePath;Args=$ArgumentList;SameWindow=$NoNewWindow;Wait=$Wait;PassThru=$PassThru})
        return [pscustomobject]@{ExitCode=$script:AuthLoginExit}
    }
    function Reset-Auth([int[]]$States) {
        $script:AuthEvents.Clear(); $script:AuthLines.Clear(); $script:AuthProcesses.Clear()
        $script:AuthStates=$States; $script:AuthIndex=0; $script:AuthLoginExit=0; $script:AuthStartFails=$false
        $script:ClientStopMessage='Setup paused; keep this window open while your installer reviews the support note.'
    }
    function Confirm-Private([string]$Action) { & $script:Round4Private $Action }
    function Save-SetupStopNote([string[]]$Lines) {
        $script:SavedSetupNote=@($Lines)
        return 'fixture-help/SEND-TO-INSTALLER.txt'
    }
    function Invoke-AuthPath {
        Ensure-ClaudeSignedIn 'fixture-claude.exe'
        $script:AuthEvents.Add('tools')
    }
    function Assert-Auth($Ok,[string]$Id) {
        Case $Id { Assert-True $Ok $Id }
    }
    Reset-Auth @(1,0); Invoke-AuthPath
    Assert-Auth (($script:AuthEvents -join '|') -ceq ('status|line:Installer: give control back to your client now.|line:Client: stop sharing and recording. Keep remote control off for this private step.|line:Sign in to Claude in the browser window that just opened, then come back here.|login|status|tools')) 'auth-handoff-login-recheck-tools-order'
    Assert-Auth ($script:AuthProcesses.Count -eq 1 -and $script:AuthProcesses[0].File -ceq 'fixture-claude.exe' -and
        $script:AuthProcesses[0].Args -ceq 'auth login' -and $script:AuthProcesses[0].SameWindow -and
        $script:AuthProcesses[0].Wait -and $script:AuthProcesses[0].PassThru) 'auth-interactive-same-console-wait'
    Reset-Auth @(0); Invoke-AuthPath
    Assert-Auth (($script:AuthEvents -join '|') -ceq 'status|tools' -and $script:AuthProcesses.Count -eq 0 -and $script:AuthLines.Count -eq 0) 'auth-already-signed-in-silent'
    foreach ($arm in @('cancel','failure','start-error','still-signed-out','status-error')) {
        # A green control reaches the same code before each stop arm.
        Reset-Auth @(1,0); Invoke-AuthPath
        Assert-Auth ($script:AuthEvents.Contains('tools') -and $script:AuthEvents.Contains('login')) ('auth-control-'+$arm)
        Reset-Auth @(1,0)
        if ($arm -ceq 'cancel') { $script:AuthLoginExit=130 }
        if ($arm -ceq 'failure') { $script:AuthLoginExit=1 }
        if ($arm -ceq 'start-error') { $script:AuthStartFails=$true }
        if ($arm -ceq 'still-signed-out') { $script:AuthStates=@(1,1) }
        if ($arm -ceq 'status-error') { $script:AuthStates=@(2) }
        $caught=$false
        try { Invoke-AuthPath } catch { $caught=$_.Exception.Message -in @('CLAUDE_SIGN_IN_STOPPED','CLAUDE_AUTH_STATUS_FAILED') }
        Assert-Auth ($caught -and $script:AuthEvents.Contains('status') -and -not $script:AuthEvents.Contains('tools') -and
            (($arm -ceq 'status-error' -and -not $script:AuthEvents.Contains('login')) -or
             ($arm -cne 'status-error' -and $script:AuthEvents.Contains('login')))) ('auth-stop-'+$arm)
        $script:AuthLines.Clear()
        Write-StopNote
        Assert-Auth ($script:AuthLines.Count -eq 2 -and $script:AuthLines[0] -ceq $script:ClientStopMessage -and
            $script:AuthLines[1].Contains('SEND-TO-INSTALLER.txt') -and
            -not (($script:AuthLines -join '|') -match 'auth login|auth status|Next:|--')) ('auth-one-client-sentence-'+$arm)
        Assert-Auth (($script:SavedSetupNote -join '|').Contains('claude auth status') -and
            ($script:SavedSetupNote -join '|').Contains('claude auth login')) ('auth-installer-only-repair-'+$arm)
    }
}


# Exercise the real status invocation with a harmless PowerShell function, never a CLI.
& {
    $script:StatusFixtureCalls=0; $script:StatusFixtureExit=0; $script:StatusFixtureSetsExit=$true
    function Invoke-StatusFixture([string]$Group,[string]$Action) {
        $script:StatusFixtureCalls++; $script:StatusFixtureArguments=$Group+'|'+$Action
        if ($script:StatusFixtureSetsExit) { $global:LASTEXITCODE=$script:StatusFixtureExit }
        'fixture-status-payload-never-replayed'
    }
    function Assert-Status($Ok,[string]$Id) {
        Case $Id { Assert-True $Ok $Id }
    }
    foreach ($code in @(0,1,2)) {
        $script:StatusFixtureExit=$code; $script:StatusFixtureCalls=0
        $result=@(& $script:Round4Status 'Invoke-StatusFixture')
        Assert-Status ($script:StatusFixtureCalls -eq 1 -and $script:StatusFixtureArguments -ceq 'auth|status' -and
            $result.Count -eq 1 -and $result[0] -eq $code) ('auth-status-exit-and-output-'+$code)
    }
    $script:StatusFixtureSetsExit=$false; $script:StatusFixtureCalls=0; $caught=$false
    try { & $script:Round4Status 'Invoke-StatusFixture' } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_AUTH_STATUS_FAILED' }
    Assert-Status ($caught -and $script:StatusFixtureCalls -eq 1) 'auth-status-no-stale-success'
}

# Actual Setup ordering, with every platform, UI, transport and child boundary mocked.
& {
    $script:SetupTrace=[Collections.Generic.List[string]]::new()
    $script:SetupSignedIn=$false; $script:SetupLoginResult=0
    function Assert-Platform { }
    function Assert-SetupPins { }
    function Refresh-Path { }
    function Show-YesNo([string]$Text) { return $true }
    function Write-Host { param([object]$Object) }
    function Get-NodeState { return @{Ready=$true} }
    function Test-Git { return $true }
    function Find-Claude { $script:SetupTrace.Add('found'); return 'fixture-claude.exe' }
    function Invoke-ClaudeAuthStatus([string]$Claude) { $script:SetupTrace.Add('status'); if ($script:SetupSignedIn) { return 0 }; return 1 }
    function Start-Process {
        param($FilePath,$ArgumentList,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
        $script:SetupTrace.Add('login'); $script:SetupSignedIn=$script:SetupLoginResult -eq 0
        return [pscustomobject]@{ExitCode=$script:SetupLoginResult}
    }
    function Get-ClientBundle { $script:SetupTrace.Add('bundle'); return 'fixture-kit' }
    function Open-NumberOne([string]$Kit) { $script:SetupTrace.Add('tools-handoff') }
    Invoke-Setup
    Case 'setup actual orchestration signs in before kit and tools handoff' {
        Assert-True (($script:SetupTrace -join '|') -ceq 'found|found|status|login|status|bundle|tools-handoff') 'Setup auth ordering changed'
    }
    $script:SetupTrace.Clear(); $script:SetupSignedIn=$false; $script:SetupLoginResult=130; $caught=$false
    try { Invoke-Setup } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_SIGN_IN_STOPPED' }
    Case 'setup actual cancellation never downloads kit or reaches tools handoff' {
        Assert-True ($caught -and $script:SetupTrace.Contains('login') -and -not $script:SetupTrace.Contains('bundle') -and
            -not $script:SetupTrace.Contains('tools-handoff')) 'Setup cancel escaped'
    }
}

if ($script:Pass -ne 52) { throw ('ROUND4_CASE_COUNT '+$script:Pass) }
if ($BundleWorkspace) {

# Round 4: the actual advisory classifier runs with only note IO/console replaced.
& {
    . (Join-Path $BundleWorkspace 'start.ps1') -FunctionsOnly
    $script:AdviceLines=[Collections.Generic.List[string]]::new()
    $script:AdviceNotes=@(); $script:AdviceWrites=0; $script:AdviceContinued=0; $script:AdviceSaveFails=$false
    function Write-Host { param([object]$Object) $script:AdviceLines.Add([string]$Object) }
    function Save-InstallerNote([string[]]$Lines) {
        $script:AdviceWrites++; $script:AdviceNotes=@($Lines)
        if ($script:AdviceSaveFails) { return $null }
        return 'fixture-help/SEND-TO-INSTALLER.txt'
    }
    function Assert-Advice($Ok,[string]$Id) {
        Case $Id { Assert-True $Ok $Id }
    }
    function Reset-Advice {
        $script:AdviceLines.Clear(); $script:AdviceNotes=@(); $script:AdviceWrites=0
        $script:AdviceContinued=0; $script:AdviceSaveFails=$false
    }
    $known=@('WARN blocked .ps1 shims','WARN no installed Brain CLI was found',
        'WARN not on PATH, but the installed CLI','WARN install with --prefix',
        'WARN CLOUDFLARE_API_TOKEN is present','WARN default.enc',
        'WARN Cloudflare authorization is not proven','WARN could not read the current release')
    Reset-Advice; Write-PreflightAdvisories @()
    Assert-Advice ($script:AdviceLines.Count -eq 0 -and $script:AdviceWrites -eq 0 -and $script:AdvisoryNotes.Count -eq 0) 'advisory-empty-silent'
    Reset-Advice; Write-PreflightAdvisories $known
    Assert-Advice ($script:AdviceLines.Count -eq 1 -and $script:AdviceLines[0] -ceq 'A few optional checks to note; nothing to do now.' -and
        $script:AdviceWrites -eq 1 -and $script:AdviceNotes.Count -eq 9 -and $script:AdvisoryNotes.Count -eq 8 -and
        $script:AdviceNotes[1].Contains('numbered files') -and $script:AdviceNotes[8].Contains('0.4.36')) 'advisory-all-known-folded-with-full-note'
    foreach ($arm in @('unknown','note-write-failure')) {
        Reset-Advice; Write-PreflightAdvisories $known; $script:AdviceContinued++
        Assert-Advice ($script:AdviceWrites -eq 1 -and $script:AdviceContinued -eq 1) ('advisory-control-'+$arm)
        Reset-Advice; $caught=$false
        if ($arm -ceq 'note-write-failure') { $script:AdviceSaveFails=$true }
        try {
            if ($arm -ceq 'unknown') { Write-PreflightAdvisories @($known[0],'WARN fixture unrecognized check') }
            else { Write-PreflightAdvisories $known }
            $script:AdviceContinued++
        } catch { $caught=$_.Exception.Message -in @('PREFLIGHT_ADVISORY_REVIEW','INSTALLER_NOTE_NOT_SAVED') }
        Assert-Advice ($caught -and $script:AdvisoryNotes.Count -gt 0 -and $script:AdviceContinued -eq 0 -and
            $script:AdviceLines.Count -eq 0 -and
            (($arm -ceq 'unknown' -and $script:AdviceWrites -eq 0) -or
             ($arm -ceq 'note-write-failure' -and $script:AdviceWrites -eq 1))) ('advisory-stop-'+$arm)
    }
}

    if ($script:Pass -ne 58) { throw ('ROUND4_FULL_CASE_COUNT '+$script:Pass) }
}
Write-Host ('Native offline cases passed: '+$script:Pass+'; no external process or credential access.')
