# Windows signing runner only. Reuse the reviewed SDK and visual build gates.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output,[switch]$Preview,[switch]$PrepareBundle,[switch]$CompleteBundle)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'POWERSHELL_51_REQUIRED'}
if($PrepareBundle -eq $CompleteBundle){throw 'SIGN_BUNDLE_PHASE_REQUIRED'}
if(-not $CompleteBundle -and (Test-Path -LiteralPath $Output)){throw 'SIGN_OUTPUT_MUST_BE_FRESH'}
$flow=Get-Content (Join-Path $Root 'ui/flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if($flow.packageVersion -cne '0.4.36' -or $flow.version -cnotmatch '^0\.4\.36\.[0-9]+$'){throw 'SIGN_VERSION_INVALID'}
if(-not $CompleteBundle){$null=New-Item -ItemType Directory -Path $Output}
$sdk=Join-Path $Output 'sdk'
$pins=Join-Path $Root 'webview2-sdk.lock.example.json'
if (-not $CompleteBundle) {
    & (Join-Path $Root 'source/setup-exe/prepare-webview-sdk.ps1') -LockFile $pins -Destination $sdk
    if(-not $?){throw 'SIGN_SDK_PREPARE_FAILED'}
}
$build=Join-Path $Output 'visual-build'
& (Join-Path $Root 'source/setup-exe/build.ps1') -Destination $build -WebViewSdk $sdk -DependencyPins $pins -Preview:$Preview -PrepareBundle:$PrepareBundle -CompleteBundle:$CompleteBundle
if(-not $?){throw 'SIGN_VISUAL_BUILD_FAILED'}
if($PrepareBundle){return}
$compiled=Join-Path $build ('FinancialBrainSetup-'+$flow.version+'.exe')
& (Join-Path $Root 'source/setup-exe/verify-ui-bundle.ps1') -Exe $compiled -SourceRoot $Root
if(-not $?){throw 'SIGN_READBACK_FAILED'}
$expected=(Get-FileHash -LiteralPath $compiled -Algorithm SHA256).Hash
$candidate=Join-Path $Output 'FinancialBrainSetup-Visual-0.4.36.exe'
Copy-Item -LiteralPath $compiled -Destination $candidate
if((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -cne $expected){throw 'SIGN_RENAME_HASH'}
Write-Host ('PASS reviewed SDK, visual build, independent readback and byte-equal rename; assembly='+$flow.version)
