# Windows PowerShell 5.1. Real engine orchestration, all external stages mocked.
[CmdletBinding()]param([string]$Root='', [string]$RuntimeRoot='', [switch]$ContinueOnFailure)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$gateFailures=New-Object 'System.Collections.Generic.List[string]'
function Assert-GateResult([bool]$Passed,[string]$Failure) {
    if ($Passed) { return }
    if (-not $ContinueOnFailure) { throw $Failure }
    $gateFailures.Add($Failure)
    Write-Host ('FAIL '+$Failure)
}
# Keep the existing offline fixture independent of this PC's proxy/PAC settings.
$env:BRAIN_SETUP_PROXY='direct'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
if(-not $RuntimeRoot){$RuntimeRoot=Join-Path $Root '../../..'}
$RuntimeRoot=[IO.Path]::GetFullPath($RuntimeRoot)
# Establish the private environment before any companion starts a synthetic CLI.
$env:HOME=Join-Path $Root ('home-engine-gate-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
$env:USERPROFILE=$env:HOME; $env:LOCALAPPDATA=$env:HOME; $env:APPDATA=$env:HOME
$env:TEMP=$env:HOME; $env:TMP=$env:HOME; $env:BRAIN_NO_WRANGLER_LOGIN='1'
& node --test (Join-Path $Root 'tests/acctswitch1204-self-test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'ACCTSWITCH_NODE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/acctswitch1204-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-acctswitch-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ACCTSWITCH_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/setupstart1204-self-test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'SETUPSTART_NODE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/setupstart1204-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-setupstart-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'SETUPSTART_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/kitpath1204-self-test.cjs') (Join-Path $Root 'tests/kitpath2-1204-self-test.cjs') (Join-Path $Root 'tests/native-extraction-self-test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'KITPATH1204_NODE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/kitpath1204-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-kitpath1204-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'KITPATH1204_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/engine-stop-1203.test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_STOP_NODE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/engine-stop-1203-native.ps1') -Root $Root -Output (Join-Path $Root ('home-engine-stop-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_STOP_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/finishkey1204-self-test.cjs') (Join-Path $Root 'tests/browseropen2-self-test.cjs') (Join-Path $Root 'tests/finishui1203-self-test.cjs') (Join-Path $Root 'tests/wave2-integration-self-test.cjs') (Join-Path $Root 'tests/bank-keys-self-test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'WAVE2_UI_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/browseropen2-copy-native-self-test.ps1') -Root $Root
Assert-GateResult ($LASTEXITCODE -eq 0) 'BROWSEROPEN2_COPY_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/dailyfolder2-self-test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'DAILYFOLDER_NODE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/dailyfolder2-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-dailyfolder2-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'DAILYFOLDER_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/speedf3-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-speedf3-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'SPEEDF3_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/speedf4-native-self-test.ps1') -Root $Root -Kit (Join-Path $Root 'tests/fixtures/engine') -Output (Join-Path $Root ('home-speedf4-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'SPEEDF4_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/onewin18u-git-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-onewin18u-git-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ONEWIN18U_GIT_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/finishcrash1202-native-self-test.ps1') -Source (Split-Path $Root -Parent) -Output (Join-Path $Root ('home-finishcrash1202-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'FINISHCRASH1202_SUITE_FAILED'
# Finished-page regressions use isolated HOME and an inert native browser adapter.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/finishpolish1202-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-finishpolish1202-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'FINISHPOLISH_SUITE_FAILED'
# Exercise the production passkey return page in a separate private process.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/passkey-back-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-passkey-back-'+[Guid]::NewGuid().ToString('N')))
if ($LASTEXITCODE -ne 0) { throw 'PASSKEY_BACK_SUITE_FAILED' }
# Finished Google/Claude paths use inert product/browser adapters and scratch HOME.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/finish-claude-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-later-connect-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'LATER_CONNECT_NATIVE_SUITE_FAILED'
$source=if(Test-Path (Join-Path $Root 'source\setup-exe')){Join-Path $Root 'source\setup-exe'}else{Join-Path $Root 'machine-prep\setup-exe'}
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/open-brain-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-open-brain-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'OPEN_BRAIN_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/consolehelp-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-consolehelp-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'CONSOLEHELP_NATIVE_SUITE_FAILED'
# Run proxy selection and fake transport in a fresh process; no host proxy settings are read.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/proxy-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-proxy-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'PROXY_NATIVE_SUITE_FAILED'
# Isolate the exit regression's environment and compiled harness from this suite.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/orphan-npx-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-orphan-npx-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ORPHAN_NPX_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/engine-exit-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-engine-exit-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_EXIT_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/engine-resume-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-engine-resume-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_RESUME_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/stop-causes-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-stop-causes-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'STOP_CAUSES_NATIVE_SUITE_FAILED'
# Isolate the blocked-tool fixture and its local Node version probe from the other tests.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/blocked-tool-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-blocked-tool-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'BLOCKED_TOOL_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/storage-stops-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-storage-stops-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'STORAGE_STOPS_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/finish-refresh-self-test.ps1') -Root $Root -Kit (Join-Path $Root 'tests/fixtures/engine') -Output (Join-Path $Root ('home-finish-refresh-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'FINISH_REFRESH_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/relaunch-choices-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-relaunch-choices-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'RELAUNCH_CHOICES_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/bank-keys-native-self-test.ps1') -Root $Root -RuntimeRoot $RuntimeRoot -Output (Join-Path $Root ('home-bank-keys-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'BANK_KEYS_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/masked-key-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-masked-key-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'MASKED_KEY_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/creation-timing-native-self-test.ps1') -Root $Root
Assert-GateResult ($LASTEXITCODE -eq 0) 'CREATION_TIMING_SUITE_FAILED'
# Compile exact production DPI arithmetic without a window or WebView.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/visualfit-native-self-test.ps1') -Root $Root
Assert-GateResult ($LASTEXITCODE -eq 0) 'VISUALFIT_NATIVE_SUITE_FAILED'
# Native accessibility is checked through real MSAA/UIA controls without WebView or network.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/uxpolish1201-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-uxpolish1201-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'UXPOLISH1201_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/engine-source-self-test.ps1') -Root $Root
Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_SOURCE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/runtime-pin-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-runtime-pin-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'RUNTIME_PIN_NATIVE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/createdone-self-test.ps1') -Root $Root -Kit (Join-Path $Root 'tests/fixtures/engine') -Output (Join-Path $Root ('home-createdone-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'CREATEDONE_SUITE_FAILED'
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/resume-sources-self-test.ps1') -Root $Root -Kit (Join-Path $Root 'tests/fixtures/engine') -Output (Join-Path $Root ('home-resume-sources-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'RESUME_SOURCES_SUITE_FAILED'
try {
$env:HOME=Join-Path $Root ('home-engine-'+[Guid]::NewGuid().ToString('N'))
$env:BRAIN_NO_WRANGLER_LOGIN='1';$env:BRAIN_SETUP_SESSION=$env:HOME;$env:BRAIN_SETUP_PARENT_PID=[string]$PID
$null=New-Item -ItemType Directory -Path (Join-Path $env:HOME 'ui')
Copy-Item -LiteralPath (Join-Path $Root 'ui\flow.json') -Destination (Join-Path $env:HOME 'ui\flow.json')
Copy-Item -LiteralPath (Join-Path $source 'visual-bridge.ps1') -Destination (Join-Path $env:HOME 'visual-bridge.ps1')
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $env:HOME 'engine-hooks.json')
. (Join-Path $source 'visual-bridge.ps1')
. (Join-Path $source 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $source 'engine\setup.ps1')) -FunctionsOnly
$script:Calls=New-Object 'System.Collections.Generic.List[string]'
$script:Reply='continue';$script:Replies=0;$script:Count=0
function Check($v,$name){if(-not $v){throw $name};$script:Count++;Write-Host ('PASS '+$name)}
function Assert-Platform {$script:Calls.Add('platform')}
function Assert-SetupPins {$script:Calls.Add('pins')}
function Refresh-Path {$script:Calls.Add('path')}
function Get-NodeState {$script:Calls.Add('node');return @{Present=$true;Ready=$true;Major=24;Arch='x64'}}
function Test-Git {$script:Calls.Add('git');return $true}
function Find-Claude {$script:Calls.Add('claude');return 'fixture-claude.exe'}
function Ensure-ClaudeSignedIn([string]$Claude){$script:Calls.Add('auth-check')}
function Get-ClientBundle {$script:Calls.Add('bundle');return 'fixture-kit'}
$script:ActualNumberOne=(Get-Command Open-NumberOne).ScriptBlock
$script:CompleteNumberedStages=$true
function Open-NumberOne([string]$Kit){
 $script:Calls.Add('number-one')
 if($script:CompleteNumberedStages){
  $null=Write-VisualEvent 'check' 'create'
  $null=Write-VisualEvent 'google' 'google'
  $null=Write-VisualEvent 'connect-claude' 'claude'
 }
}
function Reset-FixtureEvents {
 $path=Join-Path $env:HOME 'events.jsonl'
 if(Test-Path -LiteralPath $path){Move-Item -LiteralPath $path -Destination ($path+'.previous-'+[Guid]::NewGuid().ToString('N'))}
}
function Show-YesNo([string]$Text){$script:Calls.Add('native-confirm');return $true}
$env:BRAIN_SETUP_SCOPE_DIGESTS='{"welcome":"' + ('a'*64) + '"}'
function Test-SetupPublisher { return $true }
function Confirm-SetupAction($Key,$Context,$Revision,$Binding) {
 $script:Replies++
 if ($Key -cnotin @('setup.welcome','windows.ready') -or $Revision -ne 1 -or -not (Test-SetupDigest $Binding)) { throw 'FIXTURE_TYPED_PROMPT' }
 return $script:Reply -ceq 'continue'
}
Invoke-Setup
Check ($script:Calls.Contains('number-one') -and $script:Calls.Contains('bundle') -and $script:Replies -eq 1 -and -not $script:Calls.Contains('native-confirm')) 'one-typed-welcome-and-green-handoff'
$lines=@(Get-Content -LiteralPath (Join-Path $env:HOME 'events.jsonl'))
Check (($lines[0] | ConvertFrom-Json).step -ceq 'node' -and ($lines[-1] | ConvertFrom-Json).step -ceq 'launcher-done') 'real-engine-emitted-progress-and-conservative-completion'
$events=@($lines | ForEach-Object {$_ | ConvertFrom-Json})
$kit=@($events | Where-Object {$_.step -ceq 'kit'})
Check ($kit.Count -eq 2 -and @($kit[0].completed).Count -eq 1 -and @($kit[1].completed).Count -eq 2 -and $kit[0].minutes -gt $kit[1].minutes) 'real-engine-tools-and-kit-progress-with-event-estimates'
Check (@($events[-1].completed).Count -eq 5 -and $null -eq $events[-1].minutes) 'all-five-stages-complete-before-launcher-done'
Reset-FixtureEvents
$script:Calls.Clear();$script:Replies=0;$script:CompleteNumberedStages=$false;$caught=$false
try{Invoke-Setup}catch{$caught=$_.Exception.Message -ceq 'VISUAL_DONE_INCOMPLETE'}
Check ($caught -and $script:Calls.Contains('number-one') -and $script:Replies -eq 1) 'successful-child-exit-alone-cannot-claim-complete-at-reached-handoff'
$script:CompleteNumberedStages=$true
Reset-FixtureEvents
$script:Calls.Clear();$script:Replies=0;$script:Reply='cancel';$caught=$false
try{Invoke-Setup}catch{$caught=$_.Exception.Message -ceq 'PREPARATION_NOT_APPROVED'}
Check ($caught -and $script:Calls.Contains('platform') -and $script:Replies -eq 1 -and -not $script:Calls.Contains('node') -and -not $script:Calls.Contains('bundle')) 'cancel-reached-real-consent-and-stopped-before-tools'
Reset-FixtureEvents
$script:Calls.Clear();$script:Replies=0;$caught=$false
try{Confirm-WindowsReady 'node' 'fixture.msi'}catch{$caught=$_.Exception.Message -ceq 'WINDOWS_NOT_READY'}
Check ($caught -and $script:Replies -eq 1 -and -not $script:Calls.Contains('native-confirm')) 'ready-cancel-reached-real-bridge-before-native-confirm'
$script:Reply='continue';$script:Calls.Clear();$script:Replies=0
Confirm-WindowsReady 'node' 'fixture.msi'
Check ($script:Replies -eq 1 -and -not $script:Calls.Contains('native-confirm')) 'ready-green-uses-one-typed-approval'
# A visual handoff enters the verified in-memory script in the same PowerShell process.
$script:ForwardCalls=0;$script:ForwardExit=0
function Get-VisualEngineScript([string]$Path) {
 if ($Path -cne 'fixture-kit\start.ps1') { throw 'FIXTURE_FORWARD_PATH' }
 return {
  param([switch]$SetupConsent)
  if (-not $SetupConsent) { throw 'FIXTURE_FORWARD_CONSENT' }
  $script:ForwardCalls++
  $global:LASTEXITCODE=$script:ForwardExit
 }
}
function Start-Process { throw 'FIXTURE_PROCESS_FORBIDDEN' }
& $script:ActualNumberOne 'fixture-kit'
Check ($script:ForwardCalls -eq 1) 'visual-number-one-forwards-checked-source-and-consent-in-process'
$script:ForwardExit=29;$caught=$false
try { & $script:ActualNumberOne 'fixture-kit' } catch { $caught=$_.Exception.Message -ceq 'NUMBER_ONE_STOPPED' }
Check ($caught -and $script:ForwardCalls -eq 2 -and $global:LASTEXITCODE -eq 29) 'forwarded-native-error-is-never-treated-as-success'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
} catch {
    if (-not $ContinueOnFailure) { throw }
    Write-Host $_.Exception.Message
    Assert-GateResult $false 'ENGINE_ORCHESTRATION_FAILED'
}

& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/real-engine-self-test.ps1') -Root $Root
Assert-GateResult ($LASTEXITCODE -eq 0) 'REAL_ENGINE_SUITE_FAILED'

# Keep the speculative helper and real cross-process join in the existing engine gate.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/early-claude-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-early-claude-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'EARLY_CLAUDE_SUITE_FAILED'

# SETUP_TEST-only file/ACL/result and automation regressions; no browser or service.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/testmode-native-self-test.ps1') -Root $Root -Output (Join-Path $Root ('home-testmode-'+[Guid]::NewGuid().ToString('N')))
Assert-GateResult ($LASTEXITCODE -eq 0) 'TESTMODE_NATIVE_SUITE_FAILED'
& node --test (Join-Path $Root 'tests/testmode-build-self-test.cjs') (Join-Path $Root 'tests/testmode-autopilot.test.cjs') (Join-Path $Root 'tests/robot-channel.test.cjs')
Assert-GateResult ($LASTEXITCODE -eq 0) 'TESTMODE_NODE_SUITE_FAILED'

if ($gateFailures.Count) { throw ('ENGINE_VISUAL_FAILED: ' + ($gateFailures -join ', ')) }
