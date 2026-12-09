using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public sealed class InstallerToolsResult
{
    public readonly string Result, DiagnosticLine;
    internal InstallerToolsResult(string result, SetupStop stop = null)
    {
        Result = result;
        DiagnosticLine = stop == null ? null : stop.WireDiagnostic;
    }
}

// One speculative attempt per visual host. The engine joins the owned child tree,
// then takes the per-user mutex and repeats its normal executable/sign-in checks.
internal sealed class ClaudePreparation
{
    internal readonly string ResultPath;
    internal readonly string JoinName;
    internal readonly Task<bool> Started;
    private readonly EventWaitHandle joined, verified;
    private readonly TaskCompletionSource<bool> started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

    private ClaudePreparation(string root)
    {
        string attempt = Guid.NewGuid().ToString("N");
        ResultPath = Path.Combine(root, "claude-prepare-" + attempt + ".txt");
        JoinName = @"Local\FinancialBrainSetup-Claude-" + attempt;
        joined = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName);
        verified = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName + "-ready");
        Started = started.Task;
    }

    internal static ClaudePreparation Start(string root, CancellationToken cancellation, Action<string> progress)
    {
        try {
            var preparation = new ClaudePreparation(root);
            Task.Run(() => preparation.Run(root, cancellation, progress));
            return preparation;
        } catch { progress("serial"); return null; }
    }

    private async Task Run(string root, CancellationToken cancellation, Action<string> progress)
    {
        EngineSession session = null;
        string state = "serial";
        try {
            cancellation.ThrowIfCancellationRequested();
            string script = Path.Combine(root, "engine", "setup.ps1");
            var environment = new Dictionary<string, string> { { "BRAIN_SETUP_CLAUDE_PREPARE", ResultPath } };
            session = EngineSession.StartAttached(EngineSession.SystemPowerShell,
                new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-PrepareClaudeOnly" },
                new EngineLaunch { ScriptPath = script, WorkingDirectory = root, Environment = environment,
                    KillOwnedProcessesOnClose = true, RetainOwnedProcessExitProof = true });
            started.TrySetResult(true);
            using (cancellation.Register(() => session.StopOwnedProcesses())) {
                // Do not publish completion or allow a retry while any installer child remains.
                while (!session.HasOwnedProcessesExited) {
                    if (session.HasExited && session.ExitCode != 0) session.StopOwnedProcesses();
                    await Task.Delay(100).ConfigureAwait(false);
                }
                await session.DisposeAfterDrain().ConfigureAwait(false);
                if (!cancellation.IsCancellationRequested && session.ExitCode == 0 &&
                    File.Exists(ResultPath) && File.ReadAllText(ResultPath) == "ready") state = "ready";
            }
        } catch {
            // A failed launch has no early-result environment in the engine; serial behavior is unchanged.
            started.TrySetResult(false);
        }
        // Keep cleanup outside finally for the Windows framework's C# 5 compiler.
        // Failure/cancellation must join descendants before releasing the engine.
        if (session != null && !session.HasOwnedProcessesExited) {
            session.StopOwnedProcesses();
            while (!session.HasOwnedProcessesExited) await Task.Delay(100).ConfigureAwait(false);
            await session.DisposeAfterDrain().ConfigureAwait(false);
        }
        if (state == "ready") verified.Set();
        joined.Set();
        if (!cancellation.IsCancellationRequested) progress(state);
    }
}

