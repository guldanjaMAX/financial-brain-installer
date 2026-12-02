# Compiled owner boundary. Unknown switches return before any engine/WebView starts.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$OwnerExe,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'OWNER_TEST_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
& (Join-Path $Root 'source/setup-exe/verify-test-separation.ps1') -Exe $OwnerExe
if (-not $?) { throw 'OWNER_TEST_SEPARATION_FAILED' }
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$probe=Join-Path $Output 'testmode-owner.exe'
& $csc /nologo /platform:x64 ('/out:'+$probe) /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll (Join-Path $Root 'tests/fixtures/testmode-owner.cs')
if ($LASTEXITCODE -ne 0) { throw 'OWNER_TEST_COMPILE' }
& $probe $OwnerExe $Output
if ($LASTEXITCODE -ne 0) { throw 'OWNER_TEST_FAILED' }
