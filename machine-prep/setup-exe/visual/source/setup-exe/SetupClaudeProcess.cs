using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

public static class SetupClaudeProcess
{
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

    public static int Status(string executable)
    {
        try {
            using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10)))
                return ReadStatus(executable, deadline.Token).GetAwaiter().GetResult();
        } catch { return -1; }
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
        return RunToolsProcess(node, brain, manifest, workingDirectory, timeoutMilliseconds, null, false);
    }

    public static string RunInstallerTools(string node, string brain, string manifest, string workingDirectory,
        int timeoutMilliseconds, string claude, bool deferred)
    {
        if (!deferred && (String.IsNullOrEmpty(claude) || !Path.IsPathRooted(claude) ||
            !String.Equals(Path.GetFileName(claude), "claude.exe", StringComparison.OrdinalIgnoreCase)))
            return "claude-pending";
        return RunToolsProcess(node, brain, manifest, workingDirectory, timeoutMilliseconds, claude, deferred);
    }

    private static string RunToolsProcess(string node, string brain, string manifest, string workingDirectory,
        int timeoutMilliseconds, string claude, bool deferred)
    {
        if (!Path.IsPathRooted(brain) || !Path.IsPathRooted(manifest)) return "failed";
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
            var session = EngineSession.StartAttached(node, args, launch);
            Task drained = session.DisposeAfterDrain();
            if (!drained.Wait(timeoutMilliseconds)) {
                session.StopAttachedProcess();
                drained.Wait(TimeSpan.FromSeconds(5));
                return "timeout";
            }
            return session.ExitCode == 0 ? "verified" :
                claude != null && session.ExitCode == 42 ? "claude-pending" : "failed";
        } catch (Exception) { return "failed"; }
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
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(path),
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            info.EnvironmentVariables.Clear();
            foreach (var pair in EngineSession.NarrowEnvironment()) info.EnvironmentVariables[pair.Key] = pair.Value;
            Process = Process.Start(info);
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
                Process.Dispose();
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