// Same owned-job/whole-tree join as ClaudePreparation. Completion lives in named
// events held by this host, never a stale file from a previous Setup window.
internal sealed class RuntimePreparation
{
    internal readonly string JoinName;
    internal readonly Task<bool> Started;
    private readonly EventWaitHandle joined, ready, stop, node;
    private readonly TaskCompletionSource<bool> started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);

    private RuntimePreparation()
    {
        JoinName = @"Local\FinancialBrainSetup-Runtime-" + Guid.NewGuid().ToString("N");
        joined = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName);
        ready = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName + "-ready");
        stop = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName + "-stop");
        node = new EventWaitHandle(false, EventResetMode.ManualReset, JoinName + "-node");
        Started = started.Task;
    }

    internal static RuntimePreparation Start(string root, CancellationToken cancellation)
    {
        try {
            var preparation = new RuntimePreparation();
            Task.Run(() => preparation.Run(root, cancellation));
            return preparation;
        } catch { return null; }
    }

    private async Task Run(string root, CancellationToken cancellation)
    {
        EngineSession session = null;
        bool verified = false;
        try {
            cancellation.ThrowIfCancellationRequested();
            string script = Path.Combine(root, "setup.ps1");
            var environment = new Dictionary<string, string> {
                { "BRAIN_SETUP_RUNTIME_JOIN", JoinName }, { "BRAIN_SETUP_RUNTIME_ROOT", root }
            };
            session = EngineSession.StartAttached(EngineSession.SystemPowerShell,
                new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-PrepareRuntimeOnly" },
                new EngineLaunch { ScriptPath = script, WorkingDirectory = root, Environment = environment,
                    KillOwnedProcessesOnClose = true, RetainOwnedProcessExitProof = true, BelowNormalPriority = true });
            started.TrySetResult(true);
            using (cancellation.Register(() => session.StopOwnedProcesses())) {
                while (!session.HasOwnedProcessesExited) {
                    if (stop.WaitOne(0) || (session.HasExited && session.ExitCode != 0)) session.StopOwnedProcesses();
                    await Task.Delay(100).ConfigureAwait(false);
                }
                await session.DisposeAfterDrain().ConfigureAwait(false);
                verified = !cancellation.IsCancellationRequested && !stop.WaitOne(0) && session.ExitCode == 0;
            }
        } catch { started.TrySetResult(false); }
        if (session != null && !session.HasOwnedProcessesExited) {
            session.StopOwnedProcesses();
            while (!session.HasOwnedProcessesExited) await Task.Delay(100).ConfigureAwait(false);
            await session.DisposeAfterDrain().ConfigureAwait(false);
        }
        if (verified) ready.Set();
        joined.Set(); // Only an empty owned job can release the foreground.
    }
}

