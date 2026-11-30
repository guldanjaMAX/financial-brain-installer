# Native Windows PowerShell/ConPTY/WebView2 test. All helpers and saved progress are fixtures.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Bundle,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent),
    [switch]$Baseline
)
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'CONTROL_LOST_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Path $Output
. (Join-Path $Root 'ci/child-process.ps1')
$testExe=Join-Path $Output 'ControlLostTest.exe'
$source=Join-Path $Root 'source/setup-exe'
$files=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs',
    'SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs','VisualLauncher.cs','FinancialBrainSetup.cs') |
    ForEach-Object { Join-Path $source $_ }
$compiler=@('/nologo','/target:exe','/platform:x64','/main:ControlLostTest',('/out:'+$testExe),
    '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll',
    '/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll')
if ($Baseline) { $compiler+='/define:BASELINE' }
$sdk=@('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')
foreach ($name in $sdk) {
    $dll=Join-Path $Bundle $name
    if ($name -ne 'WebView2Loader.dll') { $compiler+=('/reference:'+$dll) }
    Copy-Item -LiteralPath $dll -Destination $Output
}
& (Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe') @compiler @files (Join-Path $PSScriptRoot 'fixtures/control-lost-host.cs')
if ($LASTEXITCODE -ne 0) { throw 'CONTROL_LOST_COMPILE' }

$helper=@'
$ErrorActionPreference='Stop'
$mode=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'mode.txt'))
$counter=Join-Path $PSScriptRoot 'attempts.txt'
$attempt=if (Test-Path -LiteralPath $counter) { 1 + [int][IO.File]::ReadAllText($counter) } else { 1 }
[IO.File]::WriteAllText($counter, [string]$attempt)
if (($mode -eq 'exit' -and $attempt -eq 1) -or ($mode -eq 'retry' -and $attempt -le 2)) { exit 33 }
if ($mode -eq 'timeout' -and $attempt -eq 1) { Start-Sleep -Seconds 30; exit 34 }
. (Join-Path $PSScriptRoot 'setup-control.ps1')
Assert-SetupControlLive
if ($mode -eq 'pipe' -and $attempt -eq 1) {
    Write-Host 'Engine error setup.ps1:11 DOWNLOAD_HASH'
    1..19 | ForEach-Object { Write-Host ('private fixture token T-UNSHAREABLE-'+$_) }
    Close-SetupControl
    Start-Sleep -Milliseconds 2200
    [Console]::Error.WriteLine('Engine error start.ps1:654 WINDOWS_REQUIRED')
    exit 35
}
if ($mode -eq 'retry' -or $mode -eq 'pipe') {
    $saved=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient/0436/START-READY.txt'
    if ([IO.File]::ReadAllText($saved) -cne 'Preparation completed; this is not setup or release acceptance.') { exit 36 }
    [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'resumed.txt'), 'saved marker read')
}
Write-SetupStatus 'setup' 'verified' 'none' ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
exit 0
'@
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--disable-background-networking --disable-component-update --proxy-server=http://127.0.0.1:1 --proxy-bypass-list=setup.invalid --host-resolver-rules="MAP * ~NOTFOUND"'
$modes=if ($Baseline) { @('pipe') } else { @('exit','timeout','retry','pipe','window','diagnostics') }
foreach ($mode in $modes) {
    $case=Join-Path $Output $mode
    $null=New-Item -ItemType Directory -Path $case
    Copy-Item -LiteralPath (Join-Path $Bundle 'ui'),(Join-Path $Bundle 'contracts'),
        (Join-Path $Bundle 'VisualHost.dll'),(Join-Path $Bundle 'setup-control.ps1') -Destination $case -Recurse
    [IO.File]::WriteAllText((Join-Path $case 'setup.ps1'),$helper)
    [IO.File]::WriteAllText((Join-Path $case 'mode.txt'),$mode)
    $env:APPDATA=(New-Item -ItemType Directory -Path (Join-Path $case 'roaming')).FullName
    $env:LOCALAPPDATA=(New-Item -ItemType Directory -Path (Join-Path $case 'local')).FullName
    $env:TEMP=(New-Item -ItemType Directory -Path (Join-Path $case 'temp')).FullName
    $env:TMP=$env:TEMP
    if ($mode -in 'retry','pipe') {
        $run=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient/0436'
        $null=New-Item -ItemType Directory -Path $run -Force
        [IO.File]::WriteAllText((Join-Path $run 'START-READY.txt'),'Preparation completed; this is not setup or release acceptance.')
    }
    $out=Join-Path $case 'result.log'
    $code=Invoke-CiChild $testExe ('"'+$case+'" '+$mode) 50000 $out (Join-Path $case 'error.log')
    if (Test-Path -LiteralPath $out) { Get-Content -LiteralPath $out }
    if ($code -ne 0) { throw "CONTROL_LOST_CASE_$mode" }
}
