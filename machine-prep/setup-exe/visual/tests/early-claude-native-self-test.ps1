# Offline Windows PowerShell 5.1. Only synthetic local helpers run; no CLI,
# installer download, browser, account, credential helper or endpoint is opened.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'EARLY_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:BRAIN_SETUP_SESSION=$null;$env:BRAIN_SETUP_CLAUDE_PREPARE=$null
$env:BRAIN_SETUP_CLAUDE_JOIN=$null
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$engine=Join-Path $source 'engine/setup.ps1'
$tokens=$null;$errors=$null
$null=[Management.Automation.Language.Parser]::ParseFile($engine,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'EARLY_ENGINE_PARSE' }
. $engine -FunctionsOnly
$script:realInstall=(Get-Command Install-Claude).ScriptBlock
$script:checks=0;$script:installs=0;$script:refreshes=0;$script:present=$false;$script:mode='ok'
$script:mutexName='Global\FinancialBrainSetup-Claude-fixture-'+[Guid]::NewGuid().ToString('N')
function Get-ClaudeInstallMutexName { $script:mutexName }
function Refresh-Path { $script:refreshes++ }
function Find-Claude { if ($script:present) { 'fixture-claude.exe' } }
function Install-Claude {
    $script:installs++
    if ($script:mode -ceq 'partial') { $script:present=$true;throw 'CLAUDE_INSTALL' }
    if ($script:mode -cne 'missing') { $script:present=$true }
}
function Check([bool]$Ok,[string]$Name) {
    if (-not $Ok) { throw ('EARLY_FAIL '+$Name) }
    $script:checks++;Write-Output ('PASS '+$Name)
}
function Reset([string]$Name,[bool]$Present=$false) {
    $script:installs=0;$script:refreshes=0;$script:present=$Present;$script:mode='ok'
    $env:BRAIN_SETUP_CLAUDE_PREPARE=Join-Path $Output ($Name+'.txt')
}
Reset 'warm' $true
Ensure-ClaudeInstalled -Early
Ensure-ClaudeInstalled
Check ($script:installs -eq 0 -and $script:refreshes -eq 2) 'existing tool is checked and never reinstalled'
Reset 'cold'
Ensure-ClaudeInstalled -Early
Ensure-ClaudeInstalled
Check ($script:installs -eq 1 -and [IO.File]::ReadAllText($env:BRAIN_SETUP_CLAUDE_PREPARE) -ceq 'ready') 'early success is reused by the real serial join'
Reset 'partial'
$script:mode='partial';$caught=$false
try { Ensure-ClaudeInstalled -Early } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_INSTALL' }
Check ($caught -and $script:installs -eq 1 -and $script:present -and [IO.File]::ReadAllText($env:BRAIN_SETUP_CLAUDE_PREPARE) -ceq 'serial') 'failed early install is reached even when it leaves an executable'
$script:mode='ok';Ensure-ClaudeInstalled
Check ($script:installs -eq 2 -and [IO.File]::ReadAllText($env:BRAIN_SETUP_CLAUDE_PREPARE) -ceq 'ready') 'partial early failure forces the full serial fallback'
Reset 'missing'
$script:mode='missing';$caught=$false
try { Ensure-ClaudeInstalled -Early } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_NOT_READY' }
Check ($caught -and $script:installs -eq 1) 'zero exit without executable cannot claim readiness'
$script:mode='partial';$caught=$false
try { Ensure-ClaudeInstalled } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_INSTALL' }
Check ($caught -and $script:installs -eq 2) 'serial failure remains blocking at the reached installer'
Reset 'deleted'
Ensure-ClaudeInstalled -Early
$script:present=$false;Ensure-ClaudeInstalled
Check ($script:installs -eq 2) 'join rechecks an executable deleted after early success'
$env:BRAIN_SETUP_CLAUDE_PREPARE=$null;$script:installs=0;$script:present=$true
Ensure-ClaudeInstalled
Check ($script:installs -eq 0) 'launch failure with no early environment keeps the original present-tool path'
Reset 'event-failure' $true
[IO.File]::WriteAllText($env:BRAIN_SETUP_CLAUDE_PREPARE,'ready')
$env:BRAIN_SETUP_CLAUDE_JOIN='Local\FinancialBrainSetup-Claude-fixture-'+[Guid]::NewGuid().ToString('N')
$joined=[Threading.EventWaitHandle]::new($true,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_CLAUDE_JOIN)
$verified=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_CLAUDE_JOIN+'-ready')
try {
    Ensure-ClaudeInstalled
    Check ($script:installs -eq 1) 'host failure proof forces serial retry even with an executable and stale ready file'
    Ensure-ClaudeInstalled
    Check ($script:installs -eq 1) 'a verified serial retry is reused on a later engine retry'
} finally { $env:BRAIN_SETUP_CLAUDE_JOIN=$null;$joined.Dispose();$verified.Dispose() }
Reset 'control-lost'
$script:controlChecks=0
function Assert-SetupControlLive { $script:controlChecks++;throw 'SETUP_CONTROL_PAUSED' }
$env:BRAIN_SETUP_CLAUDE_JOIN='Local\FinancialBrainSetup-Claude-fixture-'+[Guid]::NewGuid().ToString('N')
$joined=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_CLAUDE_JOIN)
$env:BRAIN_SETUP_SESSION='fixture-session';$caught=$false
try {
    try { Ensure-ClaudeInstalled } catch { $caught=$_.Exception.Message -ceq 'SETUP_CONTROL_PAUSED' }
    Check ($caught -and $script:controlChecks -eq 1 -and $script:installs -eq 0) 'lost host control is reached during the pending join and cannot install or hang forever'
} finally { $env:BRAIN_SETUP_SESSION=$null;$env:BRAIN_SETUP_CLAUDE_JOIN=$null;$joined.Dispose() }

