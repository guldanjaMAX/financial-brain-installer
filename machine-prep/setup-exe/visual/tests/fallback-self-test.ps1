# Candidate-only missing-runtime simulation. Never starts the real setup script.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[Parameter(Mandatory=$true)][string]$Output,[Parameter(Mandatory=$true)][string]$RenderOutput)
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
$flow=Get-Content (Join-Path (Split-Path $PSScriptRoot -Parent) 'ui\flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$expected=@($flow.screens.PSObject.Properties).Count*4
$render=Get-Content (Join-Path $RenderOutput 'render-receipt.json') -Raw | ConvertFrom-Json
Check ($render.mode -ceq 'webview2-capture-preview' -and $render.count -eq $expected -and $render.engineStartAttempts -eq 0 -and $render.textFallbackAttempts -eq 0) 'real-runtime-green-control'
Check ((Run-Probe '--test-text-fallback') -eq 2 -and $script:Launches -eq 1) 'invalid-probe-reaches-argument-gate'
if(Test-Path $Output){throw 'FALLBACK_OUTPUT_MUST_BE_FRESH'}
Check ((Run-Probe ('--test-text-fallback "'+[IO.Path]::GetFullPath($Output)+'"')) -eq 0 -and $script:Launches -eq 2) 'missing-runtime-reaches-shared-fallback'
$r=Get-Content (Join-Path $Output 'fallback-receipt.json') -Raw | ConvertFrom-Json
Check ($r.mode -ceq 'runtime-missing-text-fallback' -and $r.runtimeProbeAttempts -eq 1 -and $r.textFallbackAttempts -eq 1 -and $r.engineStartAttempts -eq 0 -and $r.childExit -eq 37 -and $r.fixtureCalls -eq 1) 'real-powershell-fixture-once-no-engine'
Check ((Run-Probe ('--test-text-fallback "'+[IO.Path]::GetFullPath($Output)+'"')) -eq 2 -and $script:Launches -eq 3) 'existing-output-rejected-after-green'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