public static class SetupClaudeProcess
{
    // The PowerShell engine holds the only warmup job handle. If it is killed,
    // Windows stops the entire warmup tree even while the outer host is alive.
    public static bool WarmWranglerCache(string npx, int timeoutMilliseconds)
    {
        if (!Path.IsPathRooted(npx) || !File.Exists(npx) || timeoutMilliseconds < 1)
            throw new InvalidOperationException("WARMUP_SOURCE");
        // Keep retries inside the same owned job and overall deadline, including serial fallback.
        var engine = EngineSession.StartAttached(EngineSession.SystemPowerShell,
            new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
                "for ($attempt=0; $attempt -lt 3; $attempt++) { if ($attempt -gt 0) { Start-Sleep -Seconds (5 * $attempt) }; & $env:BRAIN_SETUP_WARM_NPX --yes wrangler@4.131.1 --version; if ($LASTEXITCODE -eq 0) { break } }; exit $LASTEXITCODE" },
            new EngineLaunch {
                WorkingDirectory = Environment.CurrentDirectory,
                Environment = new Dictionary<string, string> { { "BRAIN_SETUP_WARM_NPX", npx } },
                KillOwnedProcessesOnClose = true, RetainOwnedProcessExitProof = true
            });
        var deadline = Stopwatch.StartNew();
        bool timedOut = false;
        while (!engine.HasOwnedProcessesExited) {
            if (deadline.ElapsedMilliseconds >= timeoutMilliseconds || (engine.HasExited && engine.ExitCode != 0)) {
                timedOut = true;
                engine.StopOwnedProcesses();
            }
            Thread.Sleep(100);
        }
        engine.DisposeAfterDrain().GetAwaiter().GetResult();
        return !timedOut && engine.ExitCode == 0;
    }

    private static readonly object authGate = new object();
    private static readonly List<Process> authProcesses = new List<Process>();
    internal static bool AuthProcessesExited {
        get {
            // Starting a helper may be slow. The UI's bounded fallback must keep ticking.
            if (!Monitor.TryEnter(authGate)) return false;
            try {
                foreach (var process in authProcesses) {
                    try { if (!process.HasExited) return false; }
                    catch (InvalidOperationException) { return false; }
                    catch (System.ComponentModel.Win32Exception) { return false; }
                }
                return true;
            } finally { Monitor.Exit(authGate); }
        }
    }
    internal static string FindClaude()
    {
        foreach (string home in new[] { Environment.GetEnvironmentVariable("USERPROFILE"), Environment.GetEnvironmentVariable("HOME") }) {
            if (String.IsNullOrEmpty(home) || !Path.IsPathRooted(home)) continue;
            string candidate = Path.Combine(home, @".local\bin\claude.exe");
            if (File.Exists(candidate)) return candidate;
        }
        string search = Environment.GetEnvironmentVariable("PATH") + ";" +
            Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) + ";" +
            Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User);
        foreach (string entry in search.Split(';')) {
            string folder = Environment.ExpandEnvironmentVariables(entry.Trim().Trim('"'));
            if (String.IsNullOrEmpty(folder) || folder.IndexOfAny(Path.GetInvalidPathChars()) >= 0 ||
                !Path.IsPathRooted(folder)) continue;
            string candidate = Path.Combine(folder, "claude.exe");
            if (File.Exists(candidate)) return candidate;
        }
        throw new InvalidOperationException("CLAUDE_NOT_READY");
    }

    // 18t: a timed-out check is not a sign-in answer. Check once more with the longer
    // deadline; only a real exit code, or a second timeout, ends as -1.
    public static int Status(string executable)
    {
        var attempt = StatusWithDiagnostic(executable);
        if (attempt.Result == StatusTimeout) attempt = StatusWithDiagnostic(executable, StatusRetrySeconds);
        int status;
        return Int32.TryParse(attempt.Result, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out status) ? status : -1;
    }

    // Preserve the existing Status API; the visual bridge needs the launch diagnostic too.
    public static InstallerToolsResult StatusWithDiagnostic(string executable)
    {
        return StatusWithDiagnostic(executable, StatusSeconds);
    }
    // 18t (fbwin5 12-02, inferred): the first launch of a fresh claude.exe took 4.5 s or more with
    // Defender real-time scanning on, so a cold check can outlast 10 s. A deadline is reported as
    // "timeout", never as "-1" (signed out or broken), so the caller can show "Checking Claude"
    // and retry once with StatusRetrySeconds. Nothing from the helper's output is read or logged.
    public const int StatusSeconds = 10, StatusRetrySeconds = 45;
    public const string StatusTimeout = "timeout";
    public static InstallerToolsResult StatusWithDiagnostic(string executable, int seconds)
    {
        try {
            using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(seconds)))
                return new InstallerToolsResult(ReadStatus(executable, deadline.Token).GetAwaiter().GetResult().ToString(CultureInfo.InvariantCulture));
        } catch (OperationCanceledException) {
            return new InstallerToolsResult(StatusTimeout);
        } catch (Exception failure) {
            return new InstallerToolsResult("-1", SetupStop.ForBlockedTool("claude", "claude", executable, failure));
        }
    }
    public static string BlockedToolDiagnostic(string tool, string executable, Exception failure)
    {
        var stop = SetupStop.ForBlockedTool("prepare", tool, executable, failure);
        return stop == null ? null : stop.WireDiagnostic;
    }

    private static async Task<int> ReadStatus(string executable, CancellationToken cancellation)
    {
        using (var status = new AuthProcess(executable, "auth status", cancellation)) {
            while (!status.Process.HasExited) await Task.Delay(50, cancellation).ConfigureAwait(false);
            return status.Process.ExitCode;
        }
    }

    public static async Task<string> Authenticate(string executable, CancellationToken cancellation,
        int timeoutMilliseconds, int pollMilliseconds)
    {
        using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
            deadline.CancelAfter(timeoutMilliseconds);
            try {
                int initial = await ReadStatus(executable, deadline.Token).ConfigureAwait(false);
                if (initial == 0) return "verified";
                if (initial != 1) return "failed";
                using (var login = new AuthProcess(executable, "auth login", deadline.Token)) {
                    while (true) {
                        deadline.Token.ThrowIfCancellationRequested();
                        bool exited = login.Process.HasExited;
                        if (exited && login.Process.ExitCode != 0) return "failed";
                        int status = await ReadStatus(executable, deadline.Token).ConfigureAwait(false);
                        if (status != 0 && status != 1) return "failed";
                        // Only a status check begun after a clean login exit can finish this attempt.
                        if (exited && status == 0) return "verified";
                        await Task.Delay(pollMilliseconds, deadline.Token).ConfigureAwait(false);
                    }
                }
            } catch (OperationCanceledException) {
                cancellation.ThrowIfCancellationRequested();
                return "timeout";
            } catch (Exception) {
                cancellation.ThrowIfCancellationRequested();
                return "failed";
            }
        }
    }

    public static string RunTools(string node, string brain, string manifest, string workingDirectory, int timeoutMilliseconds)
    {
        return RunToolsProcess(node, brain, manifest, workingDirectory, timeoutMilliseconds, null, false, false).Result;
    }

    public static string RunInstallerTools(string node, string brain, string manifest, string workingDirectory,
        int timeoutMilliseconds, string claude, bool deferred)
    {
        return InstallerTools(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred, false).Result;
    }

    public static InstallerToolsResult RunInstallerToolsWithDiagnostic(string node, string brain, string manifest,
        string workingDirectory, int timeoutMilliseconds, string claude, bool deferred)
    {
        return InstallerTools(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred, true);
    }

    public static InstallerToolsResult RunInstallerToolsWithDiagnostic(string node, string brain, string manifest,
        string workingDirectory, int timeoutMilliseconds, string claude, bool deferred, string receiptDirectory)
    {
#if SETUP_TEST
        var receipt = new DoctorReceipt(timeoutMilliseconds, deferred);
        InstallerToolsResult result = null;
        try { return result = InstallerTools(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred, true, receipt); }
        finally { receipt.Write(receiptDirectory, result); }
#else
        return RunInstallerToolsWithDiagnostic(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred);
#endif
    }

    private static InstallerToolsResult InstallerTools(string node, string brain, string manifest, string workingDirectory,
        int timeoutMilliseconds, string claude, bool deferred, bool diagnostic, DoctorReceipt receipt = null)
    {
        if (!deferred && (String.IsNullOrEmpty(claude) || !Path.IsPathRooted(claude) ||
            !String.Equals(Path.GetFileName(claude), "claude.exe", StringComparison.OrdinalIgnoreCase)))
            return new InstallerToolsResult("claude-pending", SetupStop.Create("claude", "claude-runtime"));
        return RunToolsProcess(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred, diagnostic, receipt);
    }

    private static InstallerToolsResult RunToolsProcess(string node, string brain, string manifest, string workingDirectory,
        int timeoutMilliseconds, string claude, bool deferred, bool diagnostic, DoctorReceipt receipt = null)
    {
        if (String.IsNullOrEmpty(node) || (Path.IsPathRooted(node) && !File.Exists(node)))
            return new InstallerToolsResult("failed", SetupStop.Create("tools", "node-missing"));
        if (!Path.IsPathRooted(brain) || !Path.IsPathRooted(manifest))
            return new InstallerToolsResult("failed", SetupStop.Create("tools", "tools-launch"));
        EngineSession session = null;
        try {
            // The product still owns the machine checks and bootstrap receipt. Do not submit hidden terminal input.
            var args = new List<string> { brain, "tools", manifest, "--intent", "first_brain" };
            if (!deferred) args.Add("--require-doctor");
            var launch = new EngineLaunch { WorkingDirectory = workingDirectory };
            if (deferred || claude != null) {
                args.AddRange(new[] { "--setup-claude", deferred ? "later" : "verify" });
                if (!deferred)
                    launch.Environment = new Dictionary<string, string> { { "BRAIN_SETUP_CLAUDE_EXE", claude } };
            }
            using (var status = diagnostic ? new ToolsStatus(manifest, node, brain) : null) {
                var terminal = status == null ? null : new EngineOutputTail(status.ObserveLine, null);
                if (terminal != null) {
                    launch.CaptureTerminal = terminal.Append;
                    launch.ProcessCreated = status.BindProcess;
                }
                session = EngineSession.StartAttached(node, args, launch);
                if (receipt != null) receipt.ProcessStarted = true;
                Task drained = session.DisposeAfterDrain();
                if (!drained.Wait(timeoutMilliseconds)) {
                    if (receipt != null) receipt.TimedOut = true;
                    session.StopAttachedProcess();
                    drained.Wait(TimeSpan.FromSeconds(5));
                    bool doctor = status != null && status.DoctorStarted;
                    return new InstallerToolsResult("timeout", SetupStop.Create(doctor ? "doctor" : "tools",
                        doctor ? "claude-doctor-timeout" : "tools-timeout"));
                }
                if (receipt != null) receipt.ExitCode = session.ExitCode;
                string result = session.ExitCode == 0 ? "verified" :
                    claude != null && session.ExitCode == 42 ? "claude-pending" : "failed";
                if (status == null) return new InstallerToolsResult(result);
                terminal.Tail();
                return status.Complete(session.ExitCode, result, deferred, receipt);
            }
        } catch (Exception) {
            return new InstallerToolsResult("failed", SetupStop.Create("tools", session == null ? "tools-launch" : "check-unavailable"));
        }
    }

    // Local diagnostics only. ConPTY combines stdout/stderr before Setup can see
    // them; retain that provenance rather than inventing separate stream tails.
    // This observer never supplies a decision or publishes output to the UI.
    private sealed class DoctorReceipt
    {
        internal bool ProcessStarted, TimedOut;
        internal int? ExitCode;
        private readonly int deadline;
        private readonly bool deferred;
        private readonly DateTime started = DateTime.UtcNow;
        private readonly Stopwatch elapsed = Stopwatch.StartNew();
        private readonly List<object> failures = new List<object>();

        internal DoctorReceipt(int timeout, bool deferred)
        {
            deadline = timeout;
            this.deferred = deferred;
        }

        internal void ObserveChecks(Dictionary<string, object> checks)
        {
            foreach (string id in new[] { "node", "install_drive", "install_session", "claude", "wrangler", "dpapi", "technician_skill", "claude_doctor" }) {
                object state;
                if (checks != null && checks.TryGetValue(id, out state) &&
                    (Equals(state, "fail") || Equals(state, "failed")))
                    failures.Add(new { id, message = "failed" });
            }
        }

        internal void Write(string directory, InstallerToolsResult result)
        {
            try {
                // Reuse the engine attempt when available. A scope without one gets
                // a diagnostic-only attempt, without the storage helpers' UI stops.
                if (String.IsNullOrEmpty(directory)) {
                    string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
                    if (String.IsNullOrEmpty(local) || !Path.IsPathRooted(local)) return;
                    directory = Path.Combine(local, "FinancialBrainSetup", "attempt-" + Guid.NewGuid().ToString("N"));
                }
                if (!Path.IsPathRooted(directory)) return;
                // Never follow a linked ancestor or replace evidence through a link.
                for (var parent = new DirectoryInfo(directory); parent != null; parent = parent.Parent)
                    if (parent.Exists && (parent.Attributes & FileAttributes.ReparsePoint) != 0) return;
                Directory.CreateDirectory(directory);
                string path = Path.Combine(directory, "doctor-receipt.json");
                // Record only known labels. Paths and terminal output may contain private data.
                var args = new List<string> { "[runtime]", "tools", "[manifest]", "--intent", "first_brain" };
                if (!deferred) args.Add("--require-doctor");
                args.AddRange(new[] { "--setup-claude", deferred ? "later" : "verify" });
                var value = new Dictionary<string, object> {
                    { "schemaVersion", 1 }, { "command", new { exe = "node", args = args } },
                    { "startedAt", started.ToString("o", CultureInfo.InvariantCulture) },
                    { "endedAt", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) },
                    { "durationMs", elapsed.ElapsedMilliseconds }, { "deadlineMs", deadline },
                    { "processStarted", ProcessStarted }, { "exitCode", ExitCode }, { "timedOut", TimedOut },
                    { "result", result == null ? "unavailable" : result.Result }, { "failedChecks", failures },
                    { "versions", new { node = (string)null, wrangler = (string)null } },
                    { "streamMode", "conpty-merged" }, { "stdout", null }, { "stderr", null },
                    { "combinedOutputTail", "" }
                };
                byte[] bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(value));
                string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try {
                    using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        file.Write(bytes, 0, bytes.Length);
                    if (File.Exists(path)) {
                        if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return;
                        File.Replace(temporary, path, null);
                    } else File.Move(temporary, path);
                } finally { if (File.Exists(temporary)) File.Delete(temporary); }
            } catch { } // An unwritable receipt must retain the original stop/retry behavior.
        }
    }

    // The CLI atomically renames <status>.<child pid>.tmp to its normal receipt.
    // A previous receipt or an unrelated publisher cannot supply this decision.
    private sealed class ToolsStatus : IDisposable
    {
        private const string Name = ".financial-brain-bootstrap-status.json";
        private readonly string path, manifest, node, brain;
        private readonly FileSystemWatcher watcher;
        private readonly object gate = new object();
        private Dictionary<string, object> receipt;
        private bool published;
        private volatile int expectedPid;
        private readonly DateTime began = DateTime.UtcNow;
        private volatile bool doctorStarted;
        private bool rejectedOption, couldNotWrite, checksStarted;
        internal bool DoctorStarted { get { return doctorStarted; } }
        internal void BindProcess(int pid) { expectedPid = pid; }

        internal ToolsStatus(string manifest, string node, string brain)
        {
            this.manifest = Path.GetFullPath(manifest); this.node = Path.GetFullPath(node); this.brain = Path.GetFullPath(brain);
            string directory = Path.GetDirectoryName(this.manifest);
            path = Path.Combine(directory, Name);
            if (!Directory.Exists(directory)) return;
            watcher = new FileSystemWatcher(directory) { NotifyFilter = NotifyFilters.FileName };
            watcher.Renamed += OnPublished;
            watcher.EnableRaisingEvents = true;
        }

        private void OnPublished(object sender, RenamedEventArgs change)
        {
            int pid;
            var previous = Regex.Match(change.OldName ?? "", @"\A\.financial-brain-bootstrap-status\.json\.([0-9]{1,10})\.tmp\z");
            if (!String.Equals(change.Name, Name, StringComparison.OrdinalIgnoreCase) || !previous.Success ||
                !Int32.TryParse(previous.Groups[1].Value, out pid) || pid != expectedPid) return;
            var value = Read();
            lock (gate) {
                receipt = value;
                published = true;
                Monitor.PulseAll(gate);
            }
        }

        private Dictionary<string, object> Read()
        {
            try {
                if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0 ||
                    File.GetLastWriteTimeUtc(path) < began) return null;
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream, new UTF8Encoding(false, true))) {
                    if (stream.Length > 8192) return null;
                    return new JavaScriptSerializer { MaxJsonLength = 8192, RecursionLimit = 12 }
                        .Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                }
            } catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }

        internal void ObserveLine(string line)
        {
            string text = line.Trim();
            if (text == "Financial Brain local tools") checksStarted = true;
            if (text == "Claude Code installation doctor" && !doctorStarted) {
                doctorStarted = true;
                Console.WriteLine("Engine stage doctor");
            }
            if (Regex.IsMatch(text,
                @"\Afail +unknown option --(?:setup-claude|require-doctor|intent) for `"))
                rejectedOption = true;
            if (text.EndsWith("the bootstrap status destination is not a safe regular file", StringComparison.Ordinal) ||
                text.EndsWith("the bootstrap status directory must not pass through a linked path", StringComparison.Ordinal) ||
                text.EndsWith("the bootstrap status file did not read back exactly", StringComparison.Ordinal) ||
                (text.IndexOf(Name, StringComparison.OrdinalIgnoreCase) >= 0 &&
                    Regex.IsMatch(text, @"\AError: (?:EACCES|EPERM|ENOSPC|EISDIR): ")))
                couldNotWrite = true;
        }

        private static object Field(Dictionary<string, object> value, string name)
        {
            object result;
            return value != null && value.TryGetValue(name, out result) ? result : null;
        }
        private static Dictionary<string, object> Object(Dictionary<string, object> value, string name)
        {
            return Field(value, name) as Dictionary<string, object>;
        }
        private static bool SamePath(object value, string expected)
        {
            return value is string && String.Equals((string)value, expected, StringComparison.OrdinalIgnoreCase);
        }

        internal InstallerToolsResult Complete(int exit, string result, bool deferred, DoctorReceipt diagnostic)
        {
            if (exit != 0 && rejectedOption) return Stop("failed", "tools", "tools-options", exit);
            if (exit != 0 && (couldNotWrite || (checksStarted && Directory.Exists(path))))
                return Stop("failed", "tools", "bootstrap-status-write", exit);
            Dictionary<string, object> value = null;
            if (watcher != null && (exit == 0 || exit == 1 || exit == 42)) {
                lock (gate) {
                    if (!published) Monitor.Wait(gate, 1000);
                    value = receipt;
                }
            }
            var cli = Object(value, "cli");
            var args = Field(cli, "args") as System.Collections.IList;
            bool bound = Equals(Field(value, "schema_version"), 2) && Equals(Field(value, "command"), "bootstrap") &&
                Equals(Field(Object(value, "release"), "version"), SetupClientLayout.RuntimeVersion) &&
                Equals(Field(Object(value, "setup_intent"), "value"), "first_brain") &&
                SamePath(Field(Object(value, "manifest"), "path"), manifest) &&
                SamePath(Field(value, "status_file"), path) && SamePath(Field(cli, "command"), node) &&
                args != null && args.Count == 1 && SamePath(args[0], brain);
            if (!bound)
                return Stop("failed", doctorStarted ? "doctor" : "tools", exit == 0 ? "tools-receipt" : "check-unavailable", exit);

            var checks = Object(value, "checks");
            if (diagnostic != null) diagnostic.ObserveChecks(checks);
            string doctor = Field(checks, "claude_doctor") as string;
            if (exit == 0 && Equals(Field(checks, "node"), "ok") && Equals(Field(checks, "install_drive"), "ok") &&
                Equals(Field(checks, "install_session"), "ok") && Equals(Field(checks, "wrangler"), "ok") &&
                Equals(Field(checks, "dpapi"), "ok") && Equals(Field(checks, "dpapi_rounds"), 25) &&
                SetupFacts.Is(Field(checks, "technician_skill"), "installed", "verified") &&
                (deferred ? doctor == "deferred" : doctor == "passed" && Equals(Field(checks, "claude"), "ok")))
                return new InstallerToolsResult(result);
            if (exit == 42 && doctor == "failed" && Equals(Field(value, "issue_code"), "CLAUDE_DOCTOR_FAILED"))
                return Stop(result, "doctor", "claude-doctor", exit);
            if (exit == 42 && doctor == "requires_interactive_terminal" &&
                Equals(Field(value, "issue_code"), "CLAUDE_DOCTOR_REQUIRES_INTERACTIVE_TERMINAL"))
                return Stop(result, "doctor", "claude-doctor-terminal", exit);
            if (exit == 42 && Equals(Field(checks, "claude"), "fail"))
                return Stop(result, "claude", Equals(Field(value, "issue_code"), "CLAUDE_UNAVAILABLE") ?
                    "claude-runtime" : "claude-auth", exit);
            if (exit == 1) {
                if (Equals(Field(checks, "node"), "fail")) return Stop(result, "tools", "node-runtime", exit);
                if (Equals(Field(checks, "install_drive"), "fail")) return Stop(result, "tools", "install-drive", exit);
                if (Equals(Field(checks, "install_session"), "fail")) return Stop(result, "tools", "normal-user", exit);
                if (Equals(Field(checks, "wrangler"), "fail")) return Stop(result, "tools", "wrangler", exit);
                if (Equals(Field(checks, "dpapi"), "fail"))
                    return Stop(result, "tools", Equals(Field(value, "issue_code"), "WINDOWS_DPAPI_RUNTIME_DISCOVERY") ?
                        "dpapi-runtime-discovery" : "dpapi", exit);
                if (Equals(Field(checks, "technician_skill"), "failed")) return Stop(result, "tools", "technician-skill", exit);
            }
            return Stop("failed", doctorStarted ? "doctor" : "tools", exit == 0 ? "tools-receipt" : "check-unavailable", exit);
        }

        private static InstallerToolsResult Stop(string result, string step, string check, int exit)
        {
            return new InstallerToolsResult(result, SetupStop.Create(step, check, exit));
        }
        public void Dispose() { if (watcher != null) watcher.Dispose(); }
    }

    private sealed class AuthProcess : IDisposable
    {
        internal readonly Process Process;
        private readonly Task output, error;

        internal AuthProcess(string path, string arguments, CancellationToken cancellation)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!Path.IsPathRooted(path) || !File.Exists(path)) throw new InvalidOperationException("CLAUDE_NOT_READY");
            var info = new ProcessStartInfo(path, arguments) {
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = Path.GetDirectoryName(path),
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            info.EnvironmentVariables.Clear();
            foreach (var pair in EngineSession.NarrowEnvironment()) info.EnvironmentVariables[pair.Key] = pair.Value;
#if SETUP_TEST
            TestSetup.AddClaudeEnvironment(info.EnvironmentVariables);
#endif
            lock (authGate) {
                cancellation.ThrowIfCancellationRequested();
                Process = Process.Start(info);
                authProcesses.Add(Process);
            }
            output = Process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            error = Process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        }

        private static async void Discard(Task drain)
        {
            try { await drain.ConfigureAwait(false); } catch (IOException) { } catch (ObjectDisposedException) { }
        }

        public void Dispose()
        {
            try {
                if (!Process.HasExited) {
                    try { Process.Kill(); }
                    catch (InvalidOperationException) { }
                    if (!Process.WaitForExit(3000)) throw new InvalidOperationException("CLAUDE_CHILD_RUNNING");
                }
            } finally {
                Process.StandardInput.Dispose();
                Process.StandardOutput.Dispose();
                Process.StandardError.Dispose();
                lock (authGate) {
                    // A failed stop must retain its handle and keep retry from overlapping it.
                    if (Process.HasExited) {
                        authProcesses.Remove(Process);
                        Process.Dispose();
                    }
                }
                Discard(output);
                Discard(error);
            }
        }
    }
}