# The original real bootstrap function, with only process dispatch replaced.
$script:exitCode=0;$script:dispatches=0
function Start-Process {
    param($FilePath,$ArgumentList,[switch]$NoNewWindow,[switch]$Wait,[switch]$PassThru)
    $script:dispatches++
    if (-not $NoNewWindow -or -not $Wait -or -not $PassThru -or $ArgumentList -notmatch 'https://claude.ai/install.ps1') { throw 'FIXTURE_BOOTSTRAP_DISPATCH' }
    [pscustomobject]@{ExitCode=$script:exitCode}
}
& $script:realInstall
$script:exitCode=7;$caught=$false
try { & $script:realInstall } catch { $caught=$_.Exception.Message -ceq 'CLAUDE_INSTALL' }
Check ($caught -and $script:dispatches -eq 2 -and $script:NativeExit -eq 7) 'unchanged bootstrap waits and preserves the actual failure code'

# Real cross-process mutex: the second caller reaches the join while the first
# installer is held at a synthetic gate. No wall clock determines success.
$driver=Join-Path $Output 'mutex-driver.ps1'
@'
param([string]$Engine,[string]$Directory,[string]$MutexName,[switch]$Early)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. $Engine -FunctionsOnly
$env:BRAIN_NO_WRANGLER_LOGIN='1';$env:BRAIN_SETUP_CLAUDE_PREPARE=Join-Path $Directory 'result.txt'
function Get-ClaudeInstallMutexName { $MutexName }
function Refresh-Path { }
function Find-Claude { if (Test-Path (Join-Path $Directory 'installed')) { 'fixture-claude.exe' } }
function Install-Claude {
    $active=[IO.File]::Open((Join-Path $Directory 'active'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        [IO.File]::AppendAllText((Join-Path $Directory 'calls'),"install`n")
        [IO.File]::WriteAllText((Join-Path $Directory 'entered'),'reached')
        $deadline=[Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Path (Join-Path $Directory 'release'))) {
            if ($deadline.ElapsedMilliseconds -gt 15000) { throw 'FIXTURE_GATE_TIMEOUT' }
            Start-Sleep -Milliseconds 20
        }
        [IO.File]::WriteAllText((Join-Path $Directory 'installed'),'fixture')
    } finally { $active.Dispose();[IO.File]::Delete((Join-Path $Directory 'active')) }
}
[IO.File]::WriteAllText((Join-Path $Directory $(if ($Early) {'early-reached'} else {'join-reached'})),'reached')
Ensure-ClaudeInstalled -Early:$Early
'@ | Set-Content -LiteralPath $driver -Encoding UTF8
function Wait-File([string]$Path) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path -LiteralPath $Path)) {
        if ($timer.ElapsedMilliseconds -gt 15000) { throw 'FIXTURE_REACH_TIMEOUT' }
        Start-Sleep -Milliseconds 20
    }
}
function Start-Fixture([string]$Directory,[bool]$Early) {
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName=Join-Path $PSHOME 'powershell.exe'
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true
    $info.Arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$driver+'" -Engine "'+$engine+'" -Directory "'+$Directory+'" -MutexName "'+$script:mutexName+'"'+$(if ($Early) {' -Early'} else {''})
    [Diagnostics.Process]::Start($info)
}
foreach ($earlyFirst in @($true,$false)) {
    $directory=[IO.Directory]::CreateDirectory((Join-Path $Output ('race-'+$earlyFirst))).FullName
    $first=Start-Fixture $directory $earlyFirst
    Wait-File (Join-Path $directory 'entered')
    $second=Start-Fixture $directory (-not $earlyFirst)
    Wait-File (Join-Path $directory $(if ($earlyFirst) {'join-reached'} else {'early-reached'}))
    Check (-not $first.HasExited -and -not $second.HasExited -and @(Get-Content (Join-Path $directory 'calls')).Count -eq 1) ('both callers reach the real mutex with exactly one active install; early-first='+$earlyFirst)
    [IO.File]::WriteAllText((Join-Path $directory 'release'),'go')
    Check ($first.WaitForExit(15000) -and $second.WaitForExit(15000) -and $first.ExitCode -eq 0 -and $second.ExitCode -eq 0 -and
        @(Get-Content (Join-Path $directory 'calls')).Count -eq 1 -and [IO.File]::ReadAllText((Join-Path $directory 'result.txt')) -ceq 'ready') ('joined callers reuse one verified install; early-first='+$earlyFirst)
    $first.Dispose();$second.Dispose()
}

