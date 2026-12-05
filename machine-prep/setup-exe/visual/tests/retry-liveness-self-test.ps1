# Offline Windows PowerShell 5.1. Loads reviewed SDK DLLs for compilation only.
# The retry reaches Opening with a scratch bundle, before WebView creation.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true)][string]$Bundle,
    [Parameter(Mandatory=$true)][string]$Output,
    [ValidateSet('all','prepare','tools')][string]$Focus='all')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root)
$Bundle=[IO.Path]::GetFullPath($Bundle)
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'RETRY_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$scratch=Join-Path $Output 'home'
$null=New-Item -ItemType Directory -Path $scratch
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch;$env:APPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path $Root 'source/setup-exe'
$files=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs',
    'SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs','SetupBankKeys.cs','VisualLauncher.cs','FinancialBrainSetup.cs') |
    ForEach-Object { Join-Path $source $_ }
$exe=Join-Path $Output 'retry-liveness.exe'
$arguments=@('/nologo','/warn:4','/target:exe','/platform:x64','/main:RetryLivenessTest',('/out:'+$exe),
    '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll',
    '/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll')
foreach ($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll')) {
    $dll=Join-Path $Bundle $name
    if (-not (Test-Path -LiteralPath $dll)) { throw 'REVIEWED_SDK_DLL_REQUIRED' }
    $arguments+=('/reference:'+$dll)
    Copy-Item -LiteralPath $dll -Destination $Output
}
& (Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe') @arguments @files (Join-Path $Root 'tests/fixtures/retry-liveness-host.cs')
if ($LASTEXITCODE -ne 0) { throw 'RETRY_NATIVE_COMPILE' }
& $exe $Output $Focus
if ($LASTEXITCODE -ne 0) { throw 'RETRY_NATIVE_FAILED' }
