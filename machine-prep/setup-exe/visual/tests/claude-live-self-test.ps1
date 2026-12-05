param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'PS51_REQUIRED' }
$source=(Resolve-Path (Join-Path $Root 'source/setup-exe')).Path
$adapter=Join-Path $source 'SetupClaudeProcess.cs'
$Output=Join-Path ([IO.Path]::GetFullPath($Output)) ('claude fixture '+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $Output -Force
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$node=(Get-Command node.exe -CommandType Application).Source
$fake=Join-Path $Output 'claude.exe'
$fakeSource=Join-Path $Output 'fake.cs'
@'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
class FakeClaude {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    static int Main(string[] args) {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string mode = File.ReadAllText(Path.Combine(dir, "mode"));
        string arg = String.Join(" ", args);
        File.WriteAllText(Path.Combine(dir, "call-" + Guid.NewGuid().ToString("N")), arg);
        Console.Error.WriteLine("private provider diagnostic");
        if (arg == "auth status") {
            if (mode == "status-error") return 9;
            if (mode == "status-hang") Thread.Sleep(10000);
            if (File.Exists(Path.Combine(dir, "signed-in"))) return 0;
            return 1;
        }
        if (arg == "auth login") {
            Console.Write(new string('x', 262144));
            if (mode == "login-failed") return 7;
            if (mode == "login-hang") Thread.Sleep(10000);
            if (mode == "login-no-proof") return 0;
            Thread.Sleep(220);
            File.WriteAllText(Path.Combine(dir, "signed-in"), "client");
            Thread.Sleep(210);
            return mode == "login-failed-after-status" ? 8 : 0;
        }
        if (arg == "doctor") {
            uint ignored;
            if (!GetConsoleMode(GetStdHandle(-10), out ignored) || !GetConsoleMode(GetStdHandle(-11), out ignored) ||
                !GetConsoleMode(GetStdHandle(-12), out ignored)) return 21;
            Console.WriteLine("private doctor diagnostic");
            if (mode == "doctor-prompt") {
                File.WriteAllText(Path.Combine(dir, "doctor-pid"), System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
                Console.WriteLine("Approve trust?"); Console.ReadLine(); return 22;
            }
            return mode == "doctor-failed" ? 23 : 0;
        }
        return 24;
    }
}
'@ | Set-Content -LiteralPath $fakeSource -Encoding UTF8
& $compiler /nologo /platform:x64 ('/out:'+$fake) $fakeSource
if ($LASTEXITCODE -ne 0) { throw 'FAKE_COMPILE' }
if (-not (Test-Path -LiteralPath $adapter -PathType Leaf)) { throw 'CLAUDE_LIVE_ADAPTER_MISSING' }
$binary=Join-Path $Output 'native.dll'
$testSource=Join-Path $Output 'operation.cs'
@'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
public static class ClaudeOperationFixture {
    private sealed class Window : IProviderWindow {
        internal bool Verified;
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken token) {
            throw new InvalidOperationException("UNEXPECTED_NAVIGATION");
        }
        public void Finish(bool verified) { Verified = verified; }
    }
    public static bool Run(string executable) {
        string run = new string('1', 32), operation = new string('2', 32), binding = new string('a', 64);
        var request = new ProviderOperation(ControlJson.Obj("type", "operation-open", "v", 2, "seq", 1,
            "run", run, "lease", new string('3', 32), "request", new string('4', 32), "operation", operation,
            "provider", "claude", "binding", binding, "mode", "browser"));
        var window = new Window();
        var surface = new ProviderSurface(window, () => DateTimeOffset.UtcNow);
        int attempts = 0;
        var auth = new ClaudeBrowserSignIn(token => {
            Interlocked.Increment(ref attempts);
            return SetupClaudeProcess.Authenticate(executable, token, 3000, 90);
        });
        var states = new BlockingCollection<Tuple<string, string>>();
        surface.Register(new ProviderCapability(operation, "claude", binding, "browser", new Uri("https://claude.ai/"),
            null, DateTimeOffset.UtcNow.AddSeconds(20), (op, token) => auth.Run(op,
                (state, id) => states.Add(Tuple.Create(state, id)), token), opensOwnBrowser: true));
        if (!surface.CanOpen(request)) return false;
        try {
            var result = surface.OpenAsync(request);
            if (attempts != 0 || !surface.Authorize(operation) || surface.Authorize(operation)) return false;
            Tuple<string, string> waiting, closed, retry, review;
            if (!states.TryTake(out waiting, 2500) || waiting.Item1 != "browser") return false;
            if (!auth.Act(waiting.Item2, "closed")) return false;
            if (!states.TryTake(out closed, 2500) || closed.Item1 != "closed" || auth.Act(waiting.Item2, "closed")) return false;
            File.WriteAllText(Path.Combine(Path.GetDirectoryName(executable), "mode"), "success");
            if (!auth.Act(closed.Item2, "retry") || auth.Act(closed.Item2, "retry")) return false;
            if (!states.TryTake(out retry, 2500) || retry.Item1 != "browser" || retry.Item2 == waiting.Item2) return false;
            if (!states.TryTake(out review, 8000) || review.Item1 != "signed-in" || result.IsCompleted ||
                !auth.Act(review.Item2, "continue") || auth.Act(review.Item2, "continue")) return false;
            if (!result.Wait(8000) || result.Result.Result != "verified" || !window.Verified || attempts != 2) return false;
            var nextFrame = new System.Collections.Generic.Dictionary<string, object>(request.Frame);
            nextFrame["request"] = new string('5', 32);
            nextFrame["seq"] = 2;
            var next = new ProviderOperation(nextFrame);
            var deferred = surface.OpenAsync(next);
            if (surface.Control(operation, (string)request.Frame["request"], binding, "cancel") ||
                !surface.Control(operation, (string)next.Frame["request"], binding, "cancel")) return false;
            return deferred.Wait(2500) && deferred.Result.Result == "cancelled" && attempts == 2;
        } finally { surface.Cancel(); }
    }
}
'@ | Set-Content -LiteralPath $testSource -Encoding UTF8
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupClaudeProcess.cs','SetupHelp.cs') | ForEach-Object { Join-Path $source $_ }
& $compiler /nologo /warn:0 /platform:x64 /target:library ('/out:'+$binary) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $testSource @sources
if ($LASTEXITCODE -ne 0) { throw 'ADAPTER_COMPILE' }
$null=[Reflection.Assembly]::LoadFrom($binary)

function Mode([string]$Name) {
    [IO.File]::WriteAllText((Join-Path $Output 'mode'),$Name)
    Get-ChildItem -LiteralPath $Output -Filter 'call-*' | ForEach-Object { [IO.File]::Delete($_.FullName) }
    [IO.File]::Delete((Join-Path $Output 'signed-in'))
}
function Calls { Get-ChildItem -LiteralPath $Output -Filter 'call-*' | ForEach-Object { [IO.File]::ReadAllText($_.FullName) } }
function Check([bool]$Ok,[string]$Name) {
    if (-not $Ok) { throw ('FAIL '+$Name) }
    $script:passed++
    'PASS '+$Name
}
function Auth([int]$Milliseconds=2400,[int]$CancelAfter=0) {
    $cancel=[Threading.CancellationTokenSource]::new()
    try {
        if ($CancelAfter) { $cancel.CancelAfter($CancelAfter) }
        return [SetupClaudeProcess]::Authenticate($fake,$cancel.Token,$Milliseconds,90).GetAwaiter().GetResult()
    } catch {
        if ($_.Exception.InnerException -is [OperationCanceledException]) { return 'cancelled' }
        throw
    } finally { $cancel.Dispose() }
}
$script:passed=0
Mode 'success'
[IO.File]::WriteAllText((Join-Path $Output 'signed-in'),'client')
Check ((Auth) -ceq 'verified' -and (@(Calls) -join '|') -ceq 'auth status') 'already signed in checks status without launching login'
Mode 'success'
$auth=Auth
$calls=@(Calls)
Check ($auth -ceq 'verified' -and @($calls -ceq 'auth login').Count -eq 1 -and @($calls -ceq 'auth status').Count -gt 2) 'login drains output and waits for status plus process exit'
Mode 'login-failed-after-status'
Check ((Auth) -ceq 'failed') 'signed-in status alone cannot override a failed login'
Mode 'login-no-proof'
Check ((Auth 700) -ceq 'timeout') 'login exit zero alone cannot verify sign-in'
Mode 'login-hang'
Check ((Auth 700) -ceq 'timeout') 'login timeout stops the owned child'
Mode 'login-hang'
Check ((Auth 2400 400) -ceq 'cancelled') 'browser close signal cancels the owned attempt'
Mode 'success'
Check ((Auth) -ceq 'verified') 'explicit retry starts a fresh attempt and verifies'
Mode 'status-error'
Check ((Auth) -ceq 'failed' -and (@(Calls) -join '|') -ceq 'auth status') 'unexpected status exit fails without opening the browser'
Mode 'login-failed'
Check ((Auth) -ceq 'failed') 'failed browser launch uses a fixed result'
Mode 'status-hang'
Check ((Auth 600) -ceq 'timeout') 'hung auth status is bounded'
Mode 'login-hang'
Check ([ClaudeOperationFixture]::Run($fake)) 'native provider authorizes once and rejects stale close or retry actions'

$brain=Join-Path $Output 'fixture brain.cjs'
@'
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const base = ['tools', join(__dirname, 'fixture manifest.json'), '--intent', 'first_brain'];
const required = [...base, '--require-doctor'];
function publish(doctor, issue, wrangler = 'ok') {
  const target = join(__dirname, '.financial-brain-bootstrap-status.json');
  const temporary = target + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify({
    schema_version: 2, command: 'bootstrap', release: { version: '0.4.36' },
    setup_intent: { value: 'first_brain' }, manifest: { path: base[1] },
    cli: { command: process.execPath, args: [process.argv[1]] }, status_file: target,
    issue_code: issue, checks: { node: 'ok', install_drive: 'ok', install_session: 'ok', claude: 'ok',
      wrangler, dpapi: 'ok', dpapi_rounds: 25, technician_skill: 'installed', claude_doctor: doctor }
  }), { flag: 'wx' });
  renameSync(temporary, target);
}
if (JSON.stringify(args) === JSON.stringify([...base, '--setup-claude', 'later'])) {
  if (readFileSync(join(__dirname, 'mode'), 'utf8') === 'machine-check-failed') {
    publish('not_run', 'WRANGLER_UNAVAILABLE', 'fail');
    process.exit(1);
  }
  publish('deferred', 'BOOTSTRAP_READY_NO_MANIFEST');
  process.exit(0);
}
const verify = JSON.stringify(args) === JSON.stringify([...required, '--setup-claude', 'verify']);
if (!verify && JSON.stringify(args) !== JSON.stringify(required)) process.exit(31);
if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) process.exit(32);
const executable = join(__dirname, 'claude.exe');
if (verify && process.env.BRAIN_SETUP_CLAUDE_EXE !== executable) process.exit(34);
const result = spawnSync(executable, ['doctor'], { stdio: 'inherit', windowsHide: true });
if (verify && result.status === 0) publish('passed', 'BOOTSTRAP_READY_NO_MANIFEST');
if (verify && result.status === 23) publish('failed', 'CLAUDE_DOCTOR_FAILED');
process.exit(verify && result.status === 23 ? 42 : result.status ?? 33);
'@ | Set-Content -LiteralPath $brain -Encoding Ascii
$manifest=Join-Path $Output 'fixture manifest.json'
Mode 'success'
Check (([SetupClaudeProcess]::RunTools($node,$brain,$manifest,$Output,5000)) -ceq 'verified' -and
    (@(Calls) -join '|') -ceq 'doctor') 'required doctor runs with real TTY on all three handles'
