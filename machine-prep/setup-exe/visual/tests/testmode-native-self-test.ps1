# Offline Windows-only compiler + local synthetic ACL/file probes. No browser or endpoint.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'TESTMODE_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$exe=Join-Path $Output 'testmode-native.exe'
& $csc /nologo /warn:4 /define:SETUP_TEST /platform:x64 ('/out:'+$exe) /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
    (Join-Path $source 'SetupTest.cs') (Join-Path $source 'SetupHelp.cs') (Join-Path $source 'NativeRecovery.cs') `
    (Join-Path $Root 'tests/fixtures/testmode-native.cs')
if ($LASTEXITCODE -ne 0) { throw 'TESTMODE_NATIVE_COMPILE' }
& $exe $Output production-pin
if ($LASTEXITCODE -ne 0) { throw 'TESTMODE_PIN_FAILED' }
. (Join-Path $PSScriptRoot 'fixtures/synthetic-account.ps1')
$fixture=New-SyntheticTestSource $source $Output
& $csc /nologo /warn:4 /define:SETUP_TEST /platform:x64 ('/out:'+$exe) /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll $fixture (Join-Path $source 'SetupHelp.cs') (Join-Path $source 'NativeRecovery.cs') (Join-Path $Root 'tests/fixtures/testmode-native.cs')
if ($LASTEXITCODE -ne 0) { throw 'TESTMODE_FIXTURE_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'TESTMODE_NATIVE_FAILED' }
