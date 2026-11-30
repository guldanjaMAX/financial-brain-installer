param([string]$Root,[string]$Output)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=(Resolve-Path (Join-Path $Root 'source/setup-exe')).Path
$Output=Join-Path ([IO.Path]::GetFullPath($Output)) ('hidden-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Force -Path $Output
$hostSource=[IO.File]::ReadAllText((Join-Path $source 'VisualHost.cs'))
$launcher=[IO.File]::ReadAllText((Join-Path $source 'VisualLauncher.cs'))
if ($hostSource.Contains('info.CreateNoWindow=false') -and $hostSource.Contains('fallback.RunTextFallback();') -and $launcher.Contains('return LegacyProgram.Run();')) {
    $launchMethod=[regex]::Match($hostSource,'(?ms)^    private void StartEngine\(\) \{.*?^    \}').Value
    $fallbackMethod=[regex]::Match($hostSource,'(?ms)^    private void RunTextFallback\(\) \{.*?^    \}').Value
    if (!$launchMethod -or !$fallbackMethod) { throw 'BASELINE_SOURCE_ANCHOR' }
    # The baseline declares the real methods here. Every process dispatch below is replaced by a recorder.
    $probe=@"
using System;
using System.Diagnostics;
using System.IO;
class Process : IDisposable {
    public static ProcessStartInfo Last;
    public static Process Start(ProcessStartInfo info) { Last = info; return new Process(); }
    public static Process GetCurrentProcess() { return new Process(); }
    public int Id { get { return 123; } }
    public int ExitCode { get { return 37; } }
    public void WaitForExit() { }
    public void Dispose() { }
}
class Timer {
    public int Interval;
    public event EventHandler Tick;
    public void Start() { if (Tick != null) Tick(this, EventArgs.Empty); }
}
class Baseline {
    string powershell = "fixture", root = ".";
    bool fallbackProbe = false, fixtureOnly = false, engineStarted;
    int engineStartAttempts, textFallbackAttempts, fallbackExit;
    Process engine;
    Timer poll;
    void PollEvents() { }
$launchMethod
$fallbackMethod
    static int Main() {
        var graphical = new Baseline();
        graphical.StartEngine();
        bool hasEngine = graphical.engineStarted && graphical.engineStartAttempts == 1 &&
            !Process.Last.CreateNoWindow && !Process.Last.RedirectStandardInput && !Process.Last.RedirectStandardOutput;
        Console.WriteLine((hasEngine ? "PASS" : "FAIL") + " BASELINE graphical calls process startup with an inherited console");
        var missing = new Baseline();
        missing.RunTextFallback();
        bool text = missing.textFallbackAttempts == 1 && missing.engineStartAttempts == 0 &&
            missing.fallbackExit == 37 && !Process.Last.CreateNoWindow;
        Console.WriteLine((text ? "PASS" : "FAIL") + " BASELINE missing runtime routes to the text process");
        return hasEngine && text ? 0 : 2;
    }
}
"@
    $probeSource=Join-Path $Output 'baseline.cs'
    $probeExe=Join-Path $Output 'baseline.exe'
    [IO.File]::WriteAllText($probeSource,$probe,[Text.UTF8Encoding]::new($false))
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $global:LASTEXITCODE=0
    & $compiler /nologo /warn:0 /platform:x64 ('/out:'+$probeExe) $probeSource
    if ($global:LASTEXITCODE -ne 0) { throw 'BASELINE_COMPILE' }
    $global:LASTEXITCODE=0
    & $probeExe
    if ($global:LASTEXITCODE -ne 0) { throw 'BASELINE_BRANCH_UNREACHED' }
    'FAIL TARGET: hidden engine'
    'FAIL TARGET: native recovery before host initialization'
    exit 1
}
$encoding=New-Object Text.UTF8Encoding($false)
$fixture=@'
$ErrorActionPreference='Stop'
try {
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or
        (Get-Location).Path -cne $PSScriptRoot -or !$env:BRAIN_NO_WRANGLER_LOGIN -or
        !$env:BRAIN_SETUP_TEST_ADMIN_KEY_PATH -or (Test-Path -LiteralPath $env:BRAIN_SETUP_TEST_ADMIN_KEY_PATH) -or
        !$env:BRAIN_SETUP_TEST_LAUNCHCTL -or $env:FIXTURE_AMBIENT) { exit 20 }
    [Reflection.Assembly]::LoadFrom((Join-Path $PSScriptRoot 'hidden-harness.exe')) | Out-Null
    if (![HiddenHarness]::ConsoleFacts()) { exit 21 }
    Write-Host 'OK_PS_TTY'
    if ((Read-Host 'ASK_READ_HOST') -cne 'owner') { exit 22 }
    Write-Host 'OK_READ_HOST'
    Write-Host 'ASK_LINE'
    if ([Console]::ReadLine() -cne 'installer') { exit 23 }
    Write-Host 'OK_LINE'
    $global:LASTEXITCODE=0
    & $env:FIXTURE_NODE (Join-Path $PSScriptRoot 'readline.cjs')
    if ($global:LASTEXITCODE -ne 0) { exit 24 }
    Write-Host 'ASK_KEY'
    if ([Console]::ReadKey($true).KeyChar -ne 'p') { exit 25 }
    Write-Host 'OK_KEY'
    if ((Read-Host 'ASK_LAST') -cne 'client') { exit 26 }
    Write-Host 'OK_LAST'
    exit 0
} catch { exit 29 }
'@
[IO.File]::WriteAllText((Join-Path $Output 'sequence fixture.ps1'),$fixture,$encoding)
$nodeFixture=@'
'use strict';
const { createInterface } = require('node:readline');
const { spawn } = require('node:child_process');
if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.stdin.destroyed) process.exit(31);
console.log('OK_NODE_TTY');
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl.question('ASK_NODE ', answer => {
  if (answer !== 'reviewer' || process.stdin.destroyed) process.exit(32);
  console.log('OK_NODE');
  rl.close();
  const worker = spawn(process.execPath, ['-e',
    "const f=require('node:fs');let n=0;const t=setInterval(()=>{if(f.existsSync('release')){f.writeFileSync('detached-done','finished');clearInterval(t)}else if(++n===200)process.exit(2)},50)"
  ], { detached: true, stdio: 'ignore', windowsHide: true, env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } });
  worker.on('error', () => process.exit(33));
  worker.unref();
  const chars = Buffer.from('\u00e9\u6c34');
  process.stdout.write('U_BEGIN');
  process.stdout.write(chars.subarray(0, 1));
  process.stdout.write(chars.subarray(1, 3));
  process.stdout.write(chars.subarray(3));
  process.stdout.write('U_END\n');
  process.stdout.write('UNICODE_\u00e9\u6c34_END\n');
  const burst = 'fixture '.repeat(256) + '\n';
  for (let i = 0; i < 1024; i++) {
    process.stdout.write(burst);
    process.stderr.write(burst);
  }
  process.stderr.write('OK_STDERR\n');
  process.stdout.write('OK_STDOUT\n');
});
'@
[IO.File]::WriteAllText((Join-Path $Output 'readline.cjs'),$nodeFixture,$encoding)
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HiddenHarness
{
    static int failures;
    static void Check(string name, bool pass) {
        if (!pass) failures++;
        Console.WriteLine((pass ? "PASS " : "FAIL ") + name);
    }
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
    public static bool ConsoleFacts() {
        uint mode;
        IntPtr window = GetConsoleWindow();
        return window != IntPtr.Zero && !IsWindowVisible(window) && GetConsoleMode(GetStdHandle(-10), out mode) &&
            GetConsoleMode(GetStdHandle(-11), out mode) && GetConsoleMode(GetStdHandle(-12), out mode) &&
            !Console.IsInputRedirected && !Console.IsOutputRedirected;
    }
    static HashSet<IntPtr> Visible() {
        var visible = new HashSet<IntPtr>();
        if (!EnumWindows((window, ignored) => {
            var name = new StringBuilder(64);
            if (IsWindowVisible(window) && GetClassName(window, name, name.Capacity) > 0 &&
                name.ToString() == "ConsoleWindowClass") visible.Add(window);
            return true;
        }, IntPtr.Zero)) throw new InvalidOperationException("OBSERVER_ENUM");
        return visible;
    }

    public static int Main(string[] args) {
        var words = new HashSet<string>();
        var tail = new StringBuilder();
        string[] prompts = { "ASK_READ_HOST", "ASK_LINE", "ASK_NODE", "ASK_KEY", "ASK_LAST" };
        string[] replies = { "owner\r", "installer\r", "reviewer\r", "p", "client\r" };
        string[] facts = { "OK_PS_TTY", "OK_READ_HOST", "OK_LINE", "OK_NODE_TTY", "OK_NODE", "OK_KEY", "OK_LAST",
            "OK_STDOUT", "OK_STDERR", "UNICODE_\u00e9\u6c34_END" };
        int samples = 0, newWindows = 0, answers = 0, chars = 0, pid = 0;
        var before = Visible();
        using (var stop = new ManualResetEvent(false)) {
            var observer = new Thread(() => {
                do {
                    var visible = Visible();
                    visible.ExceptWith(before);
                    newWindows += visible.Count;
                    samples++;
                } while (!stop.WaitOne(10));
            });
            observer.IsBackground = true;
            observer.Start();
            EngineSession session = null;
            try {
                session = EngineSession.Start(new EngineLaunch {
                    ScriptPath = Path.Combine(args[0], "sequence fixture.ps1"), WorkingDirectory = args[0],
                    Environment = new Dictionary<string,string> {
                        { "FIXTURE_NODE", args[1] }, { "BRAIN_NO_WRANGLER_LOGIN", "1" },
                        { "BRAIN_SETUP_TEST_ADMIN_KEY_PATH", Path.Combine(args[0], "home", "admin-key-absent") },
                        { "BRAIN_SETUP_TEST_LAUNCHCTL", Path.Combine(args[0], "home", "launchctl-denied") }
                    },
                    RegisterKit = process => pid = process.Pid,
                    ObserveTerminal = (terminal, text) => {
                        chars += text.Length;
                        tail.Append(text);
                        string value = tail.ToString();
                        foreach (string fact in facts) if (value.Contains(fact)) words.Add(fact);
                        if (answers < prompts.Length && value.Contains(prompts[answers])) {
                            Thread.Sleep(120); // Give the real console line/key reader a chance to arm.
                            terminal.SendReviewedInput(replies[answers++]);
                            tail.Clear();
                        } else if (tail.Length > 192) tail.Remove(0, tail.Length - 192);
                    }
                });
                bool drained = session.DisposeAfterDrain().Wait(25000);
                Check("child_exit_and_drain", drained && session.HasExited && session.ExitCode == 0);
                if (drained) File.WriteAllText(Path.Combine(args[0], "release"), "release");
            } catch (Exception error) {
                Check("engine_harness_" + error.GetType().Name, false);
            } finally {
                if (pid != 0 && (session == null || !session.HasExited)) {
                    try { using (var process = Process.GetProcessById(pid)) { process.Kill(); process.WaitForExit(3000); } }
                    catch (ArgumentException) { }
                }
                stop.Set();
                observer.Join();
            }
        }
        Check("independent_window_observer", samples > 5 && newWindows == 0);
        Check("answer_count_5", answers == 5);
        Check("ps51_true_tty_and_narrow_environment", words.Contains("OK_PS_TTY"));
        Check("read_host", words.Contains("OK_READ_HOST"));
        Check("console_readline", words.Contains("OK_LINE"));
        Check("node_live_stdin_stdout_stderr_tty", words.Contains("OK_NODE_TTY") && words.Contains("OK_NODE") && words.Contains("OK_LAST"));
        Check("console_readkey", words.Contains("OK_KEY"));
        string decoded = "";
        var decoder = new EngineTerminal(Stream.Null, (terminal, value) => decoded += value);
        var bytes = Encoding.UTF8.GetBytes("\u00e9\u6c34");
        foreach (byte item in bytes) decoder.Decode(new[] { item }, 1, false);
        decoder.Decode(new byte[0], 0, true);
        Check("split_utf8_and_unicode_output", decoded == "\u00e9\u6c34" && words.Contains(facts[9]));
        Check("sustained_stdout_stderr", chars > 1000000 && words.Contains("OK_STDOUT") && words.Contains("OK_STDERR"));
        string detached = Path.Combine(args[0], "detached-done");
        for (int attempt = 0; attempt < 60 && !File.Exists(detached); attempt++) Thread.Sleep(50);
        Check("detached_worker_survives_conpty_close", File.Exists(detached) && File.ReadAllText(detached) == "finished");
        return failures == 0 ? 0 : 1;
    }
}
'@
$fixtureCs=Join-Path $Output 'harness.cs'
$exe=Join-Path $Output 'hidden-harness.exe'
[IO.File]::WriteAllText($fixtureCs,$harness,$encoding)
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=0
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixtureCs @sources
if ($global:LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE' }
$env:FIXTURE_AMBIENT='role'
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$global:LASTEXITCODE=0
& $exe $Output $node
exit $global:LASTEXITCODE