Mode 'doctor-failed'
Check (([SetupClaudeProcess]::RunTools($node,$brain,$manifest,$Output,5000)) -ceq 'failed') 'doctor failure cannot advance tools'
Mode 'doctor-prompt'
Check (([SetupClaudeProcess]::RunTools($node,$brain,$manifest,$Output,700)) -ceq 'timeout') 'unknown doctor prompt receives no input'
$doctorPid=[int](Get-Content -LiteralPath (Join-Path $Output 'doctor-pid') -Raw)
$doctorProcess=Get-Process -Id $doctorPid -ErrorAction SilentlyContinue
Check (($null -eq $doctorProcess -or $doctorProcess.WaitForExit(3000))) 'timed-out checkup stops the attached doctor child'

$env:BRAIN_SETUP_SESSION=$Output
Copy-Item -LiteralPath (Join-Path $source 'engine-hooks.json') -Destination $Output
. (Join-Path $source 'visual-bridge.ps1')
. (Join-Path $source 'engine-observer.ps1')
$script:reported=[Collections.Generic.List[string]]::new()
function Write-SetupStatus($Operation,$State,$Reason,$Tick) { $script:reported.Add("$Operation/$State/$Reason") }
Mode 'success'
[IO.File]::WriteAllText((Join-Path $Output 'signed-in'),'client')
. (Get-VisualEngineScript (Join-Path $source 'engine/setup.ps1')) -FunctionsOnly
$display=@(Ensure-ClaudeSignedIn $fake)
Check ($display.Count -eq 0 -and ($script:reported -join '|') -ceq 'claude/verified/none') 'pinned launcher uses the status adapter without printing'
$script:reported.Clear()
$repo=[IO.Path]::GetFullPath((Join-Path $Root '../../..'))
. (Get-VisualEngineScript (Join-Path $repo 'start.ps1')) -FunctionsOnly
function Find-Claude { $fake }
$display=@(Invoke-ProductTools $fake $node $brain $manifest)
Check ($display.Count -eq 0 -and ($script:reported -join '|') -ceq 'claude/verified/none|doctor/running/none|doctor/verified/none') 'pinned numbered entry requires auth and publishes the checkup milestones'
Mode 'doctor-failed'
[IO.File]::WriteAllText((Join-Path $Output 'signed-in'),'client')
$script:reported.Clear()
function Request-SetupAnswer($Key,$Context,$Revision,$Binding) {
    if ($Key -cne 'claude.checkup' -or $Context.reason -cne 'unverified') { throw 'FIXTURE_CLAUDE_CHOICE' }
    return @{ action='later' }
}
$display=@(Invoke-ProductTools $fake $node $brain $manifest)
# The later reply also clears any prior auth failure before the doctor defers.
Check ($display.Count -eq 0 -and ($script:reported -join '|') -ceq 'claude/verified/none|doctor/running/none|doctor/failed/unverified|claude/paused/setup-paused|doctor/paused/setup-paused' -and
    $env:BRAIN_SETUP_CLAUDE_DEFERRED -ceq '1') 'failed native doctor reaches the owner choice and continues with deferred Claude'
Mode 'machine-check-failed'
$caught=$false
try { Invoke-ProductTools $fake $node $brain $manifest } catch { $caught=$_.Exception.Message -ceq 'TOOLS_FAILED' }
Check ($caught -and @(Calls).Count -eq 0) 'Claude deferral leaves other machine checks blocking'
$env:BRAIN_SETUP_CLAUDE_DEFERRED=$null
function Open-SetupProvider($Operation,$Provider,$Binding) {
    if ($Provider -cne 'claude') { throw 'FIXTURE_PROVIDER' }
    return @{ result='cancelled'; reason='cancelled' }
}
Mode 'success'
$script:reported.Clear()
$display=@(Invoke-ProductTools $fake $node $brain $manifest)
Check ($display.Count -eq 0 -and ($script:reported -join '|') -ceq 'claude/paused/setup-paused|doctor/paused/setup-paused' -and
    (@(Calls) -join '|') -ceq 'auth status') 'signed-out skip performs no provider launch and no hidden doctor'
"SUMMARY $script:passed/20 native Claude checks passed"
