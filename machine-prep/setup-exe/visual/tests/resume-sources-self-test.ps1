# Offline Windows PowerShell 5.1. Only synthetic records; no CLI, provider or browser.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Kit,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Kit=[IO.Path]::GetFullPath($Kit);$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'RESUME_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:APPDATA=Join-Path $Output 'roaming';$env:LOCALAPPDATA=Join-Path $Output 'local'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)) { $null=New-Item -ItemType Directory -Path $directory }
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'
. (Join-Path $env:BRAIN_SETUP_SESSION 'visual-bridge.ps1')
. (Join-Path $env:BRAIN_SETUP_SESSION 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Kit 'steps.ps1')) -StepsFunctionsOnly
$script:Checks=0;$script:StatusCalls=0;$script:ModelCalls=0;$script:Questions=@();$script:Operations=@()
$script:Identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}
$script:SetupSavedState=@{identity=$script:Identity;choices=@{revision=1;answerModel='built-in'}}
$script:Utf8=[Text.UTF8Encoding]::new($false)
$script:Done='This stage returned exit zero; live acceptance is separate.'
$script:HostName='fixture.invalid';$script:Mode='pending';$script:Choice='later'
function Check([bool]$Value,[string]$Name) {
    if (-not $Value) { throw ('RESUME_SOURCES_ASSERT_'+$Name) }
    $script:Checks++;Write-Host ('PASS '+$Name)
}
function Invoke-BrainCommand { throw 'FIXTURE_CLI_FORBIDDEN' }
function Invoke-SetupCommand { throw 'FIXTURE_CREATION_FORBIDDEN' }
function Start-Process { throw 'FIXTURE_PROCESS_FORBIDDEN' }
function Open-Claude { throw 'FIXTURE_SESSION_FORBIDDEN' }
function Get-SetupScopeDigest { 'c'*64 }
function Get-SetupSavedFolder { return $null }
function Write-VisualEvent { }
function Write-VisualWorkEvent { }
function Get-ProductPlan { @{manifest=@{final_hostname=$script:HostName;final_hostname_invalid=$false;record_state='provisioned'}} }
function Invoke-VisualAnswerSetup($Identity,$Model) { $script:ModelCalls++ }
function Confirm-SetupAction($Key) { $script:Questions+=@($Key);return $true }
function Request-SetupAnswer($Key) { $script:Questions+=@($Key);return @{action=$script:Choice} }
function Get-SetupClock { [DateTimeOffset]::Parse('2026-12-01T12:00:00Z') }
function Invoke-InstallerKitOperation($Operation,$RequestInput) {
    $script:Operations+=@($Operation)
    if ($Operation -ceq 'stage-status' -and $RequestInput.stage -ceq 'passkey') {
        $script:StatusCalls++
        if ($script:Mode -ceq 'pending') { return @{status='pending'} }
        return @{status='verified';attempt=@{attempt=('e'*24);hostname=$script:HostName;accountId=$script:Identity.accountId};
            receipt=@{attempt=('e'*24);rpId=$script:HostName;enrollment='verified';testSignIn=$(if ($script:Mode -ceq 'bad-receipt') {'pending'} else {'verified'});expiresAt=1}}
    }
    if ($Operation -ceq 'passkey-start') {
        return @{status='verified';attempt=@{attempt=('e'*24);hostname=$script:HostName;accountId=$script:Identity.accountId};
            receipt=@{attempt=('e'*24);rpId=$script:HostName;enrollment='verified';testSignIn='verified';expiresAt=1796126460000L}}
    }
    if ($Operation -ceq 'stage-status') {
        if ($RequestInput.stage -ceq 'journey') { return @{status=$script:Journey} }
        return @{status='verified';manifestIdentity=$script:Identity.manifestIdentity}
    }
    if ($Operation -cin @('journey','reopen')) {
        return @{status='verified';manifestIdentity=$(if ($script:WrongIdentity) {'d'*64} else {$script:Identity.manifestIdentity})}
    }
    throw 'FIXTURE_OPERATION_FORBIDDEN'
}
function Marker([string]$Name,[string]$Text=$script:Done) {
    [IO.File]::WriteAllText((Join-Path $script:Run $Name),$Text,$script:Utf8)
}
function New-Run([string]$Passkey) {
    $script:Run=Join-Path $Output ([Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path $script:Run
    Marker 'CREATE-DONE.txt'
    if ($Passkey -ceq 'later') { Marker 'PASSKEY-LATER.txt' (Get-PasskeyLaterText) }
    if ($Passkey -ceq 'done') { Marker 'PASSKEY-DONE.txt' }
    $script:Questions=@();$script:Operations=@();$script:StatusCalls=0;$script:ModelCalls=0
}
foreach ($saved in @('pending','later','done')) {
    foreach ($status in @('pending','verified')) {
        New-Run $saved;$script:Mode=$status
        Finish-VisualCreation
        $expectQuestion=$saved -ceq 'pending' -and $status -ceq 'pending'
        Check ($script:StatusCalls -eq 1 -and $script:ModelCalls -eq 1) ('real-status-and-model-reached-'+$saved+'-'+$status)
        Check (($script:Questions -join ',') -ceq $(if ($expectQuestion) {'host.approve,passkey.choice'} else {''})) ('only-unfinished-question-'+$saved+'-'+$status)
        Check ($script:Operations -cnotcontains 'passkey-start') ('no-automatic-passkey-start-'+$saved+'-'+$status)
    }
}
New-Run 'pending';$script:Mode='pending';$script:Choice='open'
Finish-VisualCreation
Check ($script:StatusCalls -eq 1 -and $script:Operations -ccontains 'passkey-start' -and
    (Get-PasskeyState $script:Run) -ceq 'done') 'explicit-open-still-checks-live-receipt'
New-Run 'later';$script:Mode='bad-receipt'
$code='OK';try { Finish-VisualCreation } catch { $code=$_.Exception.Message }
Check ($script:StatusCalls -eq 1 -and $code -ceq 'PASSKEY_NOT_VERIFIED' -and $script:ModelCalls -eq 0) 'bad-enrollment-receipt-never-becomes-proof'
New-Run 'later';$script:Mode='pending';Marker 'PASSKEY-LATER.txt' 'invalid fixture marker'
$code='OK';try { Finish-VisualCreation } catch { $code=$_.Exception.Message }
Check ($script:StatusCalls -eq 1 -and $code -ceq 'PASSKEY_STATE_UNRECOGNIZED' -and $script:Questions.Count -eq 0) 'malformed-deferral-cannot-skip-question'

# Execute the real continuation through connection proofs and journey selection.
# Creation reconciliation is exercised above; this callback records its boundary.
function Save-FinishedSetupContext { }
function Restore-VisualNumberedStage { }
function Invoke-SetupFinishChecks { $script:Finishes++ }
foreach ($journey in @('pending','verified')) {
    foreach ($missing in @('none','google','claude')) {
        New-Run 'later'
        Marker 'START-READY.txt' 'Preparation completed; this is not setup or release acceptance.'
        Marker 'NUMBER-2-DONE.txt'
        if ($missing -cne 'google') { Marker 'GOOGLE-CONNECTED.txt' }
        if ($missing -cne 'claude') { Marker 'CLAUDE-CONNECTED.txt' }
        $script:Journey=$journey;$script:WrongIdentity=$false;$script:Finishes=0;$script:Stages=@()
        Invoke-NumberedFlow 3 { param($Number) $script:Stages+=@($Number) } { throw 'FIXTURE_SESSION_FORBIDDEN' }
        $expected='2'+$(if ($missing -ceq 'google') {',3'} elseif ($missing -ceq 'claude') {',4'} else {''})
        Check (($script:Stages -join ',') -ceq $expected -and $script:Finishes -eq 1) ('only-unfinished-stage-'+$journey+'-'+$missing)
        Check ($script:Operations -ccontains $(if ($journey -ceq 'verified') {'reopen'} else {'journey'})) ('authoritative-journey-route-'+$journey+'-'+$missing)
    }
}
$script:WrongIdentity=$true;$script:Finishes=0;$script:Operations=@()
$code='OK';try { Invoke-NumberedFlow 3 { } { throw 'FIXTURE_SESSION_FORBIDDEN' } } catch { $code=$_.Exception.Message }
Check ($script:Operations -ccontains 'reopen' -and $script:Finishes -eq 0 -and $code -ceq 'SETUP_JOURNEY_PENDING') 'wrong-identity-cannot-reach-finish'
if ($script:Checks -ne 34) { throw 'RESUME_SOURCES_CHECK_COUNT' }
Write-Host ('SUMMARY '+$script:Checks+'/'+$script:Checks+' reached decisions; no CLI, provider or browser')
