# Native offline tests. No CLI, download, installation, browser or credential access.
[CmdletBinding()]
param()
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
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
    foreach ($call in @('platform','node-install','git-install','claude-install','bundle','number-one')) { Assert-True ($script:Calls.Contains($call)) ('missing call: '+$call) }
    Assert-True (@($script:Calls | Where-Object { $_ -eq 'node-check' }).Count -eq 2) 'no installed-node recheck'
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
Case 'Git explicit user directory runs without elevation or ready box' {
    Reset-Native; Install-Git
    Assert-True ($script:Processes.Count -eq 1 -and $script:Processes[0].SameWindow -and
        -not $script:Processes[0].Verb -and -not $script:Events.Contains('ready-decision') -and
        $script:Processes[0].Args -ceq ('/CURRENTUSER /DIR="'+(Join-Path $env:LOCALAPPDATA 'Programs\Git')+'" /VERYSILENT /NORESTART /SP- /NOICONS /COMPONENTS=')) 'Git user target changed'
}
Case 'Git error 740 then Ready Yes elevates the same command' {
    Reset-Native; $script:ElevationRequired=$true; Install-Git
    Assert-True (($script:Events -join ',') -ceq 'verified-download,start-attempt,ready-decision,start-attempt,refresh' -and
        $script:Processes.Count -eq 1 -and $script:Processes[0].Verb -ceq 'RunAs') 'Git elevation not gated'
}
Case 'Git error 740 then Ready No never launches installer' {
    Reset-Native; $script:ElevationRequired=$true; $script:AllowReady=$false; $caught=$false
    try { Install-Git } catch { $caught=$_.Exception.Message -ceq 'WINDOWS_NOT_READY' }
    Assert-True ($caught -and ($script:Events -join ',') -ceq 'verified-download,start-attempt,ready-decision' -and
        $script:Processes.Count -eq 0) 'Git No reached elevated process'
}
Case 'Git other start failure never requests elevation' {
    Reset-Native; $script:StartError=5; $caught=$false
    try { Install-Git } catch { $caught=$true }
    Assert-True ($caught -and $script:Events.Contains('start-attempt') -and
        -not $script:Events.Contains('ready-decision') -and $script:Processes.Count -eq 0) 'Git failure retried with elevation'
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
Write-Host ('Native offline cases passed: '+$script:Pass+'; no external process or credential access.')
