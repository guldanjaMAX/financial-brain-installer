# Hosted build input. Fetch only the exact kit the visual engine will use.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Destination)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'source/setup-exe/engine/setup.ps1') -FunctionsOnly
Assert-SetupPins
Get-VerifiedDownload $script:BundleUrl $Destination $script:BundleSha256 $script:BundleBytes @('financialbrain.ai')
