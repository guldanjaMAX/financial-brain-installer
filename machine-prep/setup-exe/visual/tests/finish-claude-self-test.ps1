# Offline Windows PowerShell 5.1. Runs the actual pinned overlay and kit functions.
# The product child boundary is replaced before any operation can start.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root); $Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FINISH_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:APPDATA=Join-Path $Output 'roaming';$env:LOCALAPPDATA=Join-Path $Output 'local'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP
$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)) { $null=New-Item -ItemType Directory -Path $directory }
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'
. (Join-Path $env:BRAIN_SETUP_SESSION 'setup-control.ps1')
. (Join-Path $env:BRAIN_SETUP_SESSION 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/steps.ps1')) -StepsFunctionsOnly
$script:Checks=0;$script:Calls=@();$script:Plans=0;$script:Readiness=0;$script:SerializerInputs=0
$script:Identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}
$script:Utf8=[Text.UTF8Encoding]::new($false)
$script:Mode='success';$script:Connection='verified';$script:Journey='pending'
function Check([bool]$Value,[string]$Name) {
    if (-not $Value) { throw ('FINISH_ASSERT_'+$Name) }
    $script:Checks++;Write-Host ('PASS '+$Name)
}
# A test reaching any old lifecycle or process boundary fails immediately.
function Get-RunResume { throw 'FORBIDDEN_SAVED_CHECKPOINT_REVALIDATION' }
function Resume-Preparation { throw 'FORBIDDEN_PREPARATION' }
function Read-SetupSavedState { throw 'FORBIDDEN_CREATION_CHECKPOINT_VALIDATION' }
$script:LegacyReconnect=${function:Restore-VisualReconnectCreation}
function Restore-VisualReconnectCreation { throw 'FORBIDDEN_CREATION_STATUS' }
function Invoke-NumberedStage { throw 'FORBIDDEN_NUMBERED_STAGE' }
function Invoke-NumberedFlow { throw 'FORBIDDEN_NUMBERED_FLOW' }
function Invoke-BrainCommand { throw 'FORBIDDEN_BRAIN_CLI' }
function Invoke-SetupCommand { throw 'FORBIDDEN_SETUP_CLI' }
function Start-RemainingFirstFiles { throw 'FORBIDDEN_BACKGROUND_INGEST' }
function Start-Process { throw 'FORBIDDEN_PROCESS' }
function Get-VisualGoogleClient($Folder) { $script:GoogleClientChecks++;return (Join-Path $Folder 'fixture-client.json') }
function Find-Claude { return 'fixture-claude-never-executed' }
function Write-VisualEvent([string]$Id) { $script:Calls+=@('event:'+ $Id) }
function Get-SetupScopeDigest { return 'c'*64 }
function Get-SetupClientOptions { $script:SerializerInputs++;return @{fixture=$true} }
function Get-ProductPlan([string]$Intent) {
    if ($Intent -cne 'existing_this_computer') { throw 'FORBIDDEN_PREPARATION_PLAN' }
    $script:Plans++
    return @{manifest=@{final_hostname='brain.example.invalid';final_hostname_invalid=$false;record_state='provisioned'}}
}
function Invoke-VisualClaudeReadiness($Claude) {
    $script:Readiness++
    if ($script:Mode -ceq 'readiness-failed') { throw 'FIXTURE_READINESS_FAILED' }
    if ($script:Mode -ceq 'cancelled') { $env:BRAIN_SETUP_CLAUDE_DEFERRED='1' }
}
# Keep the real Invoke-InstallerKitOperation serializer/revision binding. Only its
# child is stubbed, so all inputs and operation selections below are production.
function Invoke-SetupControlChild($Node,$Arguments) {
    $at=[Array]::IndexOf($Arguments,'--kit-options')
    if ($at -lt 0) { throw 'FIXTURE_OPTIONS_MISSING' }
    $request=ConvertFrom-SetupJson ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Arguments[$at+1])))
    $op=$request.operation;$script:Calls+=@($op)
    Check ($request.input.identity.manifestIdentity -ceq $script:Identity.manifestIdentity -and
        $request.input.revision -eq 7) ('bound-'+$op)
    $script:NativeExit=0
    switch -CaseSensitive ($op) {
        'connection' {
            if ($script:Mode -ceq 'connection-failed') { throw 'FIXTURE_CONNECTION_FAILED' }
            return ConvertTo-SetupCanonical @{status=$script:Connection;reason='claude-connection-pending';manifestIdentity=$script:Identity.manifestIdentity}
        }
        'google' {
            Check ($request.input.scopes -ceq 'drive,gmail,calendar' -and
                $request.input.clientPath -ceq (Join-Path $script:Run 'fixture-client.json') -and
                $request.input.clientDigest -ceq $script:Pins['google-desktop-client.json']) 'google-client-and-scope-binding'
            if ($script:Mode -ceq 'google-failed') { throw 'FIXTURE_GOOGLE_FAILED' }
            $digest=if ($script:Mode -ceq 'google-wrong-receipt') { 'd'*64 } else { $script:Identity.manifestIdentity }
            $scopes=if ($script:Mode -ceq 'google-wrong-scopes') { 'drive' } else { 'drive,gmail,calendar' }
            $status=if ($script:Mode -cin @('google-later','google-wrong-receipt')) { 'pending' } else { 'verified' }
            if ($status -ceq 'verified') { return ConvertTo-SetupCanonical @{status=$status;scopes=$scopes} }
            return ConvertTo-SetupCanonical @{status=$status;reason='google-connection-pending';scopes=$scopes;manifestIdentity=$digest}
        }
        'stage-status' {
            Check ($request.input.stage -ceq 'journey') 'only-journey-status'
            return ConvertTo-SetupCanonical @{status=$script:Journey}
        }
        { $_ -cin @('journey','reopen') } {
            if ($script:Mode -ceq 'answer-failed') { throw 'FIXTURE_ANSWER_FAILED' }
            $digest=if ($script:Mode -ceq 'wrong-receipt') { 'd'*64 } else { $script:Identity.manifestIdentity }
            return ConvertTo-SetupCanonical @{status='pending';finishAllowed=$true;pendingItems=@('first-answer');manifestIdentity=$digest}
        }
        default { throw 'FORBIDDEN_PRODUCT_OPERATION' }
    }
}
function New-FinishedRun([switch]$WithoutContext) {
    $script:Run=Join-Path $Output ([Guid]::NewGuid().ToString('N'))
    $null=New-Item -ItemType Directory -Path $script:Run
    $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
    $script:Brain=Join-Path $script:Run 'never-executed.mjs';$script:Node='never-executed-node'
    foreach ($name in @('START-READY.txt','NUMBER-2-DONE.txt','CREATE-DONE.txt','SMOKE-DONE.txt','PASSKEY-LATER.txt','ANSWER-CHOICE-DONE.txt','GOOGLE-CONNECTED.txt')) {
        # Deliberately stale, unrelated marker contents must not be revalidated.
        [IO.File]::WriteAllText((Join-Path $script:Run $name),'preserved finished fixture',$script:Utf8)
    }
    if (-not $WithoutContext) { $null=Save-FinishedSetupContext $script:Identity 'brain.example.invalid' '' 7 }
    $script:Calls=@();$script:Plans=0;$script:Readiness=0
    $env:BRAIN_SETUP_CLAUDE_DEFERRED=$null
    $env:BRAIN_SETUP_RECONNECT='claude';$env:BRAIN_SETUP_RECONNECT_HOST='brain.example.invalid'
}
function Snapshot {
    return (@(Get-ChildItem -LiteralPath $script:Run -File | Where-Object Name -ne 'CLAUDE-CONNECTED.txt' |
        Sort-Object Name | ForEach-Object { $_.Name+':'+(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }) -join '|')
}
# Reproduce the old prepare/check-unavailable cause through the real observer and
# serializer. Only the old saved-state read is doubled; the null revision access
# happens before a product child can run. Do not print the raw exception text.
New-FinishedRun
Save-Stage 'NUMBER-2-DONE.txt'
$savedReader=${function:Read-SetupSavedState}
function Read-SetupSavedState { return @{identity=$script:Identity;choices=@{revision=7};choicesDigest=('c'*64)} }
$script:SetupSavedChoices=$null;$script:SerializerInputs=0;$legacyFailure=$null
try { & $script:LegacyReconnect } catch { $legacyFailure=$_ }
Check ($script:Plans -eq 1 -and $script:SerializerInputs -eq 1 -and $script:Calls.Count -eq 0 -and
    $null -ne $legacyFailure -and $legacyFailure.FullyQualifiedErrorId -match 'PropertyNotFoundStrict') 'legacy-reconnect-reaches-real-null-revision-before-product-child'
${function:Read-SetupSavedState}=$savedReader
foreach ($mode in @('success','cancelled','readiness-failed','connection-failed','answer-failed','wrong-receipt')) {
    New-FinishedRun;$script:Mode=$mode;$before=Snapshot;$code='OK'
    try { Invoke-FinishedSetupFlow -ConnectClaude } catch { $code=$_.Exception.Message }
    $expected=switch ($mode) {
        'readiness-failed' { 'FIXTURE_READINESS_FAILED' }
        'connection-failed' { 'FIXTURE_CONNECTION_FAILED' }
        'answer-failed' { 'FIXTURE_ANSWER_FAILED' }
        'wrong-receipt' { 'SETUP_JOURNEY_PENDING' }
        default { 'OK' }
    }
    Check ($script:Plans -eq 1 -and $script:Readiness -eq 1 -and $code -ceq $expected) ('reached-'+$mode)
    Check ((Snapshot) -ceq $before) ('preserves-finished-files-'+$mode)
    Check (($script:Calls -join ',') -notmatch 'create|resume|prepare|smoke|google|model|passkey') ('only-connection-and-answer-'+$mode)
    if ($mode -ceq 'cancelled') { Check ($script:Calls -cnotcontains 'connection') 'cancel-does-not-connect' }
    # A new invocation still takes the finished route after any optional failure.
    $script:Mode='success';$script:Calls=@();$script:Plans=0;$script:Readiness=0
    $env:BRAIN_SETUP_RECONNECT=$null;$env:BRAIN_SETUP_RECONNECT_HOST=$null
    Invoke-FinishedSetupFlow
    Check ($script:Plans -eq 1 -and $script:Readiness -eq 0 -and
        ($script:Calls -join ',') -ceq 'stage-status,journey') ('cold-resume-remains-finished-'+$mode)
}
New-FinishedRun;$before=Snapshot;$env:BRAIN_SETUP_RECONNECT_HOST='other.example.invalid'
$code='OK';try { Invoke-FinishedSetupFlow -ConnectClaude } catch { $code=$_.Exception.Message }
Check ($script:Plans -eq 1 -and $script:Readiness -eq 0 -and $code -ceq 'FINAL_HOST_UNPROVEN' -and
    (Snapshot) -ceq $before) 'wrong-target-reached-without-connection-or-writes'
New-FinishedRun;$script:Connection='pending';Invoke-FinishedSetupFlow -ConnectClaude
Check (-not (Test-Path -LiteralPath (Join-Path $script:Run 'CLAUDE-CONNECTED.txt')) -and
    $script:Calls -ccontains 'connection' -and $script:Calls -ccontains 'journey') 'pending-connection-cannot-fabricate-success'
$script:Connection='verified';$script:Journey='verified';$script:Calls=@();Invoke-FinishedSetupFlow
Check (($script:Calls -join ',') -ceq 'stage-status,reopen') 'checked-journey-uses-reopen'
New-FinishedRun -WithoutContext;$script:Journey='pending'
$saved=@{identity=$script:Identity;choices=@{revision=7};arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create')}
[IO.File]::WriteAllText((Join-Path $script:Run 'CREATE-STARTED.json'),(ConvertTo-SetupCanonical $saved),$script:Utf8)
Invoke-FinishedSetupFlow -ConnectClaude
Check ($script:Plans -eq 1 -and $script:Calls -ccontains 'connection' -and
    (Read-FinishedSetupContext (Join-Path $script:Run 'SETUP-FINISHED.json')).revision -eq 7) 'old-finish-upgrades-without-checkpoint-revalidation'

# Google must reach only its actual connection helper and the finish projection.
# The real serializer is retained; the product child (browser/token boundary) is inert.
foreach ($mode in @('success','google-later','google-failed','google-wrong-receipt','google-wrong-scopes')) {
    New-FinishedRun;$script:Mode=$mode;$script:GoogleClientChecks=0
    $env:BRAIN_SETUP_RECONNECT='google'
    Remove-Item -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')
    $before=Snapshot;$code='OK'
    try { Invoke-FinishedSetupFlow -ConnectGoogle } catch { $code=$_.Exception.Message }
    $expected=switch ($mode) {
        'google-failed' { 'FIXTURE_GOOGLE_FAILED' }
        { $_ -cin @('google-wrong-receipt','google-wrong-scopes') } { 'GOOGLE_CONNECT_FAILED' }
        default { 'OK' }
    }
    Check ($script:Plans -eq 1 -and $script:GoogleClientChecks -eq 1 -and $code -ceq $expected -and
        $script:Calls -ccontains 'google' -and $script:Readiness -eq 0) ('google-real-helper-reached-'+$mode)
    $after=Snapshot
    if ($mode -ceq 'success') {
        Check (Test-Path -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')) 'google-success-marker-only-after-bound-receipt'
        Remove-Item -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt')
    } else {
        Check (-not (Test-Path -LiteralPath (Join-Path $script:Run 'GOOGLE-CONNECTED.txt'))) ('google-no-false-success-'+$mode)
    }
    Check ((Snapshot) -ceq $before -and ($script:Calls -join ',') -notmatch 'create|prepare|smoke|connection|model|passkey') ('google-preserves-finished-state-'+$mode)
}
New-FinishedRun;$script:Mode='success';$env:BRAIN_SETUP_RECONNECT='google';$env:BRAIN_SETUP_RECONNECT_HOST='other.example.invalid'
$script:GoogleClientChecks=0;$before=Snapshot;$code='OK'
try { Invoke-FinishedSetupFlow -ConnectGoogle } catch { $code=$_.Exception.Message }
Check ($script:Plans -eq 1 -and $script:GoogleClientChecks -eq 0 -and $script:Calls.Count -eq 0 -and
    $code -ceq 'FINAL_HOST_UNPROVEN' -and (Snapshot) -ceq $before) 'google-wrong-target-reached-before-connection'
New-FinishedRun -WithoutContext;$script:Mode='success';$env:BRAIN_SETUP_RECONNECT='google'
$saved=@{identity=$script:Identity;choices=@{revision=7};arguments=@('setup',$script:Manifest,'--cloudflare-callback','--cloudflare-account','create')}
[IO.File]::WriteAllText((Join-Path $script:Run 'CREATE-STARTED.json'),(ConvertTo-SetupCanonical $saved),$script:Utf8)
Invoke-FinishedSetupFlow -ConnectGoogle
Check ($script:Plans -eq 1 -and $script:Calls -ccontains 'google' -and $script:Readiness -eq 0 -and
    (Read-FinishedSetupContext (Join-Path $script:Run 'SETUP-FINISHED.json')).revision -eq 7) 'google-old-finish-upgrades-without-revalidation'

# Compile the real native optional-action methods against inert adapters. This
# reaches lifecycle ownership, failure isolation, capability retention and retry.
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$start=$hostSource.IndexOf('    private async Task StartEngine(')
$end=$hostSource.IndexOf('    private async Task<string> RunEngineAttempt(',$start)
$recover=$hostSource.IndexOf('    private void Recover(')
$recoverEnd=$hostSource.IndexOf('        if (fixtureOnly)',$recover)
$native=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/NativeRecovery.cs'))
$owner=$native.IndexOf('internal sealed class HostOwnership')
$ownerEnd=$native.IndexOf('internal sealed class NativeHelpAction',$owner)
if ($start -lt 0 -or $end -le $start -or $recoverEnd -le $recover -or $ownerEnd -le $owner) { throw 'FINISH_HOST_SOURCE_MISSING' }
$harness=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures/finish-claude-host.cs'))
$harness=$harness.Replace('/* OWNERSHIP */',$native.Substring($owner,$ownerEnd-$owner))
$harness=$harness.Replace('/* START_ENGINE */',$hostSource.Substring($start,$end-$start))
$harness=$harness.Replace('/* OPTIONAL_RECOVER */',$hostSource.Substring($recover,$recoverEnd-$recover)+"        generalRecoveries++;`n    }`n")
Add-Type -TypeDefinition $harness
$hostRoot=Join-Path $Output 'host';$null=New-Item -ItemType Directory -Path (Join-Path $hostRoot 'contracts') -Force
foreach ($name in @('setup.ps1','setup-control.ps1','contracts/setup-control-v2.json','VisualHost.dll','powershell-fixture')) {
    [IO.File]::WriteAllText((Join-Path $hostRoot $name),'offline fixture',$script:Utf8)
}
# Set the inert stand-in's executable path without starting it.
$engineType=[FinishClaudeHostProbe].Assembly.GetType('EngineSession')
$engineType.GetField('SystemPowerShell',[Reflection.BindingFlags]'Static,Public').SetValue($null,(Join-Path $hostRoot 'powershell-fixture'))
$hostChecks=[FinishClaudeHostProbe]::Run($hostRoot)
Check ($hostChecks -eq 20) 'real-native-start-recover-and-ownership-20-decisions'
$googleHostChecks=[FinishClaudeHostProbe]::RunGoogle($hostRoot)
Check ($googleHostChecks -eq 20) 'real-native-google-start-recover-and-ownership-20-decisions'
Write-Host ('SUMMARY '+$script:Checks+'/'+$script:Checks+' offline assertions; real context, serializer and finished-flow functions; no external process')
