# Windows-only offline companion. No window or browser is opened; no provider is contacted.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ProductRoot,
    [Parameter(Mandatory=$true)][string]$Bundle,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent)
)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'STALE_POINTER_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Path $Output
$node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$helper=Join-Path $ProductRoot 'operations/installed-manifest.mjs'
if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { throw 'STALE_POINTER_PRODUCT_REQUIRED' }
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:APPDATA=Join-Path $Output 'roaming';$env:LOCALAPPDATA=Join-Path $Output 'local'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP
$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)) {
    $null=New-Item -ItemType Directory -Path $directory
}
. (Join-Path $Root 'source/setup-exe/visual-bridge.ps1')
. (Join-Path $Root 'source/setup-exe/engine-observer.ps1')
$state=Join-Path $env:LOCALAPPDATA 'FinancialBrain/state'
$null=New-Item -ItemType Directory -Path $state -Force
$pointer=Join-Path $state 'installed-manifest.json'
$target=Join-Path $env:HOME 'previous/brain.manifest.json'
$null=New-Item -ItemType Directory -Path (Split-Path $target -Parent)
$bytes=@{schema_version=1;manifest_path=$target} | ConvertTo-Json -Compress
$utf8=[Text.UTF8Encoding]::new($false)
$script:Count=0
function Save-Pointer { [IO.File]::WriteAllText($pointer,$bytes,$utf8) }
function Check-Stop([string]$Intent,[string]$Name) {
    $reached=$false
    try { Invoke-VisualInstalledBrainPreflight $node $helper $Intent }
    catch {
        if ($_.Exception.Message -cne 'INSTALLED_BRAIN_UNREADABLE' -or $script:NativeExit -ne 3) { throw }
        $diagnostic=@(Write-VisualEngineFailure $_ 6>&1 | ForEach-Object { [string]$_ })
        if ($diagnostic -cnotcontains 'Engine stop prepare installed-brain -') { throw 'STALE_POINTER_DIAGNOSTIC' }
        $reached=$true
    }
    if (-not $reached -or [IO.File]::ReadAllText($pointer) -cne $bytes) { throw 'STALE_POINTER_STOP_NOT_REACHED' }
    $script:Count++;Write-Host ('PASS '+$Name)
}
Save-Pointer
$before=@(& $node $helper --preflight-locator)
if ($LASTEXITCODE -ne 3 -or $before -cnotcontains 'INSTALLED_MANIFEST_TARGET_MISSING') { throw 'STALE_POINTER_BASELINE_NOT_REACHED' }
$lines=@(Invoke-VisualInstalledBrainPreflight $node $helper 'first_brain' 6>&1)
$archives=@(Get-ChildItem -LiteralPath $state -Filter 'installed-manifest.json.stale-*')
if ($script:NativeExit -ne 0 -or (Test-Path -LiteralPath $pointer) -or $archives.Count -ne 1 -or
    [IO.File]::ReadAllText($archives[0].FullName) -cne $bytes -or $lines.Count -ne 1) { throw 'STALE_POINTER_FIRST_INSTALL' }
$script:Count++;Write-Host 'PASS first-Brain-preserves-pointer-and-logs-once'
$null=@(& $node $helper --preflight-locator)
if ($LASTEXITCODE -ne 2) { throw 'STALE_POINTER_PREFLIGHT_NOT_CLEAR' }
$script:Count++;Write-Host 'PASS real-product-locator-now-reports-no-previous-Brain'
foreach ($intent in @('update','existing_this_computer','resume_interrupted')) {
    Save-Pointer
    Check-Stop $intent ('stale-'+$intent+'-still-stops')
}
[IO.File]::WriteAllText($target,'{}',$utf8)
$held=[IO.File]::Open($target,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try { Check-Stop 'first_brain' 'unreadable-existing-target-stops-with-typed-diagnostic' }
finally { $held.Dispose() }
Invoke-VisualInstalledBrainPreflight $node $helper 'first_brain'
if ($script:NativeExit -ne 0 -or [IO.File]::ReadAllText($pointer) -cne $bytes) { throw 'STALE_POINTER_READABLE_CONTROL' }
$script:Count++;Write-Host 'PASS readable-target-green-control'

# Compile the actual native sources and call only their pure stop/wording methods.
$source=Join-Path $Root 'source/setup-exe'
$files=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs',
    'SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs','VisualLauncher.cs','FinancialBrainSetup.cs') |
    ForEach-Object { Join-Path $source $_ }
$probe=Join-Path $Output 'StalePointerNativeProbe.cs'
[IO.File]::WriteAllText($probe,@'
using System;
internal static class StalePointerNativeProbe {
    static int Main() {
        var stop = SetupStop.Parse("Engine stop prepare installed-brain -");
        if (stop == null || stop.Check != "installed-brain" || stop.NextAction != "review-install-record") return 1;
        if (NativeRecovery.Instruction(stop.Check) != "Setup found a previous Brain on this computer that it can't open") return 2;
        if (NativeRecovery.Instruction("control-lost") != "Setup paused. Try again, or review a help note with the team.") return 3;
        var page = RecoveryPage.For("control-lost", stop);
        if (page.Key != "older" || page.Body != NativeRecovery.Instruction(stop.Check) || page.Primary != "Try again") return 4;
        if (RecoveryPage.For("control-lost", SetupStop.Create("prepare", "manifest")).Key != "unexpected") return 5;
        Console.WriteLine("PASS actual-native-stop-and-specific-wording-with-unchanged-control");
        return 0;
    }
}
'@,$utf8)
$exe=Join-Path $Output 'StalePointerNativeProbe.exe'
$compiler=@('/nologo','/target:exe','/platform:x64','/main:StalePointerNativeProbe',('/out:'+$exe),
    '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll',
    '/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll')
foreach ($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    $dll=Join-Path $Bundle $name
    if ($name -ne 'WebView2Loader.dll') { $compiler+=('/reference:'+$dll) }
    Copy-Item -LiteralPath $dll -Destination $Output
}
& (Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe') @compiler @files $probe
if ($LASTEXITCODE -ne 0) { throw 'STALE_POINTER_NATIVE_COMPILE' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'STALE_POINTER_NATIVE_WORDING' }
$script:Count++
if ($script:Count -ne 8) { throw 'STALE_POINTER_NATIVE_COUNT' }
Write-Host 'SUMMARY 8/8 real wrapper/native decisions passed; no browser or window launched'
