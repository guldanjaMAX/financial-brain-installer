# MAIN Windows offline probe. Parses the real pinned overlay; never executes the engine.
[CmdletBinding()]param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$scratch=Join-Path $Root ('home-work-progress-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $scratch
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_SETUP_SESSION=$scratch
$source=Join-Path $Root 'source/setup-exe'
$script:Checks=0;$script:EventCalls=0;$script:WorkCalls=0;$script:FailEvent=$false;$script:LastEvent=$null
function Check($Value,[string]$Name) {
    if (-not $Value) { throw $Name }
    $script:Checks++;Write-Host ('PASS '+$Name)
}
try {
    Copy-Item -LiteralPath (Join-Path $source 'engine-hooks.json') -Destination (Join-Path $scratch 'engine-hooks.json')
    . (Join-Path $source 'visual-bridge.ps1')
    . (Join-Path $source 'engine-observer.ps1')
    $paths=@{
        'setup.ps1'=(Join-Path $source 'engine/setup.ps1')
        'start.ps1'=(Join-Path $Root 'tests/fixtures/engine/start.ps1')
        'steps.ps1'=(Join-Path $Root 'tests/fixtures/engine/steps.ps1')
    }
    foreach ($name in @('setup.ps1','start.ps1','steps.ps1')) {
        $block=Get-VisualEngineScript $paths[$name]
        Check ($null -ne $block -and $block.ToString().Length -gt 1000) ('real-overlay-parses-'+$name)
    }
    # Fault injection reaches the actual optional display emitter with a counted throw.
    function Write-VisualEvent([string]$Id) {
        $script:EventCalls++;$script:LastEvent=$Id
        if ($script:FailEvent) { throw 'SYNTHETIC_DISPLAY_WRITE_FAILED' }
    }
    $realWork=(Get-Command Write-VisualWorkEvent).ScriptBlock
    function Write-VisualWorkEvent([string]$Id) {
        $script:WorkCalls++
        & $realWork $Id
    }
    foreach ($id in @('preflight','creation-plan','warm-runtime','doctor','create','sources')) {
        $before=$script:EventCalls
        Write-VisualWorkEvent $id
        Check ($script:EventCalls -eq $before+1 -and $script:LastEvent -ceq $id) ('green-display-'+$id)
        $script:FailEvent=$true
        Write-VisualWorkEvent $id
        Check ($script:EventCalls -eq $before+2) ('display-failure-cannot-stop-engine-'+$id)
        $script:FailEvent=$false
    }
    $before=$script:EventCalls
    Write-VisualWorkEvent 'preflight'
    Check ($script:EventCalls -eq $before+1 -and $script:LastEvent -ceq 'preflight') 'preflight-mapped-at-real-helper'
    $entered=$script:WorkCalls
    Write-VisualWorkEvent 'files'
    Check ($script:EventCalls -eq $before+1 -and $script:WorkCalls -eq $entered+1) 'unknown-work-id-emits-no-invented-step'
    $before=$script:EventCalls
    $entered=$script:WorkCalls
    Write-VisualWorkEvent 'unknown'
    Check ($script:EventCalls -eq $before -and $script:WorkCalls -eq $entered+1) 'unknown-work-id-stays-out-of-progress-wire'
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
if ($script:Checks -ne 18) { throw 'WORK_PROGRESS_NATIVE_CHECK_COUNT' }
Write-Host ('SUMMARY '+$script:Checks+'/'+$script:Checks+' native offline checks passed')
