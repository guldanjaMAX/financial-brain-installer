# Windows PowerShell 5.1. Downloads pinned build inputs only when a local copy
# is absent. This build has no signing or publishing steps.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,[string]$ReferenceKit,[string]$WebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Output=[IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output))
if (Test-Path -LiteralPath $Output) { throw 'OWNER_BUILD_OUTPUT_MUST_BE_FRESH' }
$visual=Split-Path $PSScriptRoot -Parent
$root=(Resolve-Path -LiteralPath (Join-Path $visual '../../..')).Path
$native=Join-Path $visual 'source/setup-exe'
$reviewed=Join-Path $visual 'embedded-owner'
$pins=Get-Content -LiteralPath (Join-Path $reviewed 'candidate-pins.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$sdkPins=Join-Path $visual 'webview2-sdk.lock.example.json'
$null=New-Item -ItemType Directory -Path $Output
if (-not $ReferenceKit) {
    # Recover the original generic wrappers from a historical, byte-pinned
    # source artifact. This URL is used only during the hosted build.
    $ReferenceKit=Join-Path $Output 'reference-kit.zip'
    . (Join-Path $native 'engine/setup.ps1') -FunctionsOnly
    Get-VerifiedDownload 'https://financialbrain.ai/download/financial-brain-0.4.36-e2596377645ff17d.zip' $ReferenceKit 'e2596377645ff17d14d7159b2954371ea1a297f93396504c2b306131fb86a2a5' 8641295 @('financialbrain.ai')
}
Push-Location $root
try {
    & npm.cmd pack --ignore-scripts --offline --json --pack-destination $Output | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'OWNER_NPM_PACK_FAILED' }
} finally { Pop-Location }
$kit=Join-Path $Output 'owner-client.zip'
& node (Join-Path $PSScriptRoot 'prepare-embedded-owner.mjs') $ReferenceKit (Join-Path $Output $pins.package_filename) $kit
if ($LASTEXITCODE -ne 0) { throw 'OWNER_CLIENT_BUILD_FAILED' }
$sources=Join-Path $Output 'sources'
$engine=Join-Path $sources 'engine/setup.ps1'
$null=New-Item -ItemType Directory -Path (Split-Path $engine -Parent)
Copy-Item -LiteralPath (Join-Path $native 'engine/setup.ps1') -Destination $engine
Push-Location $sources
try {
    & git -c core.autocrlf=false apply --include=engine/setup.ps1 (Join-Path $reviewed 'engine.patch')
    if ($LASTEXITCODE -ne 0) { throw 'OWNER_ENGINE_PATCH_FAILED' }
} finally { Pop-Location }
& node (Join-Path $PSScriptRoot 'candidate-pins.cjs') --check-engine --embedded-owner --engine $engine --kit-zip $kit
if ($LASTEXITCODE -ne 0) { throw 'OWNER_KIT_VALIDATION_FAILED' }
if (-not $WebViewSdk) {
    $WebViewSdk=Join-Path $Output 'sdk'
    & (Join-Path $native 'prepare-webview-sdk.ps1') -LockFile $sdkPins -Destination $WebViewSdk
}
# The legacy visual compiler, host and launcher remain the original release
# inputs. Compile this owner's reviewed patch in a separate source directory.
$stagedSetup=Join-Path $sources 'setup-exe'
$stagedVisual=Join-Path $stagedSetup 'visual'
$stagedSource=Join-Path $stagedVisual 'source'
$null=New-Item -ItemType Directory -Path $stagedSource -Force
Copy-Item -LiteralPath (Join-Path $visual '../setup.ps1') -Destination $stagedSetup
foreach ($name in 'ui','contracts','embedded-owner','owner-kit-pins.json') {
    Copy-Item -LiteralPath (Join-Path $visual $name) -Destination $stagedVisual -Recurse
}
Copy-Item -LiteralPath $native -Destination $stagedSource -Recurse
$stagedNative=Join-Path $stagedSource 'setup-exe'
Push-Location $stagedNative
try {
    & git -c core.autocrlf=false apply --include=VisualHost.cs --include=VisualLauncher.cs --include=build.ps1 (Join-Path $reviewed 'native.patch')
    if ($LASTEXITCODE -ne 0) { throw 'OWNER_NATIVE_PATCH_FAILED' }
} finally { Pop-Location }
& (Join-Path $stagedNative 'build.ps1') -Destination (Join-Path $Output 'visual-build') -WebViewSdk $WebViewSdk -DependencyPins $sdkPins -OwnerKitZip $kit -PreparedClientLayout -EmbedOwnerKit -EmbeddedEngine $engine -EmbeddedCandidatePolicy (Join-Path $PSScriptRoot 'candidate-pins.cjs')
