// Offline child-process fixture for the production engine restart loop.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

__OWNERSHIP__
__PROGRESS__

internal sealed class ProcessIdentity {
    internal static ProcessIdentity Read(int pid, IntPtr handle) { throw new Exception("Unexpected process registration"); }
}

public sealed class EngineResumeProbe {
    private static class LogEvent {
        internal const string HandoffRetry = "HandoffRetry", EngineStartFailed = "EngineStartFailed";
    }
    private sealed class SetupAwake : IDisposable {
        internal static SetupAwake ForCurrentThread() { return new SetupAwake(); }
        public void Dispose() { }
    }
    private sealed class SetupOnboarding {
        internal string Run = "fixture";
        internal bool Approved = true;
        internal int NextSequence = 1;
        internal Dictionary<string, string> EngineEnvironment() { return new Dictionary<string, string>(); }
    }
    private sealed class Preparation {
        internal Task<bool> Started = Task.FromResult(false);
        internal string JoinName = null, ResultPath = null;
    }
    private sealed class SetupBroker {
        internal int NextPromptSequence = 9;
        internal bool Completed = false, InvalidReceipt = false, HandoffStarted = true;
    }
    private sealed class SetupStopJournal {
        internal void Stage(string stage) { }
        internal void Clear() { }
    }

    private readonly HostOwnership ownership = new HostOwnership();
    private readonly CancellationTokenSource closed = new CancellationTokenSource();
    private readonly SetupOnboarding onboarding = new SetupOnboarding();
    private readonly SetupStopJournal stopJournal = new SetupStopJournal();
    private readonly List<string> sent = new List<string>();
    private readonly Preparation runtimePreparation = null, claudePreparation = null;
    private SetupBroker broker;
    private EngineSession engine;
    private EngineOutputTail engineOutput;
    private SetupStop attemptStop = null, providerStop = null;
    private string root, mode, kit, source, local, run, finishOperation, specificStopReason, recovery;
    private Uri finishAddress;
    private int calls, finishedRetrySequence, fallbackExit;
    private bool IsDisposed = false, recovering, passkeyOpened, finishedClaudeRetry, finishedClaudeActive,
        finishChecksActive, finishClaudePending, finishGooglePending, claudeCheckFailed, claudeStatusFailed, retryApproved;

    private void Send(object message) { sent.Add((string)message.GetType().GetProperty("type").GetValue(message, null)); }
    private void SendSavedProgress() { sent.Add("saved-progress"); }
    private void Log(string code) { }
    private void Recover(string reason, bool refresh = false) { recovery = reason; }
    private Task<bool> OpenFinishedAddressAsync() { throw new Exception("Unexpected browser open"); }
    private bool RecoveryProcessesExited() { return engine != null && engine.HasOwnedProcessesExited; }
    private void ClearEngine() {
        if (!RecoveryProcessesExited()) throw new Exception("Previous job still running");
        broker = null;
        engine = null;
        engineOutput = null;
        passkeyOpened = false;
    }

