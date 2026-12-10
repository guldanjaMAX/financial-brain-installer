# Offline PS 5.1. A stalled, pipe-holding, failing or healthy fake git.exe in the real per-user Git location
# drives the real Invoke-GitVersion, Test-Git, Use-ExistingGit and Invoke-Setup handoff.
# No real Git, network, installer or endpoint runs.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'; $env:BRAIN_SETUP_PROXY='direct'; $env:BRAIN_SETUP_SESSION=$null
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$gitDir=[IO.Directory]::CreateDirectory((Join-Path $Output 'Programs\Git\cmd')).FullName
$fake=Join-Path $gitDir 'git.exe'
Add-Type -OutputType ConsoleApplication -OutputAssembly $fake -TypeDefinition @'
public static class FakeGit {
    public static int Main(string[] args) {
        string mode = System.Environment.GetEnvironmentVariable("FAKE_GIT_MODE");
        if (mode == "stall" || mode == "child-stall") { System.Threading.Thread.Sleep(600000); return 0; }
        if (mode == "child-hold") { System.Threading.Thread.Sleep(14000); return 0; }
        if (mode == "holdpipe" || mode == "stalltree" || mode == "child-tree") {
            // A child that inherits this process's output handles and keeps them open.
            var child = new System.Diagnostics.ProcessStartInfo(System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName, "--version");
            child.UseShellExecute = false;
            child.EnvironmentVariables["FAKE_GIT_MODE"] =
                mode == "holdpipe" ? "child-hold" : mode == "stalltree" ? "child-tree" : "child-stall";
            System.Diagnostics.Process.Start(child);
            System.Console.WriteLine("git version 2.99.0.fake");
            System.Console.Out.Flush();
            if (mode != "holdpipe") System.Threading.Thread.Sleep(600000);
            return 0;
        }
        if (mode == "fail") return 1;
        System.Console.WriteLine("git version 2.99.0.fake");
        return 0;
    }
}
'@
. (Join-Path $source 'engine/setup.ps1') -FunctionsOnly
$script:checks=0
function Check($Ok,[string]$Name) { if (-not $Ok) { throw $Name }; $script:checks++; Write-Host ('PASS '+$Name) }
function Get-FakeGitCount { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -ceq $fake } catch { $false } }).Count }
try {
    # 1. Real bounded probe, short deadline: a stalled git is killed and reported unusable.
    $env:FAKE_GIT_MODE='stall'
    $clock=[Diagnostics.Stopwatch]::StartNew(); $caught=$null
    try { Invoke-GitVersion $fake 1500 } catch { $caught=$_.Exception.Message }
    $clock.Stop(); Start-Sleep -Milliseconds 500
    Check ($caught -ceq 'GIT_UNREADABLE' -and $clock.ElapsedMilliseconds -lt 6000 -and (Get-FakeGitCount) -eq 0) ('stalled git probe ends at its deadline ('+$clock.ElapsedMilliseconds+' ms) and is killed')

    # 2. Real Use-ExistingGit with the production 10 s default: Setup continues with no Git.
    $script:GitLocation=$null
    $clock=[Diagnostics.Stopwatch]::StartNew(); Use-ExistingGit; $clock.Stop(); Start-Sleep -Milliseconds 500
    Check ($null -eq $script:GitLocation -and $clock.ElapsedMilliseconds -ge 9000 -and $clock.ElapsedMilliseconds -lt 20000 -and (Get-FakeGitCount) -eq 0) ('stalled git treated as no usable Git after the 10 s bound ('+$clock.ElapsedMilliseconds+' ms)')

    # 3. Healthy and failing git through the real decision.
    $env:FAKE_GIT_MODE='ok'; $script:GitLocation=$null
    Check ((Test-Git) -and $script:GitLocation -ceq 'per-user folder') 'healthy git is reused from the per-user folder'
    $env:FAKE_GIT_MODE='fail'; $script:GitLocation=$null; Use-ExistingGit
    Check ($null -eq $script:GitLocation) 'nonzero git exit is optional and never stops Setup'

    # 4. Stop the stalled probe, its child and grandchild. A separate instance must survive.
    $env:FAKE_GIT_MODE='stall'
    $sibling=Start-Process -FilePath $fake -WindowStyle Hidden -PassThru
    try {
        $env:FAKE_GIT_MODE='stalltree'
        $clock=[Diagnostics.Stopwatch]::StartNew(); $caught=$null
        try { Invoke-GitVersion $fake 1500 } catch { $caught=$_.Exception.Message }
        $clock.Stop(); Start-Sleep -Milliseconds 1000
        Check ($caught -ceq 'GIT_UNREADABLE' -and $clock.ElapsedMilliseconds -lt 6000 -and
            -not $sibling.HasExited -and (Get-FakeGitCount) -eq 1) ('stalled git tree ends at the deadline ('+$clock.ElapsedMilliseconds+' ms) and the unrelated instance survives')
    } finally {
        if (-not $sibling.HasExited) { $sibling.Kill() }
        $sibling.Dispose()
    }

    # 5. git exits at once but its child holds the inherited output for 14 s: no pipe wait.
    $env:FAKE_GIT_MODE='holdpipe'; $script:GitLocation=$null
    $clock=[Diagnostics.Stopwatch]::StartNew(); $ok=Test-Git; $clock.Stop()
    Check ($ok -and $script:GitLocation -ceq 'per-user folder' -and $clock.ElapsedMilliseconds -lt 5000) ('git whose child holds the output returns at once ('+$clock.ElapsedMilliseconds+' ms)')

    # 6. Real Invoke-Setup reaches the kit handoff while git is stalled (only tool and network edges stubbed).
    $env:FAKE_GIT_MODE='stall'
    $script:handoffs=0; $script:downloads=0
    function Assert-Platform { }
    function Assert-SetupPins { }
    function Initialize-SetupProxy { }
    function Refresh-Path { }
    function Show-YesNo { $true }
    function Get-NodeState { @{Ready=$true} }
    function Ensure-ClaudeInstalled { }
    function Add-ClaudeUserPath { }
    function Ensure-ClaudeSignedIn { }
    function Find-Claude { 'fixture-claude' }
    function Get-ClientBundle { 'fixture-kit' }
    function Open-NumberOne { $script:handoffs++ }
    function Get-VerifiedDownload { $script:downloads++; throw 'FIXTURE_NETWORK_DENIED' }
    $clock=[Diagnostics.Stopwatch]::StartNew(); Invoke-Setup; $clock.Stop()
    Check ($script:handoffs -eq 1 -and $script:downloads -eq 0 -and $clock.ElapsedMilliseconds -lt 13000) ('handoff reached with a stalled git ('+$clock.ElapsedMilliseconds+' ms)')
    # 7. The report's case: git's child holds the output pipes; handoff must not wait for it.
    $env:FAKE_GIT_MODE='holdpipe'
    $clock=[Diagnostics.Stopwatch]::StartNew(); Invoke-Setup; $clock.Stop()
    Check ($script:handoffs -eq 2 -and $script:downloads -eq 0 -and $clock.ElapsedMilliseconds -lt 5000) ('handoff reached while a git child holds the output pipes ('+$clock.ElapsedMilliseconds+' ms)')
} finally {
    Get-Process -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -ceq $fake } catch { $false } } | ForEach-Object { try { $_.Kill() } catch { } }
    $env:FAKE_GIT_MODE=$null
}
if ($script:checks -ne 8) { throw ('CASE_COUNT '+$script:checks) }
Write-Host ('SUMMARY '+$script:checks+'/8 stalled-git and held-pipe decisions')
