// Offline harness. Production methods and HostOwnership are inserted by the PS probe.
using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
/* OWNERSHIP */
static class LogEvent {
    public const string HandoffRetry="retry", EngineStartFailed="start";
}
sealed class SetupAwake : IDisposable {
    public static SetupAwake ForCurrentThread() { return new SetupAwake(); }
    public void Dispose() { }
}
static class EngineSession { public static string SystemPowerShell = null; }
sealed class FakeOnboarding {
    public bool Approved=true;
    public string Run="fixture-run";
    public int NextSequence=1;
    public Dictionary<string,string> EngineEnvironment() { return new Dictionary<string,string>(); }
}
sealed class FakeJournal {
    public int Stages, Clears;
    public void Stage(string value) { Stages++; }
    public void Clear() { Clears++; }
}
sealed class FakeBroker {
    public int NextPromptSequence=9;
    public bool HandoffStarted=true;
    public string PauseReason;
    public void Pause(string reason) { PauseReason=reason; }
}
sealed class FakeEngine {
    public bool HasExited = false, Paused;
    public void RequestPause() { Paused=true; }
}
sealed class FakeEngineOutput { public string Stage = null; }
sealed class FakeProviders { public void Cancel() { } }
sealed class FakePreparation {
    public Task<bool> Started=Task.FromResult(false);
    public string ResultPath = null, JoinName = null;
}
public sealed class FinishClaudeHostProbe {
    string root, finishOperation="finished-operation";
    internal string specificStopReason;
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool finishClaudePending=true, finishGooglePending=true;
    bool finishedClaudeActive, finishedClaudeRetry, recovering = false, IsDisposed = false;
    bool finishChecksActive;
    internal bool retryApproved, claudeCheckFailed, claudeStatusFailed;
    int finishedRetrySequence, fallbackExit, childCalls, generalRecoveries, opens;
    readonly HostOwnership ownership=new HostOwnership();
    readonly FakeOnboarding onboarding=new FakeOnboarding();
    readonly FakeJournal stopJournal=new FakeJournal();
    readonly System.Threading.CancellationTokenSource closed=new System.Threading.CancellationTokenSource();
    FakePreparation claudePreparation = null;
    FakePreparation runtimePreparation = null;
    FakeBroker broker=new FakeBroker();
    FakeEngine engine;
    FakeEngineOutput engineOutput = null;
    FakeProviders providers=new FakeProviders();
    readonly List<string> sent=new List<string>();
    string mode;
    string expectedProvider="claude";
    void Log(string value) { }
    void Send(object message) { sent.Add((string)message.GetType().GetProperty("type").GetValue(message,null)); }
    void StopUnleasedHelper() { }
    Task<bool> OpenFinishedAddressAsync()
    {
        if (expectedProvider!="passkey") throw new Exception("CLAUDE_MUST_NOT_OPEN_BRAIN");
        opens++;
        if (mode=="browser-failed") throw new System.ComponentModel.Win32Exception("fixture browser failure");
        return Task.FromResult(true);
    }
    void ClearEngine() { broker=null;engine=null; }
    Task<bool> CanResumeEngineExit() { throw new Exception("FINISHED_ENGINE_CANNOT_RESUME_SETUP"); }
    void SendSavedProgress() { throw new Exception("UNEXPECTED_SAVED_PROGRESS"); }
    Task<string> RunEngineAttempt(string script, Dictionary<string,string> environment, int next) {
        childCalls++;
        if (environment["BRAIN_SETUP_RECONNECT"]!=expectedProvider || next < 9) throw new Exception("HOST_BINDING");
        if (mode=="before-broker") { broker=null; throw new IOException("fixture early failure"); }
        broker=new FakeBroker();engine=new FakeEngine();
        if (mode=="throw") throw new IOException("fixture failure");
        if (mode=="pause") Recover("control-lost");
        if (mode=="success" || mode=="browser-failed") return Task.FromResult<string>(null);
        return Task.FromResult("engine-exited");
    }
/* START_ENGINE */
/* OPTIONAL_RECOVER */
    public static int Run(string root) { return RunProvider(root, "claude"); }
    public static int RunGoogle(string root) { return RunProvider(root, "google"); }
    private static int RunProvider(string root, string provider) {
        int checks=0;
        foreach (string mode in new[]{"pause","throw","exit","before-broker"}) {
            var host=new FinishClaudeHostProbe();host.root=root;host.mode=mode;host.expectedProvider=provider;
            host.ownership.Ready();host.ownership.TryStart(true,true);host.ownership.Exited();
            host.StartEngine(provider,"finished-operation").GetAwaiter().GetResult();
            if (host.childCalls!=1 || host.generalRecoveries!=0 || host.recovering || host.finishedClaudeActive)
                throw new Exception("HOST_OPTIONAL_FAILURE_ESCAPED");
            checks++;
            if (host.finishOperation!="finished-operation" || host.finishAddress.Host!="brain.example.invalid" ||
                !host.finishClaudePending || !host.finishGooglePending || host.fallbackExit!=0)
                throw new Exception("HOST_FINISH_CAPABILITY_LOST");
            checks++;
            if (host.stopJournal.Stages!=0 || !host.finishedClaudeRetry || host.finishedRetrySequence!=9 ||
                String.Join(",",host.sent)!="finish-reconnect-started,finish-reconnect-unavailable")
                throw new Exception("HOST_FINISHED_WAS_INVALIDATED");
            checks++;
            if (!host.ownership.TryRestart()) throw new Exception("HOST_FINISHED_CANNOT_RETRY");
            host.ownership.Exited();checks++;
            host.mode="success";
            host.StartEngine(provider,"finished-operation").GetAwaiter().GetResult();
            if (host.childCalls!=2 || host.finishedClaudeRetry || host.finishedClaudeActive || host.generalRecoveries!=0)
                throw new Exception("HOST_RETRY_FAILED");
            checks++;
        }
        return checks;
    }
    public static int RunPasskey(string root) {
        int checks=0;
        foreach (string mode in new[]{"pause","throw","exit","before-broker","browser-failed","success"}) {
            var host=new FinishClaudeHostProbe();host.root=root;host.mode=mode;host.expectedProvider="passkey";
            host.ownership.Ready();host.ownership.TryStart(true,true);host.ownership.Exited();
            host.StartEngine("passkey","finished-operation").GetAwaiter().GetResult();
            if (host.childCalls!=1 || host.generalRecoveries!=0 || host.recovering || host.finishedClaudeActive)
                throw new Exception("HOST_PASSKEY_LIFECYCLE");
            checks++;
            if (host.finishOperation!="finished-operation" || host.finishAddress.Host!="brain.example.invalid" ||
                !host.finishClaudePending || !host.finishGooglePending || host.stopJournal.Stages!=0)
                throw new Exception("HOST_PASSKEY_FINISH_LOST");
            checks++;
            bool success=mode=="success", triedOpen=success || mode=="browser-failed";
            if (host.opens!=(triedOpen?1:0) || String.Join(",",host.sent)!=
                "finish-reconnect-started,"+(success?"finish-reconnect-complete":"finish-reconnect-unavailable"))
                throw new Exception("HOST_PASSKEY_NAVIGATION_GATE");
            checks++;
            if (host.finishedClaudeRetry==success || (!success && host.finishedRetrySequence!=9) ||
                !host.ownership.TryRestart()) throw new Exception("HOST_PASSKEY_RETRY");
            host.ownership.Exited();checks++;
        }
        return checks;
    }
}
