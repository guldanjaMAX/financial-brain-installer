# Windows PowerShell 5.1 entry point for setup-exe-sign-commit.yml.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,[string]$ReferenceKit,[string]$WebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Output=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'OWNER_BUILD_OUTPUT_MUST_BE_FRESH' }
$visual=Split-Path $PSScriptRoot -Parent
$native=Join-Path $visual 'source/setup-exe'
$null=New-Item -ItemType Directory -Path $Output
if (!$ReferenceKit) {
    $ReferenceKit=Join-Path $Output 'reference-kit.zip'
    . (Join-Path $native 'engine/setup.ps1') -FunctionsOnly
    Get-VerifiedDownload 'https://financialbrain.ai/download/financial-brain-0.4.48-71ebcf249e4ff205.zip' $ReferenceKit '71ebcf249e4ff205940760bedf1747fc8b180169146a3be762fbd1f6d6a2d86f' 10221138 @('financialbrain.ai')
}
& node (Join-Path $PSScriptRoot 'prepare-embedded-owner.mjs') $ReferenceKit $Output
if ($LASTEXITCODE -ne 0) { throw 'OWNER_CLIENT_BUILD_FAILED' }
$lock=Join-Path $visual 'webview2-sdk.lock.example.json'
if (!$WebViewSdk) {
    $WebViewSdk=Join-Path $Output 'sdk'
    & (Join-Path $native 'prepare-webview-sdk.ps1') -LockFile $lock -Destination $WebViewSdk
} else {
    . (Join-Path $PSScriptRoot 'webview-package-policy.ps1')
    Assert-WebViewPackageLock (Get-Content -LiteralPath $lock -Raw -Encoding UTF8 | ConvertFrom-Json)
}
$destination=Join-Path $Output 'visual-build'
& (Join-Path $native 'build.ps1') -Destination $destination -WebViewSdk $WebViewSdk -DependencyPins $lock -EmbeddedOwner $Output
$exe=Join-Path $destination 'FinancialBrainSetup-0.4.48.12.exe'
if ([Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileVersion -cne '0.4.48.12') { throw 'OWNER_SETUP_VERSION' }
# Only verified unsigned bytes may enter the workflow's fixed transport path.
$expected=(Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'unsigned-owner.sha256')).Trim()
if ($expected -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
    throw 'OWNER_UNSIGNED_EXE_HASH'
}
$transport=Join-Path $destination 'FinancialBrainSetup-0.4.46.1.exe'
[IO.File]::Copy($exe,$transport,$false)
if ((Get-FileHash -LiteralPath $transport -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) { throw 'OWNER_SIGNING_COPY_HASH' }
