# Native PowerShell 5.1, offline mocks only. Run before any real setup.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$env:BRAIN_NO_WRANGLER_LOGIN='1'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
$setupSource=if(Test-Path -LiteralPath (Join-Path $Root 'source\setup-exe')){Join-Path $Root 'source\setup-exe'}else{Join-Path $Root 'machine-prep\setup-exe'}
$tokens=$null;$parseErrors=$null
foreach($file in @(Get-ChildItem -LiteralPath $setupSource -Filter '*.ps1')) {
    $null=[Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$tokens,[ref]$parseErrors)
    if($parseErrors.Count -ne 0){throw 'NATIVE_PARSE_RED'}
}
$env:HOME=Join-Path $root ('home-protocol-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
$env:BRAIN_SETUP_SESSION=$env:HOME
$env:BRAIN_SETUP_PARENT_PID=[string]$PID
$null=New-Item -ItemType Directory -Path (Join-Path $env:HOME 'ui')
Copy-Item -LiteralPath (Join-Path $root 'ui\flow.json') -Destination (Join-Path $env:HOME 'ui\flow.json')
. (Join-Path $setupSource 'visual-bridge.ps1')
$script:Count=0
function Check($v,$name) { if (-not $v) { throw $name }; $script:Count++; Write-Host ('PASS '+$name) }
$flow=Get-VisualFlow
foreach ($id in $flow.engineEmits) {
 # Independent real emitter probe, seeded with this fixture's reached completion snapshot.
 $prior=New-VisualEvent 'stop' 1 @($flow.screens.$id.previewCompleted)
 $prior | ConvertTo-Json -Depth 5 -Compress | Set-Content -LiteralPath (Join-Path $env:HOME 'events.jsonl') -Encoding UTF8
 $e=Write-VisualEvent $id
 $actual=(Get-Content -LiteralPath (Join-Path $env:HOME 'events.jsonl') | Select-Object -Last 1) | ConvertFrom-Json
 Check ($actual.step -ceq $id -and $actual.protocol -eq 1 -and $actual.seq -eq $e.seq -and $actual.message -ceq $flow.screens.$id.message) ('real-event-'+$id)
}
# Every storyboard fixture goes through the real event builder; pending hooks cannot be emitted live.
foreach ($id in $flow.storyboard) {
 $e=New-VisualEvent $id 1 @($flow.screens.$id.previewCompleted)
 Check ($e.step -ceq $id -and $e.state -ceq $flow.screens.$id.state) ('storyboard-fixture-'+$id)
}
$script:DecisionCount=0
$real=(Get-Command Assert-VisualEmittable).ScriptBlock
function Assert-VisualEmittable([string]$Id) { $script:DecisionCount++; & $real $Id }
$before=(Get-Item -LiteralPath (Join-Path $env:HOME 'events.jsonl')).Length
$caught=$false; try { $null=Write-VisualEvent 'done' } catch { $caught=$_.Exception.Message -ceq 'VISUAL_UNSUPPORTED_EVENT' }
Check ($caught -and $script:DecisionCount -eq 1 -and (Get-Item -LiteralPath (Join-Path $env:HOME 'events.jsonl')).Length -eq $before) 'unproved-completion-blocked-at-decision'
$null=Write-VisualEvent 'create'
Check ($script:DecisionCount -eq 2) 'emission-green-control-after-rejection'
# Wait logic uses only fixture replies, with real correlation validation.
$script:ReplyCalls=0
function Read-VisualReply($Event) { $script:ReplyCalls++; return @{protocol=1;id=$Event.id;seq=$Event.seq;action='continue'} }
Check (Wait-VisualAction (New-VisualEvent 'welcome' 7 @())) 'continue-green-control'
function Read-VisualReply($Event) { $script:ReplyCalls++; return @{protocol=1;id=$Event.id;seq=$Event.seq;action='cancel'} }
Check (-not (Wait-VisualAction (New-VisualEvent 'welcome' 8 @()))) 'cancel-decision-reached'
function Read-VisualReply($Event) { $script:ReplyCalls++; return @{protocol=1;id='stale-event';seq=$Event.seq;action='continue'} }
$caught=$false;try { $null=Wait-VisualAction (New-VisualEvent 'welcome' 9 @()) } catch { $caught=$_.Exception.Message -ceq 'VISUAL_REPLY_INVALID' }
Check ($caught -and $script:ReplyCalls -eq 3) 'stale-approval-blocked-at-reply-decision'
Check ((@(Get-Content -LiteralPath (Join-Path $env:HOME 'events.jsonl')) | Measure-Object).Count -gt 0) 'nonempty-jsonl-plan'
# Real event construction must reject premature completion with green controls.
$readyStages=@($flow.steps)+@($flow.recordSteps)
$good=New-VisualEvent 'done' 1 @($readyStages | ForEach-Object {$_.id})
Check (@($good.completed).Count -eq 8 -and $null -eq $good.minutes) 'all-complete-fixture-green-control'
foreach($stage in $readyStages){
 $partial=@($readyStages | Where-Object {$_.id -cne $stage.id} | ForEach-Object {$_.id})
 $caught=$false;try{$null=New-VisualEvent 'done' 1 $partial}catch{$caught=$_.Exception.Message -ceq 'VISUAL_DONE_INCOMPLETE'}
 Check ($caught -and $partial.Count -eq 7) ('incomplete-ready-rejected-'+$stage.id)
}
$caught=$false;try{$null=New-VisualEvent 'node' 1 @('tools')}catch{$caught=$_.Exception.Message -ceq 'VISUAL_COMPLETED_INVALID'}
Check $caught 'early-stage-cannot-claim-tools-complete'
$green=New-VisualEvent 'node' 1 @()
Check ($green.minutes -eq 105) 'early-stage-green-estimate-after-rejection'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
