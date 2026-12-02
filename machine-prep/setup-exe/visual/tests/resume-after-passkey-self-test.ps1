# Offline Windows PowerShell 5.1 probe. No browser, Brain CLI or provider is invoked.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Kit,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent)
)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Kit=[IO.Path]::GetFullPath($Kit)
$Root=[IO.Path]::GetFullPath($Root)
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'RESUME_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
# Isolate all state before loading any engine function. Never call a credential helper.
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:APPDATA=Join-Path $Output 'roaming';$env:LOCALAPPDATA=Join-Path $Output 'local'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP
$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)) {
    $null=New-Item -ItemType Directory -Path $directory
}
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'
. (Join-Path $env:BRAIN_SETUP_SESSION 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Kit 'steps.ps1')) -StepsFunctionsOnly
# Only the unavailable package payload is stubbed. All marker reads, ordering,
# path checks, the overlay and numbered-flow decisions are the shipped functions.
$script:PackageChecks=0;$script:PasskeyReads=0;$script:Checks=0
$script:RealPasskeyReader=${function:Get-PasskeyState}
function Test-ClientFiles { param($Folder,[switch]$AllowRunFiles) $script:PackageChecks++ }
function Get-PasskeyState([string]$Folder) { $script:PasskeyReads++; & $script:RealPasskeyReader $Folder }
function Invoke-BrainCommand { throw 'FIXTURE_EXTERNAL_COMMAND_FORBIDDEN' }
function Invoke-InstallerKitOperation { throw 'FIXTURE_EXTERNAL_OPERATION_FORBIDDEN' }
function Open-Claude { throw 'FIXTURE_EXTERNAL_PROCESS_FORBIDDEN' }
$script:Utf8=[Text.UTF8Encoding]::new($false)
$script:Done='This stage returned exit zero; live acceptance is separate.'
$script:Ready='Preparation completed; this is not setup or release acceptance.'
$script:Source=Join-Path $Output 'source'
$null=New-Item -ItemType Directory -Path $script:Source
$script:Sum=('0'*64)+'  fixture.bin'
[IO.File]::WriteAllText((Join-Path $script:Source 'SHA256SUMS'),$script:Sum,$script:Utf8)
function Check([bool]$Condition,[string]$Name) {
    if (-not $Condition) { throw ('RESUME_ASSERT_'+$Name) }
    $script:Checks++;Write-Host ('PASS '+$Name)
}
function Marker([string]$Name,[string]$Text=$script:Done) {
    [IO.File]::WriteAllText((Join-Path $script:Run $Name),$Text,$script:Utf8)
}
function New-Run([string]$Passkey='later',[bool]$Smoke=$false,[bool]$Answer=$true,[bool]$NumberTwo=$true) {
    $script:Run=Join-Path $Output ('run-'+[Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path $script:Run
    [IO.File]::WriteAllText((Join-Path $script:Run 'SHA256SUMS'),$script:Sum,$script:Utf8)
    Marker 'START-READY.txt' $script:Ready
    Marker 'CREATE-DONE.txt'
    if ($NumberTwo) { Marker 'NUMBER-2-DONE.txt' }
    if ($Smoke) { Marker 'SMOKE-DONE.txt' }
    if ($Passkey -cin @('later','both')) { Marker 'PASSKEY-LATER.txt' (Get-PasskeyLaterText) }
    if ($Passkey -cin @('done','both')) { Marker 'PASSKEY-DONE.txt' }
    if ($Answer) { Marker 'ANSWER-CHOICE-DONE.txt' }
}
function Resume-Case([string]$Name,[string]$Expected='OK',[int]$First=3,[bool]$PasskeyReached=$true) {
    $before=$script:ResumeChecks;$packages=$script:PackageChecks;$passkeys=$script:PasskeyReads
    $code='OK';$state=$null
    try { $state=Get-RunResume $script:Run $script:Source } catch { $code=$_.Exception.Message }
    Check ($script:ResumeChecks -eq $before+1 -and $script:PackageChecks -eq $packages+1 -and
        ($script:PasskeyReads -gt $passkeys) -eq $PasskeyReached -and $code -ceq $Expected -and
        ($Expected -cne 'OK' -or ($state.Prepared -and $state.First -eq $First))) $Name
    return $state
}
foreach ($passkey in @('later','done','both')) {
    foreach ($smoke in @($false,$true)) {
        foreach ($answer in @($false,$true)) {
            foreach ($numberTwo in @($false,$true)) {
                New-Run $passkey $smoke $answer $numberTwo
                $null=Resume-Case ('real-order-'+$passkey+'-'+$smoke+'-'+$answer+'-'+$numberTwo) 'OK' $(if ($numberTwo) {3} else {2})
            }
        }
    }
}
foreach ($smoke in @($false,$true)) {
    New-Run 'pending' $smoke $false $false
    $null=Resume-Case ('passkey-still-pending-'+$smoke) 'OK' 2
}
New-Run
Remove-Item -LiteralPath (Join-Path $script:Run 'CREATE-DONE.txt')
$null=Resume-Case 'passkey-without-creation-stops' 'RUN_FOLDER_EXISTS'
New-Run
Remove-Item -LiteralPath (Join-Path $script:Run 'START-READY.txt')
Marker 'SETUP-OWNED.txt' 'Financial Brain Setup 0.4.36'
$null=Resume-Case 'creation-without-preparation-stops' 'RUN_FOLDER_EXISTS' 3 $false
New-Run 'pending' $false $true
$null=Resume-Case 'answer-without-passkey-stops' 'RUN_FOLDER_EXISTS'
New-Run
Marker 'CLAUDE-CONNECTED.txt'
$null=Resume-Case 'visual-google-pending-with-claude-marker-validates' 'OK' 4
foreach ($name in @('CREATE-DONE.txt','SMOKE-DONE.txt','NUMBER-2-DONE.txt','PASSKEY-LATER.txt','PASSKEY-DONE.txt','ANSWER-CHOICE-DONE.txt')) {
    New-Run 'both' $true
    Marker $name 'invalid fixture marker'
    $passkeyReached=$name -cnotin @('CREATE-DONE.txt','SMOKE-DONE.txt','NUMBER-2-DONE.txt')
    $code=if ($name -like 'PASSKEY-*') { 'PASSKEY_STATE_UNRECOGNIZED' } else { 'RUN_FOLDER_EXISTS' }
    $null=Resume-Case ('malformed-'+$name+'-stops') $code 3 $passkeyReached
}
New-Run
Remove-Item -LiteralPath (Join-Path $script:Run 'PASSKEY-LATER.txt')
$null=New-Item -ItemType Directory -Path (Join-Path $script:Run 'PASSKEY-LATER.txt')
$null=Resume-Case 'passkey-directory-is-not-proof' 'PASSKEY_STATE_UNRECOGNIZED'
# Standalone scripts retain their smoke-before-passkey contract.
New-Run
$env:BRAIN_SETUP_SESSION=$null
$null=Resume-Case 'standalone-without-smoke-still-stops' 'RUN_FOLDER_EXISTS'
Marker 'SMOKE-DONE.txt'
$null=Resume-Case 'standalone-with-smoke-green-control'
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'

# Reach the actual continuation loop: creation is reconciled, missing smoke is
# checked, then the pending Google stage is reached. No marker is fabricated.
New-Run
Marker 'CLAUDE-CONNECTED.txt'
$state=Resume-Case 'interrupted-google-state-validates' 'OK' 4
$script:SmokeCalls=0;$script:FinishCalls=0;$script:Stages=@()
$script:SetupSavedState=@{identity=@{};choicesDigest=('a'*64);choices=@{revision=1}}
function Get-SetupScopeDigest { 'b'*64 }
function Get-SetupBinding { 'c'*64 }
function Confirm-SetupAction { $true }
function Get-ReadinessSeconds { 0 }
function Invoke-SmokeCommand { $script:SmokeCalls++;$script:SmokeRecorded=$false }
function Finish-VisualCreation { $script:FinishCalls++ }
$stopped=$false
try {
    Invoke-NumberedFlow $state.First {
        param($Stage)
        $script:Stages+=@($Stage)
        if ($Stage -eq 2) { Finish-Creation }
        else { throw 'FIXTURE_REACHED_PENDING_GOOGLE' }
    } { throw 'FIXTURE_SESSION_MUST_NOT_OPEN' }
} catch { if ($_.Exception.Message -cne 'FIXTURE_REACHED_PENDING_GOOGLE') { throw };$stopped=$true }
Check ($stopped -and ($script:Stages -join ',') -ceq '2,3' -and $script:SmokeCalls -eq 1 -and
    $script:FinishCalls -eq 1 -and -not (Test-Path -LiteralPath (Join-Path $script:Run 'SMOKE-DONE.txt')) -and
    -not (Test-Path -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt'))) 'real-continuation-reaches-pending-google-without-skipping-smoke'

# Compile just the real pure C# marker reader; no WinForms/WebView/browser needed.
$native=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/NativeRecovery.cs'))
$from=$native.IndexOf('internal static class NativeSetupProgress')
$through=$native.IndexOf('// Presentation only:',$from)
if ($from -lt 0 -or $through -le $from) { throw 'RESUME_READER_SOURCE_NOT_FOUND' }
$probe='using System; using System.IO;'+[Environment]::NewLine+$native.Substring($from,$through-$from)+@'
public static class ResumeMarkerProbe {
    public static string[] Read(string local) { return NativeSetupProgress.CompletedSteps(local); }
}
'@
Add-Type -TypeDefinition $probe
$local=Join-Path $Output 'progress'
$script:Run=Join-Path $local 'FinancialBrainClient/0436'
$null=New-Item -ItemType Directory -Path $script:Run -Force
Marker 'START-READY.txt' $script:Ready
Marker 'CREATE-DONE.txt';Marker 'NUMBER-2-DONE.txt'
Marker 'PASSKEY-LATER.txt' (Get-PasskeyLaterText);Marker 'ANSWER-CHOICE-DONE.txt'
Check (([ResumeMarkerProbe]::Read($local) -join ',') -ceq 'tools,kit') 'real-marker-reader-counts-preparation-only-before-smoke-and-google'
Marker 'SMOKE-DONE.txt'
Check (([ResumeMarkerProbe]::Read($local) -join ',') -ceq 'tools,kit,create') 'real-marker-reader-requires-smoke-for-create-check'
Marker 'GOOGLE-CONNECTED.txt'
Check (([ResumeMarkerProbe]::Read($local) -join ',') -ceq 'tools,kit,create,google') 'real-marker-reader-keeps-claude-pending'
Marker 'CLAUDE-CONNECTED.txt'
Check (([ResumeMarkerProbe]::Read($local) -join ',') -ceq 'tools,kit,create,google,claude') 'real-marker-reader-counts-all-checked-connections'
Marker 'SMOKE-DONE.txt' 'invalid fixture marker'
Check ([ResumeMarkerProbe]::Read($local).Length -eq 0) 'malformed-smoke-cannot-count-a-step'
Marker 'SMOKE-DONE.txt'
Remove-Item -LiteralPath (Join-Path $script:Run 'CREATE-DONE.txt')
Check (([ResumeMarkerProbe]::Read($local) -join ',') -ceq 'tools,kit') 'missing-creation-cannot-count-connections'
Check ([ResumeMarkerProbe]::Read((Join-Path $Output 'absent')).Length -eq 0) 'fresh-state-has-no-completed-steps'
if ($script:Checks -ne 48) { throw 'RESUME_CHECK_COUNT' }
Write-Host ('SUMMARY '+$script:Checks+'/'+$script:Checks+' reached offline decisions; no provider, Brain CLI or browser used')
