# Windows PowerShell 5.1. Exercise the actual archive guard with inert local bytes.
[CmdletBinding()]param([string]$Root='', [string]$Output='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
if (-not $Output) { throw 'RUNTIME_PIN_OUTPUT_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'RUNTIME_PIN_OUTPUT_EXISTS' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
. (Join-Path $Root 'source/setup-exe/engine/setup.ps1') -FunctionsOnly
$script:RuntimePackageFilename='brain-installer-0.4.46.tgz'
$file=Join-Path $Output $script:RuntimePackageFilename
[IO.File]::WriteAllBytes($file,[byte[]](1,2,3,4))
$script:RuntimePackageBytes=4
$script:RuntimePackageSha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
$script:HashReads=0
function Get-FileHash([string]$LiteralPath,[string]$Algorithm) {
    $script:HashReads++
    Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}
Assert-SetupRuntimeArchive $Output
if ($script:HashReads -ne 1) { throw 'RUNTIME_PIN_DECISION_NOT_REACHED' }
Write-Host 'PASS exact local archive reaches hash verification'
[IO.File]::WriteAllBytes($file,[byte[]](4,3,2,1))
$reason=''
try { Assert-SetupRuntimeArchive $Output } catch { $reason=$_.Exception.Message }
if ($reason -cne 'RUNTIME_PACKAGE_HASH' -or $script:HashReads -ne 2) { throw 'RUNTIME_PIN_WRONG_BYTES_ACCEPTED' }
Write-Host 'PASS same-size wrong archive reaches hash decision and stops'
$script:RuntimePackageBytes=5
$reason=''
try { Assert-SetupRuntimeArchive $Output } catch { $reason=$_.Exception.Message }
if ($reason -cne 'RUNTIME_PACKAGE_SIZE' -or $script:HashReads -ne 2) { throw 'RUNTIME_PIN_WRONG_SIZE_ACCEPTED' }
Write-Host 'PASS wrong-size archive stops before hashing'
$script:RuntimePackageFilename='missing-fixture.tgz'
$reason=''
try { Assert-SetupRuntimeArchive $Output } catch { $reason=$_.Exception.Message }
if ($reason -cne 'RUNTIME_PACKAGE_MISSING' -or $script:HashReads -ne 2) { throw 'RUNTIME_PIN_MISSING_ACCEPTED' }
Write-Host 'PASS missing archive stops at the path decision'
Write-Host 'SUMMARY 4/4 runtime archive pin checks passed'
