# Offline synthetic probe. Compiles the real TEST receipt/diagnostic source; no WebView or child CLI.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(Test-Path -LiteralPath $Output){throw 'FRESH_OUTPUT_REQUIRED'}
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_SETUP_TEST_AUTH=$null
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$exe=Join-Path $Output 'engine-stop-native.exe'
$source=Join-Path $Root 'source/setup-exe'
$files=@('SetupTest.cs','ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupClaudeProcess.cs','SetupHelp.cs','NativeRecovery.cs') |
    ForEach-Object { Join-Path $source $_ }
& $compiler /nologo /warn:4 /platform:x64 /define:SETUP_TEST ('/out:'+$exe) /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
    @files (Join-Path $PSScriptRoot 'fixtures/engine-stop-1203-native.cs')
if($LASTEXITCODE -ne 0){throw 'ENGINE_STOP_COMPILE'}
& $exe $Output
if($LASTEXITCODE -ne 0){throw 'ENGINE_STOP_NATIVE_FAILED'}