# Compile the actual new helper class and actual ConPTY/job implementation.
# ProcessIdentity is unused here (RegisterKit is null), so its only call is a stub.
$adapter=[IO.File]::ReadAllText((Join-Path $source 'SetupClaudeProcess.cs'))
$begin=$adapter.IndexOf('internal sealed class ClaudePreparation')
$end=$adapter.IndexOf('public static class SetupClaudeProcess')
if ($begin -lt 0 -or $end -le $begin) { throw 'EARLY_HELPER_SOURCE_MISSING' }
$class=$adapter.Substring($begin,$end-$begin)
$fixtureEngine=@'
param([switch]$PrepareClaudeOnly,[switch]$FixtureChild)
$ErrorActionPreference='Stop'
$dir=Split-Path $PSScriptRoot -Parent
$mode=[IO.File]::ReadAllText((Join-Path $dir 'mode'))
function Publish-FixturePid([string]$Name) {
    $path=Join-Path $dir $Name
    [IO.File]::WriteAllText($path+'.tmp',[string]$PID)
    [IO.File]::Move($path+'.tmp',$path)
}
if ($FixtureChild) {
    Publish-FixturePid 'child-entered'
    while (-not (Test-Path (Join-Path $dir 'release'))) { Start-Sleep -Milliseconds 20 }
    exit 0
}
if (-not $PrepareClaudeOnly) { throw 'FIXTURE_EARLY_SWITCH' }
Publish-FixturePid 'entered'
if ($mode -ceq 'fail') { [IO.File]::WriteAllText($env:BRAIN_SETUP_CLAUDE_PREPARE,'serial');exit 7 }
if ($mode -cin @('descendant','descendant-fail')) {
    $null=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -PassThru -ArgumentList ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -FixtureChild')
    while (-not (Test-Path (Join-Path $dir 'child-entered'))) { Start-Sleep -Milliseconds 20 }
} else {
    while (-not (Test-Path (Join-Path $dir 'release'))) { Start-Sleep -Milliseconds 20 }
}
[IO.File]::WriteAllText($env:BRAIN_SETUP_CLAUDE_PREPARE,'ready')
if ($mode -ceq 'descendant-fail') { exit 7 }
exit 0
'@
[IO.File]::WriteAllText((Join-Path $Output 'fixture-engine.ps1'),$fixtureEngine,[Text.UTF8Encoding]::new($false))
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
internal sealed class ProcessIdentity { internal static ProcessIdentity Read(int pid, IntPtr handle) { throw new Exception("FIXTURE_REGISTER_FORBIDDEN"); } }
internal static class EarlyHarness {
    static int checks;
    static void Check(bool ok, string name) { if (!ok) throw new Exception(name); checks++; Console.WriteLine("PASS "+name); }
    static void Until(Func<bool> reached) {
        var timer=Stopwatch.StartNew(); while (!reached()) { if (timer.ElapsedMilliseconds>15000) throw new Exception("FIXTURE_DEADLINE"); Thread.Sleep(20); }
    }
    static string Make(string root, string mode, string name) {
        string dir=Path.Combine(root,name); Directory.CreateDirectory(Path.Combine(dir,"engine"));
        File.Copy(Path.Combine(root,"fixture-engine.ps1"),Path.Combine(dir,"engine","setup.ps1"));
        File.WriteAllText(Path.Combine(dir,"mode"),mode); return dir;
    }
    static bool Exited(int pid) { try { using(var p=Process.GetProcessById(pid)) return p.HasExited; } catch(ArgumentException) { return true; } }
    static int Main(string[] args) {
        try {
            string root=args[0];
            using(var cancel=new CancellationTokenSource()) using(var reported=new ManualResetEventSlim()) {
                string dir=Make(root,"gate","helper-success"), status=null;
                var prep=ClaudePreparation.Start(dir,cancel.Token,value=>{status=value;reported.Set();});
                Check(prep.Started.Wait(15000) && prep.Started.Result,"real helper launched before join");
                Until(()=>File.Exists(Path.Combine(dir,"entered")));
                Check(!reported.IsSet,"running helper has reached its gate and cannot claim readiness");
                using(var joined=EventWaitHandle.OpenExisting(prep.JoinName))
                    Check(!joined.WaitOne(0),"engine join remains closed while the helper is alive");
                File.WriteAllText(Path.Combine(dir,"release"),"go");
                Check(reported.Wait(15000) && status=="ready","verified helper reports ready only after exit");
                using(var joined=EventWaitHandle.OpenExisting(prep.JoinName)) using(var ready=EventWaitHandle.OpenExisting(prep.JoinName+"-ready"))
                    Check(joined.WaitOne(0) && ready.WaitOne(0),"verified result and whole-tree exit release the engine together");
            }
            using(var reported=new ManualResetEventSlim()) {
                string dir=Make(root,"fail","helper-fail"),status=null;
                var prep=ClaudePreparation.Start(dir,CancellationToken.None,value=>{status=value;reported.Set();});
                Check(prep.Started.Wait(15000) && prep.Started.Result && reported.Wait(15000) && status=="serial" && File.Exists(Path.Combine(dir,"entered")),"reached early failure requests serial fallback");
            }
            using(var reported=new ManualResetEventSlim()) {
                string dir=Path.Combine(root,"no-engine"),status=null;Directory.CreateDirectory(dir);
                var prep=ClaudePreparation.Start(dir,CancellationToken.None,value=>{status=value;reported.Set();});
                Check(prep.Started.Wait(15000) && reported.Wait(15000) && status=="serial","missing engine falls back without claiming ready");
            }
            using(var cancel=new CancellationTokenSource()) using(var reported=new ManualResetEventSlim()) {
                string dir=Make(root,"descendant","helper-cancel");
                var prep=ClaudePreparation.Start(dir,cancel.Token,value=>reported.Set());
                Check(prep.Started.Wait(15000) && prep.Started.Result,"cancellable real helper launched");
                Until(()=>File.Exists(Path.Combine(dir,"child-entered")));
                int parent=int.Parse(File.ReadAllText(Path.Combine(dir,"entered"))), child=int.Parse(File.ReadAllText(Path.Combine(dir,"child-entered")));
                Check(!Exited(child) && !reported.IsSet,"descendant reached and blocks completion after parent exit");
                cancel.Cancel(); Until(()=>Exited(parent) && Exited(child));
                Check(!reported.IsSet,"cancellation kills owned child tree and publishes no ready status");
            }
            using(var reported=new ManualResetEventSlim()) {
                string dir=Make(root,"descendant-fail","helper-parent-fail"),status=null;
                var prep=ClaudePreparation.Start(dir,CancellationToken.None,value=>{status=value;reported.Set();});
                Check(prep.Started.Wait(15000) && prep.Started.Result,"failing parent helper launched");
                Until(()=>File.Exists(Path.Combine(dir,"child-entered")));
                int child=int.Parse(File.ReadAllText(Path.Combine(dir,"child-entered")));
                Check(reported.Wait(15000) && status=="serial" && Exited(child),"abnormal parent exit kills and joins the reached descendant before fallback");
                using(var joined=EventWaitHandle.OpenExisting(prep.JoinName)) using(var ready=EventWaitHandle.OpenExisting(prep.JoinName+"-ready"))
                    Check(joined.WaitOne(0) && !ready.WaitOne(0),"stale ready file cannot turn a parent failure into verified success");
            }
            Console.WriteLine("SUMMARY "+checks+"/"+checks+" compiled helper checks passed");return 0;
        } catch(Exception error) { Console.Error.WriteLine("FAIL "+error.GetBaseException().Message);return 1; }
    }
}
'@
$combined=Join-Path $Output 'early-harness.cs'
[IO.File]::WriteAllText($combined,$harness+"`n"+$class,[Text.UTF8Encoding]::new($false))
$exe=Join-Path $Output 'early-harness.exe'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $compiler /nologo /platform:x64 ('/out:'+$exe) $combined (Join-Path $source 'ConPtyEngine.cs')
if ($LASTEXITCODE -ne 0) { throw 'EARLY_HARNESS_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'EARLY_HARNESS_FAILED' }
Write-Output ('SUMMARY '+$script:checks+'/'+$script:checks+' PowerShell checks passed')
