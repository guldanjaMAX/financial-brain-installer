// Offline Windows only. Synthetic npx/node/wrangler tree, never a real tool.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

internal static class OrphanNpxTest
{
    private static int checks;
    private static string Exe { get { return Assembly.GetExecutingAssembly().Location; } }
    private static void Check(bool value, string name) {
        if (!value) throw new Exception(name);
        checks++; Console.WriteLine("PASS " + name);
    }
    private static void Wait(Func<bool> condition, string name, int timeout = 15000) {
        var watch = Stopwatch.StartNew();
        while (!condition()) { if (watch.ElapsedMilliseconds >= timeout) throw new Exception("TIMEOUT_" + name); Thread.Sleep(15); }
    }
    private static Process Child(string mode) {
        return Process.Start(new ProcessStartInfo(Exe, mode) { UseShellExecute = false, CreateNoWindow = true });
    }
    private static int Helper(string mode, string[] args) {
        string home = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (mode == "fetch") {
            if (args.Length != 4 || args[1] != "--yes" || args[2] != "wrangler@4.131.1" || args[3] != "--version") return 42;
            using (var child = Child("node")) {
                File.WriteAllText(Path.Combine(home,"fetch-pid"), Process.GetCurrentProcess().Id.ToString());
                while (!File.Exists(Path.Combine(home,"release"))) Thread.Sleep(15);
            }
        } else if (mode == "node") {
            using (var child = Child("wrangler")) {
                File.WriteAllText(Path.Combine(home,"node-pid"), Process.GetCurrentProcess().Id.ToString());
                while (!File.Exists(Path.Combine(home,"release"))) Thread.Sleep(15);
            }
        } else {
            File.WriteAllText(Path.Combine(home,mode+"-pid"), Process.GetCurrentProcess().Id.ToString());
            while (!File.Exists(Path.Combine(home,"release"))) Thread.Sleep(15);
        }
        return 0;
    }
    private static void Scenario(string output, string source, string mode) {
        string home = Path.Combine(output, mode);
        Directory.CreateDirectory(home);
        string npx = Path.Combine(home, "npx.cmd"), script = Path.Combine(home,"engine.ps1");
        File.WriteAllText(npx, "@echo off\r\n\"" + Exe + "\" fetch %*\r\n");
        // Invoke the real PS bridge with only command discovery and work-event I/O stubbed.
        // No npm, provider, CLI, WebView, browser or host credential discovery.
        Func<string,string> literal = value => "'" + value.Replace("'", "''") + "'";
        File.WriteAllText(script,
            "$ErrorActionPreference='Stop'\r\n" +
            "$null=[Reflection.Assembly]::LoadFrom(" + literal(Exe) + ")\r\n" +
            ". " + literal(Path.Combine(source,"visual-bridge.ps1")) + "\r\n" +
            "Assert-SetupControlLive\r\n" +
            "function Write-VisualWorkEvent { param($Id) [IO.File]::WriteAllText((Join-Path $env:LOCALAPPDATA 'bridge-reached'),$Id) }\r\n" +
            "function Get-Command { param($Name,$CommandType,$ErrorAction) [pscustomobject]@{Source=" + literal(npx) + "} }\r\n" +
            (mode == "timeout" ? "[SetupClaudeProcess]::WarmWranglerCache("+literal(npx)+",10000)\r\n" : "Initialize-VisualWranglerCache\r\n") +
            // This broker uses a fixed clock of zero, including at final status validation.
            (mode == "success" ? "Write-SetupStatus 'setup' 'verified' 'none' 0\r\n" : ""));
        EngineSession engine = null;
        int exits = 0;
        var owned = new List<Process>();
        using (var broker = new SetupBroker(new string('1',32),"offline",new string('2',64),()=>0)) {
            try {
                var limits = typeof(EngineSession).GetNestedType("JobLimits",BindingFlags.NonPublic);
                if (limits != null) Check(System.Runtime.InteropServices.Marshal.SizeOf(limits) == 144,
                    "x64-extended-job-limits-layout");
                var environment = new Dictionary<string,string> {
                    {"HOME",home},{"USERPROFILE",home},{"LOCALAPPDATA",home},{"APPDATA",home},
                    {"TEMP",home},{"TMP",home},{"BRAIN_NO_WRANGLER_LOGIN","1"},
                    {"BRAIN_SETUP_SESSION",home},{"BRAIN_SETUP_CONTROL_PIPE",broker.PipeName},
                    {"BRAIN_SETUP_CONTROL_RUN",broker.Run},{"BRAIN_SETUP_CONTROL_BUILD",broker.Build},
                    {"BRAIN_SETUP_CONTROL_CATALOG",broker.Catalog}
                };
                broker.Start();
                var launch = new EngineLaunch {
                    ScriptPath=script,WorkingDirectory=home,Environment=environment,RegisterKit=broker.RegisterKit
                };
                // Also compiles against the pinned baseline: its kill case must
                // fail because live synthetic children survive, not a missing API.
                var exitHook = typeof(EngineLaunch).GetField("ProcessExited",BindingFlags.Instance|BindingFlags.NonPublic);
                if (exitHook != null) exitHook.SetValue(launch,(Action<int>)(code=> {
                    Interlocked.Increment(ref exits); if (code != 0 && !broker.Completed) broker.Pause("engine-exited");
                }));
                engine = EngineSession.Start(launch);
                Wait(()=>File.Exists(Path.Combine(home,"wrangler-pid")),"all-owned-generations-reached");
                foreach (string name in new[] {"fetch","node","wrangler"}) {
                    Wait(()=>File.Exists(Path.Combine(home,name+"-pid")),name+"-entered");
                    owned.Add(Process.GetProcessById(Int32.Parse(File.ReadAllText(Path.Combine(home,name+"-pid")))));
                }
                Check(owned.Count == 3 && owned.TrueForAll(p=>!p.HasExited),mode+"-three-real-owned-helpers-running");
                Check(broker.HandoffStarted && broker.PauseReason == null,mode+"-real-broker-lease-active");
                if (mode != "timeout") Check(File.ReadAllText(Path.Combine(home,"bridge-reached")) == "warm-runtime",mode+"-real-prefetch-bridge-reached");
                var elapsed = Stopwatch.StartNew();
                if (mode == "kill") engine.StopAttachedProcess();
                if (mode == "normal") File.WriteAllText(Path.Combine(home,"release"),"release");
                if (mode == "success") {
                    // Hold the broker before the engine sends its final status.
                    // A clean exit must not revoke that still-buffered success.
                    object gate = typeof(SetupBroker).GetField("gate",BindingFlags.Instance|BindingFlags.NonPublic).GetValue(broker);
                    lock (gate) {
                        File.WriteAllText(Path.Combine(home,"release"),"release");
                        Wait(()=>engine.HasDrained,"clean-exit-before-buffered-success-is-read");
                        Check(!broker.Completed,"final-status-consumption-gate-reached");
                    }
                }
                Wait(()=>engine.HasExited && owned.TrueForAll(p=>p.HasExited),mode+"-tree-stops");
                Wait(()=>engine.HasOwnedProcessesExited,mode+"-outer-job-exit-proof");
                Check(elapsed.ElapsedMilliseconds < 15000,mode+"-owned-tree-stopped-within-15s");
                Wait(()=>Volatile.Read(ref exits) == 1 && (mode == "success" ? broker.Completed : broker.PauseReason != null),
                    mode+"-engine-exit-notifies-broker");
                if (mode == "success") Check(broker.Completed && broker.PauseReason == null,"buffered-success-stays-complete");
                else Check(typeof(SetupBroker).GetField("active",BindingFlags.Instance|BindingFlags.NonPublic).GetValue(broker) == null,
                    mode+"-real-broker-lease-released");
                Wait(()=>engine.HasDrained,mode+"-terminal-drained");
                Check(!engine.HasLiveOwnedProcesses,mode+"-no-owned-helper-remains");
            } finally {
                File.WriteAllText(Path.Combine(home,"release"),"release");
                if (engine != null) { engine.StopAttachedProcess(); engine.DisposeAfterDrain().Wait(10000); }
                foreach (var process in owned) process.Dispose();
            }
        }
    }
    private static int Main(string[] args) {
        if (args.Length < 2) return Helper(args[0], args);
        if (args[0] == "fetch") return Helper(args[0],args);
        string output=args[0], source=args[1];
        // The independent process is held by its exact handle; it is never a job member.
        using (var independent = Child("independent")) {
            try {
                Wait(()=>File.Exists(Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"),"independent-pid")),"unrelated-process-entered");
                foreach (string mode in new[] {"kill","normal","timeout","success"}) {
                    Scenario(output,source,mode);
                    Check(!independent.HasExited,mode+"-unrelated-process-survives");
                }
                Console.WriteLine("PASS "+checks+"/"+checks+" native orphan checks; no external actions"); return 0;
            } catch (Exception error) { Console.WriteLine("FAIL "+error.GetBaseException().Message); return 1; }
            finally { File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"),"release"),"release"); independent.WaitForExit(5000); }
        }
    }
}
