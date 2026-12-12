# Assemble an unsigned visual candidate using the signing runner's build gates.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[string]$Output,[switch]$Preview,[switch]$Plan,[string]$OwnerKitZip,[string]$ReviewedWebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$flow=Get-Content (Join-Path $Root 'ui/flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$policy=Join-Path $Root 'ci/candidate-pins.cjs'
if($Plan){
    $gateArgs=@('--plan');if($OwnerKitZip){$gateArgs+=@('--kit-zip',$OwnerKitZip)}
    & node $policy @gateArgs
    if($LASTEXITCODE -ne 0){throw 'SIGN_CANDIDATE_PINS_INVALID'}
    return
}
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'POWERSHELL_51_REQUIRED'}
if(-not $Output){throw 'SIGN_OUTPUT_REQUIRED'}
if(Test-Path -LiteralPath $Output){throw 'SIGN_OUTPUT_MUST_BE_FRESH'}
# Require a byte-verified local OWNER kit before any SDK or compiler operation.
$gateArgs=@('--check-engine');if($OwnerKitZip){$gateArgs+=@('--kit-zip',$OwnerKitZip)}
& node $policy @gateArgs
if($LASTEXITCODE -ne 0){throw 'SIGN_CANDIDATE_PINS_INVALID'}
$null=New-Item -ItemType Directory -Path $Output
$pins=Join-Path $Root 'webview2-sdk.lock.example.json'
$sdk=$ReviewedWebViewSdk
if($sdk){
    . (Join-Path $Root 'ci/webview-package-policy.ps1')
    Assert-WebViewPackageLock (Get-Content -LiteralPath $pins -Raw -Encoding UTF8 | ConvertFrom-Json)
    # build.ps1 verifies all three DLL hashes and Microsoft signatures on either path.
}else{
    $sdk=Join-Path $Output 'sdk'
    & (Join-Path $Root 'source/setup-exe/prepare-webview-sdk.ps1') -LockFile $pins -Destination $sdk
    if(-not $?){throw 'SIGN_SDK_PREPARE_FAILED'}
}
$build=Join-Path $Output 'visual-build'
& (Join-Path $Root 'source/setup-exe/build.ps1') -Destination $build -WebViewSdk $sdk -DependencyPins $pins -Preview:$Preview -OwnerKitZip $OwnerKitZip
if(-not $?){throw 'SIGN_VISUAL_BUILD_FAILED'}
$compiled=Join-Path $build ('FinancialBrainSetup-'+$flow.version+'.exe')
& (Join-Path $Root 'source/setup-exe/verify-ui-bundle.ps1') -Exe $compiled -SourceRoot $Root
if(-not $?){throw 'SIGN_READBACK_FAILED'}
& (Join-Path $Root 'source/setup-exe/verify-test-separation.ps1') -Exe $compiled
if(-not $?){throw 'SIGN_OWNER_SEPARATION_FAILED'}
if([Diagnostics.FileVersionInfo]::GetVersionInfo($compiled).FileVersion -cne $flow.version){throw 'SIGN_CANDIDATE_FILE_VERSION'}
$expected=(Get-FileHash -LiteralPath $compiled -Algorithm SHA256).Hash
$candidate=Join-Path $Output 'FinancialBrainSetup-Visual-0.4.48.12.exe'
Copy-Item -LiteralPath $compiled -Destination $candidate
if((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -cne $expected){throw 'SIGN_RENAME_HASH'}
Write-Host ('PASS reviewed SDK, visual build, independent readback and byte-equal rename; assembly='+$flow.version)
