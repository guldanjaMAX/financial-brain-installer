# Offline Windows PowerShell 5.1. Compile real process/job code with a synthetic
# npx.cmd and three synthetic generations. No SDK, browser, CLI or endpoint.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FRESH_SCRATCH_REQUIRED' }
$null=New-Item -ItemType Directory -Path $Output
$scratch=Join-Path $Output 'home';$null=New-Item -ItemType Directory -Path $scratch
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch;$env:APPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path $Root 'source/setup-exe'
$files=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupClaudeProcess.cs','SetupHelp.cs','NativeRecovery.cs') |
    ForEach-Object { Join-Path $source $_ }
$exe=Join-Path $Output 'orphan-npx.exe'
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /warn:4 /platform:x64 /main:OrphanNpxTest ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll @files (Join-Path $PSScriptRoot 'fixtures/orphan-npx-host.cs')
if ($LASTEXITCODE -ne 0) { throw 'ORPHAN_NATIVE_COMPILE' }
& $exe $Output $source
if ($LASTEXITCODE -ne 0) { throw 'ORPHAN_NATIVE_FAILED' }
