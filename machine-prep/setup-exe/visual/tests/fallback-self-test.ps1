# Candidate-only missing-runtime simulation. Never starts the real setup script.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[Parameter(Mandatory=$true)][string]$Output,[string]$RenderOutput,[switch]$Headless)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$env:BRAIN_NO_WRANGLER_LOGIN='1'
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'ci/child-process.ps1')
$script:Launches=0;$script:Count=0
function Check($Value,$Name){if(-not $Value){throw $Name};$script:Count++;Write-Host ('PASS '+$Name)}
function Run-Probe([string]$Arguments){
 $script:Launches++
 return (Invoke-CiChild $Exe $Arguments 30000)
}
# Green real-runtime control must already have used this same compiled candidate.
if (-not $Headless) {
 $flow=Get-Content (Join-Path (Split-Path $PSScriptRoot -Parent) 'ui\flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json
 $expected=@($flow.screens.PSObject.Properties).Count*4
 $render=Get-Content (Join-Path $RenderOutput 'render-receipt.json') -Raw | ConvertFrom-Json
 Check ($render.mode -ceq 'webview2-capture-preview' -and $render.count -eq $expected -and $render.engineStartAttempts -eq 0 -and $render.textFallbackAttempts -eq 0) 'real-runtime-green-control'
} else { Write-Host 'SKIP real-runtime-green-control requires desktop capture' }
Check ((Run-Probe '--test-native-recovery') -eq 2 -and $script:Launches -eq 1) 'invalid-probe-reaches-argument-gate'
if(Test-Path $Output){throw 'FALLBACK_OUTPUT_MUST_BE_FRESH'}
Check ((Run-Probe ('--test-native-recovery "'+[IO.Path]::GetFullPath($Output)+'"')) -eq 0 -and $script:Launches -eq 2) 'missing-runtime-reaches-native-recovery'
$r=Get-Content (Join-Path $Output 'fallback-receipt.json') -Raw | ConvertFrom-Json
Check ($r.schema -eq 2 -and $r.mode -ceq 'runtime-missing-native-recovery' -and $r.panelConstructed -and $r.runtimeProbeAttempts -eq 0 -and $r.textFallbackAttempts -eq 0 -and $r.engineStartAttempts -eq 0) 'native-recovery-owns-no-engine-or-text-fallback'
Check ((Run-Probe ('--test-native-recovery "'+[IO.Path]::GetFullPath($Output)+'"')) -eq 2 -and $script:Launches -eq 3) 'existing-output-rejected-after-green'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