    private async Task<string> RunEngineAttempt(string script, Dictionary<string, string> environment, int nextSequence)
    {
        calls++;
        if (nextSequence != (calls == 1 ? 1 : 9)) throw new Exception("Prompt generation was not advanced");
        broker = new SetupBroker();
        engineOutput = new EngineOutputTail(null, null, local);
        environment["BRAIN_SETUP_SESSION"] = source;
        environment["INSTENGINE_FIXTURE_KIT"] = kit;
        environment["INSTENGINE_FIXTURE_MODE"] = mode;
        environment["INSTENGINE_FIXTURE_RUN"] = run;
        environment["INSTENGINE_FIXTURE_ATTEMPT"] = calls.ToString();
        int pid = 0;
        engine = EngineSession.Start(new EngineLaunch {
            ScriptPath = script, WorkingDirectory = root, Environment = environment,
            CaptureTerminal = engineOutput.Append, TerminalDrained = engineOutput.Complete,
            ProcessCreated = child => pid = child
        });
        bool kill = calls == 1 || mode == "twice";
        var drain = engine.DisposeAfterDrain();
        if (kill) {
            for (int n = 0; n < 150 && !File.Exists(Path.Combine(run, "kill-" + calls)) && !engine.HasExited; n++)
                await Task.Delay(100);
            if (engine.HasExited || !File.Exists(Path.Combine(run, "kill-" + calls))) {
                engine.StopOwnedProcesses();
                string failure = Path.Combine(run, "fixture-error.txt");
                if (File.Exists(failure)) Console.WriteLine(File.ReadAllText(failure));
                throw new Exception("Passkey kill boundary not reached for " + mode + " attempt " + calls);
            }
            passkeyOpened = mode == "verified" || mode == "ambiguous";
            using (Process process = Process.GetProcessById(pid)) process.Kill();
        }
        if (await Task.WhenAny(drain, Task.Delay(15000)) != drain) {
            engine.StopOwnedProcesses();
            throw new Exception("Child failed to drain");
        }
        await drain;
        return engine.ExitCode == 0 ? null : "engine-exited";
    }

__START_ENGINE__
__CAN_RESUME__

    public static void Run(string root, string kit, string source)
    {
        const string completed = "This stage returned exit zero; live acceptance is separate.";
        foreach (string mode in new[] { "verified", "before-prompt", "ambiguous", "twice", "incomplete", "typed-stop" }) {
            string local = Path.Combine(root, mode);
            string run = Path.Combine(local, "FinancialBrainClient", "0436");
            Directory.CreateDirectory(run);
            File.WriteAllText(Path.Combine(run, "START-READY.txt"), "Preparation completed; this is not setup or release acceptance.");
            File.WriteAllText(Path.Combine(run, mode == "incomplete" ? "CREATE-STARTED.json" : "CREATE-DONE.txt"), completed);
            Environment.SetEnvironmentVariable("LOCALAPPDATA", local);
            var host = new EngineResumeProbe { root = root, mode = mode, kit = kit, source = source, local = local, run = run };
            host.ownership.Ready();
            host.StartEngine().GetAwaiter().GetResult();
            bool retried = mode != "incomplete" && mode != "typed-stop";
            bool succeeded = mode == "before-prompt" || mode == "verified";
            bool completedPasskey = File.Exists(Path.Combine(run, "PASSKEY-DONE.txt"));
            string prompts = Path.Combine(run, "prompts.txt");
            int promptCount = File.Exists(prompts) ? File.ReadAllLines(prompts).Length : 0;
            if (host.calls != (retried ? 2 : 1) || String.Join(",", host.sent) != (retried ? "engine-resuming,saved-progress" : "") ||
                host.recovery != (succeeded ? null : "engine-exited") || completedPasskey != succeeded ||
                promptCount != (succeeded || mode == "ambiguous" ? 1 : 0))
                throw new Exception("Resume or passkey proof failed for " + mode + " (attempts " + host.calls + ", prompts " +
                    promptCount + ", recovery " + host.recovery + ")");
            string[] files = Directory.GetFiles(Path.Combine(local, "FinancialBrainSetup", "logs"), "engine-*.log");
            if (files.Length != host.calls) throw new Exception("Wrong engine log count for " + mode);
            string log = String.Join("\n", Array.ConvertAll(files, File.ReadAllText));
            if (!log.Contains("Engine stage passkey") || !log.Contains("Engine exited passkey -1") ||
                !log.Contains("Engine error setup.ps1:12 ParseError") || !log.Contains("[engine output redacted]") ||
                log.Contains("fake-secret") || log.Contains("owner@example.invalid") || log.Contains("0123456789abcdef") ||
                log.Contains("FAKE_TOKEN_STDERR"))
                throw new Exception("Engine log missed exit evidence or exposed private output");
            Console.WriteLine("PASS kill at passkey " + mode + ", " + host.calls + " attempt(s), " + promptCount + " ceremony request(s)");
        }
    }
}
