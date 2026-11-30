# MAIN Windows host only. Runs the real candidate WebView2 fixture host, never the setup engine.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[Parameter(Mandatory=$true)][string]$Output,[string]$Root='',[switch]$Headless)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:HOME=Join-Path $Root ('home-render-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
. (Join-Path $Root 'ci/child-process.ps1')
$script:Count=0;$script:Launches=0
function Check($value,$name){if(-not $value){throw $name};$script:Count++;Write-Host ('PASS '+$name)}
function Run-Capture([string]$Arguments,[int]$Timeout){
 $script:Launches++
 return (Invoke-CiChild $Exe $Arguments $Timeout)
}
if(Test-Path -LiteralPath $Output){throw 'RENDER_OUTPUT_MUST_BE_FRESH'}
# Nonzero alone is insufficient: require the documented argument-decision code from the candidate.
Check ((Run-Capture '--render-screens' 30000) -eq 2 -and $script:Launches -eq 1) 'missing-output-reaches-argument-decision'
Check ((Run-Capture '--render-screens relative-output' 30000) -eq 2 -and $script:Launches -eq 2 -and -not (Test-Path (Join-Path $PWD 'relative-output'))) 'relative-output-rejected-with-no-write'
if ($Headless) {
 Write-Host 'SKIP actual WebView2 capture and post-capture controls require an interactive desktop'
 Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' headless argument checks passed')
 return
}
$renderOut=Join-Path $env:HOME 'render-child.out.log';$renderErr=Join-Path $env:HOME 'render-child.err.log'
$script:Launches++
$exit=Invoke-CiChild $Exe ('--render-screens "'+[IO.Path]::GetFullPath($Output)+'"') 540000 $renderOut $renderErr
if($exit -ne 0){Write-Host ('RENDER_CHILD_EXIT '+$exit);Write-Host (Get-Content -LiteralPath $renderErr -Raw);Write-Host (Get-Content -LiteralPath $renderOut -Raw)}
Check ($exit -eq 0 -and $script:Launches -eq 3) 'real-webview-green-control'
$receipt=Get-Content (Join-Path $Output 'render-receipt.json') -Raw | ConvertFrom-Json
$flow=Get-Content (Join-Path $Root 'ui\flow.json') -Raw | ConvertFrom-Json
$expected=@($flow.screens.PSObject.Properties).Count*4
Check ($receipt.mode -ceq 'webview2-capture-preview' -and $receipt.version -ceq $flow.version -and $receipt.count -eq $expected -and @($receipt.screens).Count -eq $expected -and $receipt.engineStartAttempts -eq 0 -and $receipt.textFallbackAttempts -eq 0) 'complete-receipt-and-zero-engine-attempts'
$seen=New-Object 'System.Collections.Generic.HashSet[string]'
foreach($screen in $receipt.screens){
 Check ($seen.Add($screen.filename) -and $screen.filename -ceq ($screen.step+'-'+$screen.width+'x'+$screen.height+'.png') -and $null -ne $flow.screens.PSObject.Properties[$screen.step]) ('catalogue-'+$screen.filename)
 Check ($screen.metrics.primaryInViewport -and $screen.metrics.headlineInViewport) ('above-fold-'+$screen.filename)
 $bytes=[IO.File]::ReadAllBytes((Join-Path $Output $screen.filename))
 $signature=[BitConverter]::ToString($bytes,0,8)
 # PNG dimensions are big-endian IHDR bytes. Validate actual CapturePreview output, not names.
 $width=([int]$bytes[16]*16777216)+([int]$bytes[17]*65536)+([int]$bytes[18]*256)+[int]$bytes[19]
 $height=([int]$bytes[20]*16777216)+([int]$bytes[21]*65536)+([int]$bytes[22]*256)+[int]$bytes[23]
 Check ($signature -ceq '89-50-4E-47-0D-0A-1A-0A' -and $width -eq $screen.width -and $height -eq $screen.height) ('png-'+$screen.filename)
}
Check (@(Get-ChildItem -LiteralPath $Output -Filter '*.png').Count -eq $expected) 'exact-png-count'
foreach($width in @(1280,1366,1920,390)){
 $hashes=@(Get-ChildItem -LiteralPath $Output -Filter ('*-'+$width+'x*.png') | ForEach-Object {(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash} | Select-Object -Unique)
 Check ($hashes.Count -gt 10) ('nonuniform-captures-'+$width)
}
Check ((Run-Capture ('--render-screens "'+[IO.Path]::GetFullPath($Output)+'"') 30000) -eq 2 -and $script:Launches -eq 4) 'existing-output-rejected-after-green-capture'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
