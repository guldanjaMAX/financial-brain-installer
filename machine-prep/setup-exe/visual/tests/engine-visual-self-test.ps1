# Windows PowerShell 5.1. Real engine orchestration, all external stages mocked.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
$source=if(Test-Path (Join-Path $Root 'source\setup-exe')){Join-Path $Root 'source\setup-exe'}else{Join-Path $Root 'machine-prep\setup-exe'}
& (Join-Path $Root 'tests/engine-source-self-test.ps1') -Root $Root
if (-not $?) { throw 'ENGINE_SOURCE_SUITE_FAILED' }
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
function Read-VisualReply($Event){$script:Replies++;return @{protocol=1;id=$Event.id;seq=$Event.seq;action=$script:Reply}}
Invoke-Setup
Check ($script:Calls.Contains('number-one') -and $script:Calls.Contains('bundle') -and $script:Replies -eq 1 -and $script:Calls.Contains('native-confirm')) 'real-visual-engine-consent-retains-native-green-handoff'
$lines=@(Get-Content -LiteralPath (Join-Path $env:HOME 'events.jsonl'))
Check (($lines[0] | ConvertFrom-Json).step -ceq 'welcome' -and ($lines[-1] | ConvertFrom-Json).step -ceq 'launcher-done') 'real-engine-emitted-welcome-and-conservative-completion'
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
try{Confirm-WindowsReady}catch{$caught=$_.Exception.Message -ceq 'WINDOWS_NOT_READY'}
Check ($caught -and $script:Replies -eq 1 -and -not $script:Calls.Contains('native-confirm')) 'ready-cancel-reached-real-bridge-before-native-confirm'
$script:Reply='continue';$script:Calls.Clear();$script:Replies=0
Confirm-WindowsReady
Check ($script:Replies -eq 1 -and $script:Calls.Contains('native-confirm')) 'ready-green-keeps-original-native-confirm'
# The real parent handoff keeps every native flag while forwarding only the script entrypoint.
$script:ProcessCalls=0;$script:ProcessExit=0;$script:ProcessRecord=$null
function Start-Process {
 param($FilePath,$ArgumentList,$WorkingDirectory,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
 $script:ProcessCalls++
 $script:ProcessRecord=@{args=$ArgumentList;work=$WorkingDirectory;sameWindow=[bool]$NoNewWindow;wait=[bool]$Wait;pass=[bool]$PassThru}
 return [pscustomobject]@{ExitCode=$script:ProcessExit}
}
& $script:ActualNumberOne 'fixture-kit'
Check ($script:ProcessCalls -eq 1 -and $script:ProcessRecord.args.Contains('visual-numbered.ps1') -and $script:ProcessRecord.args.Contains('-Engine "fixture-kit\start.ps1" -SetupConsent') -and $script:ProcessRecord.work -ceq 'fixture-kit' -and $script:ProcessRecord.sameWindow -and $script:ProcessRecord.wait -and $script:ProcessRecord.pass) 'real-number-one-forwards-original-console-flags-and-engine-path'
$script:ProcessExit=29;$caught=$false
try { & $script:ActualNumberOne 'fixture-kit' } catch { $caught=$_.Exception.Message -ceq 'NUMBER_ONE_STOPPED' }
Check ($caught -and $script:ProcessCalls -eq 2 -and $script:NativeExit -eq 29) 'forwarded-child-failure-reaches-real-exit-decision'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')

& (Join-Path $Root 'tests\real-engine-self-test.ps1') -Root $Root
if (-not $?) { throw 'REAL_ENGINE_SUITE_FAILED' }