internal sealed class ClaudeBrowserSignIn
{
    private readonly object gate = new object();
    private readonly Func<CancellationToken, Task<string>> authenticate;
    private string actionId, allowedAction;
    private TaskCompletionSource<bool> action;

    internal ClaudeBrowserSignIn(Func<CancellationToken, Task<string>> start = null)
    {
        authenticate = start ?? (token => SetupClaudeProcess.Authenticate(SetupClaudeProcess.FindClaude(), token, 300000, 1500));
    }

    internal bool Act(string id, string verb)
    {
        lock (gate) return id == actionId && verb == allowedAction && action != null && action.TrySetResult(true);
    }

    private Task<bool> Present(string step, string verb, Action<string, string> publish)
    {
        lock (gate) {
            actionId = Guid.NewGuid().ToString("N");
            allowedAction = verb;
            action = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            publish(step, actionId);
            return action.Task;
        }
    }

    internal async Task<VerifiedOperationResult> Run(ProviderOperation request, Action<string, string> publish,
        CancellationToken cancellation)
    {
        var ending = Task.Delay(Timeout.Infinite, cancellation);
        try {
            while (true) {
                cancellation.ThrowIfCancellationRequested();
                string result;
                using (var attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
                    var browserClosed = Present("browser", "closed", publish);
                    Task<string> proof;
                    try { proof = authenticate(attempt.Token); }
                    catch (Exception) { proof = Task.FromResult("failed"); }
                    var next = await Task.WhenAny(proof, browserClosed, ending).ConfigureAwait(false);
                    if (next != proof) attempt.Cancel();
                    try { result = await proof.ConfigureAwait(false); }
                    catch (OperationCanceledException) { result = "closed"; }
                    cancellation.ThrowIfCancellationRequested();
                    if (next == browserClosed && result != "verified") result = "closed";
                }
                if (result == "verified") return new VerifiedOperationResult(request, "verified", "none");
                var retry = Present(result, "retry", publish);
                await Task.WhenAny(retry, ending).ConfigureAwait(false);
            }
        } finally {
            lock (gate) { allowedAction = actionId = null; action = null; }
        }
    }
}
