# Offline Windows PowerShell 5.1: exact overlaid kit function, real serializer,
# and extracted native lifecycle. All external boundaries are inert adapters.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'OPEN_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:APPDATA=Join-Path $Output 'roaming';$env:LOCALAPPDATA=Join-Path $Output 'local'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)) { $null=New-Item -ItemType Directory -Path $directory }
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'
. (Join-Path $env:BRAIN_SETUP_SESSION 'setup-control.ps1')
. (Join-Path $env:BRAIN_SETUP_SESSION 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/steps.ps1')) -StepsFunctionsOnly
$script:Checks=0;$script:Calls=@();$script:Plans=0
$script:Identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}
$script:Utf8=[Text.UTF8Encoding]::new($false)
$script:Now=1800000000000L;$script:Mode='new'
function Check([bool]$Value,[string]$Name) {
    if (-not $Value) { throw ('OPEN_ASSERT_'+$Name) }
    $script:Checks++;Write-Host ('PASS '+$Name)
}
function Get-SetupClock { return [DateTimeOffset]::FromUnixTimeMilliseconds($script:Now) }
function Get-ProductPlan([string]$Intent) {
    if ($Intent -cne 'existing_this_computer') { throw 'FORBIDDEN_PLAN' }
    $script:Plans++
    return @{manifest=@{final_hostname='brain.example.invalid';final_hostname_invalid=$false;record_state='provisioned'}}
}
function Get-SetupClientOptions { return @{fixture=$true} }
function Get-SetupScopeDigest { return 'f'*64 }
function Invoke-BrainCommand { throw 'FORBIDDEN_BRAIN_CLI' }
function Invoke-SetupCommand { throw 'FORBIDDEN_SETUP_CLI' }
function Invoke-NumberedFlow { throw 'FORBIDDEN_NUMBERED_FLOW' }
function Invoke-VisualConnectionStep { throw 'FORBIDDEN_CONNECTION' }
function Start-RemainingFirstFiles { throw 'FORBIDDEN_INGEST' }
function Start-Process { throw 'FORBIDDEN_PROCESS' }
function Invoke-SetupControlChild($Node,$Arguments) {
    $at=[Array]::IndexOf($Arguments,'--kit-options')
    if ($at -lt 0) { throw 'FIXTURE_OPTIONS_MISSING' }
    $request=ConvertFrom-SetupJson ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Arguments[$at+1])))
    $op=$request.operation;$script:Calls+=@($op)
    Check ($request.input.identity.manifestIdentity -ceq $script:Identity.manifestIdentity -and
        $request.input.identity.accountId -ceq $script:Identity.accountId -and
        $request.input.revision -eq 7 -and $request.input.hostname -ceq 'brain.example.invalid') ('bound-'+$op)
    if ($op -cnotin @('stage-status','passkey-start')) { throw 'FORBIDDEN_PRODUCT_OPERATION' }
    if ($op -ceq 'stage-status') {
        Check ($request.input.stage -ceq 'passkey') 'only-passkey-status'
        if ($script:Mode -ceq 'transport-failed') { throw 'FIXTURE_TRANSPORT_FAILED' }
        if ($script:Mode -cne 'existing') { $script:NativeExit=0;return '{"status":"pending"}' }
    }
    $script:NativeExit=0
    $attempt=@{hostname='brain.example.invalid';accountId=$script:Identity.accountId;attempt=('c'*24)}
    $receipt=@{attempt=('c'*24);rpId='brain.example.invalid';enrollment='verified';testSignIn='verified';expiresAt=($script:Now+900000)}
    switch -CaseSensitive ($script:Mode) {
        'existing' { $receipt.expiresAt=$script:Now-1 }
        'cancelled' { return '{"status":"pending"}' }
        'enrollment-pending' { $receipt.enrollment='pending' }
        'test-pending' { $receipt.testSignIn='pending' }
        'wrong-host' { $receipt.rpId='other.example.invalid' }
        'wrong-account' { $attempt.accountId='d'*32 }
        'wrong-attempt' { $receipt.attempt='e'*24 }
        'expired' { $receipt.expiresAt=$script:Now }
    }
    return ConvertTo-SetupCanonical @{status='verified';attempt=$attempt;receipt=$receipt}
}
function New-Run([string]$Mode) {
    $script:Mode=$Mode;$script:Calls=@();$script:Plans=0
    $script:Run=Join-Path $Output ([Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path $script:Run
    $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
    $script:Brain=Join-Path $script:Run 'never-executed.mjs';$script:Node='never-executed-node'
    [IO.File]::WriteAllText((Join-Path $script:Run 'PASSKEY-LATER.txt'),'deferred fixture',$script:Utf8)
    $null=Save-FinishedSetupContext $script:Identity 'brain.example.invalid' '' 7
    $env:BRAIN_SETUP_RECONNECT='passkey';$env:BRAIN_SETUP_RECONNECT_HOST='brain.example.invalid'
}
foreach ($mode in @('new','existing','cancelled','enrollment-pending','test-pending','wrong-host','wrong-account','wrong-attempt','expired','transport-failed')) {
    New-Run $mode
    $script:Reached.Clear();$code='OK'
    try { Invoke-FinishedSetupFlow -OpenBrain } catch { $code=$_.Exception.Message }
    $success=$mode -cin @('new','existing')
    Check ($script:Plans -eq 1 -and $script:Reached.Contains('finished-passkey') -and $script:Calls.Count -ge 1) ('decision-reached-'+$mode)
    Check (($code -ceq 'OK') -eq $success) ('verified-result-'+$mode)
    Check ((Test-Path -LiteralPath (Join-Path $script:Run 'PASSKEY-DONE.txt')) -eq $success) ('proof-marker-'+$mode)
    $expected=if ($mode -cin @('existing','transport-failed')) { 'stage-status' } else { 'stage-status,passkey-start' }
    Check (($script:Calls -join ',') -ceq $expected) ('exact-operations-'+$mode)
    Check ([IO.File]::ReadAllText((Join-Path $script:Run 'PASSKEY-LATER.txt')) -ceq 'deferred fixture') ('deferred-record-preserved-'+$mode)
}
New-Run 'new';$env:BRAIN_SETUP_RECONNECT_HOST='other.example.invalid';$code='OK'
try { Invoke-FinishedSetupFlow -OpenBrain } catch { $code=$_.Exception.Message }
Check ($script:Plans -eq 1 -and $script:Calls.Count -eq 0 -and $code -ceq 'FINAL_HOST_UNPROVEN') 'wrong-finish-target-reached-before-product-call'

# Compile the actual native StartEngine and Recover methods with an inert browser
# callback. This proves failed/paused helpers never navigate; no browser starts.
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$start=$hostSource.IndexOf('    private async Task StartEngine(')
$end=$hostSource.IndexOf('    private async Task<string> RunEngineAttempt(',$start)
$recover=$hostSource.IndexOf('    private void Recover(')
$recoverEnd=$hostSource.IndexOf('        if (fixtureOnly)',$recover)
$native=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/NativeRecovery.cs'))
$owner=$native.IndexOf('internal sealed class HostOwnership')
$ownerEnd=$native.IndexOf('internal sealed class NativeHelpAction',$owner)
if ($start -lt 0 -or $end -le $start -or $recoverEnd -le $recover -or $ownerEnd -le $owner) { throw 'OPEN_HOST_SOURCE_MISSING' }
$harness=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures/finish-claude-host.cs'))
$harness=$harness.Replace('/* OWNERSHIP */',$native.Substring($owner,$ownerEnd-$owner))
$harness=$harness.Replace('/* START_ENGINE */',$hostSource.Substring($start,$end-$start))
$harness=$harness.Replace('/* OPTIONAL_RECOVER */',$hostSource.Substring($recover,$recoverEnd-$recover)+"        generalRecoveries++;`n    }`n")
Add-Type -TypeDefinition $harness
$hostRoot=Join-Path $Output 'host';$null=New-Item -ItemType Directory -Path (Join-Path $hostRoot 'contracts') -Force
foreach ($name in @('setup.ps1','setup-control.ps1','contracts/setup-control-v2.json','VisualHost.dll','powershell-fixture')) {
    [IO.File]::WriteAllText((Join-Path $hostRoot $name),'offline fixture',$script:Utf8)
}
$engineType=[FinishClaudeHostProbe].Assembly.GetType('EngineSession')
$engineType.GetField('SystemPowerShell',[Reflection.BindingFlags]'Static,Public').SetValue($null,(Join-Path $hostRoot 'powershell-fixture'))
Check ([FinishClaudeHostProbe]::RunPasskey($hostRoot) -eq 24) 'native-passkey-24-decisions-no-browser'
Check ([FinishClaudeHostProbe]::Run($hostRoot) -eq 20) 'existing-claude-20-decisions-preserved'
Write-Host ('SUMMARY '+$script:Checks+'/'+$script:Checks+' offline assertions; Windows PowerShell 5.1; no external process or endpoint')
