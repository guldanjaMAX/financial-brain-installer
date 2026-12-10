// Offline adapters around the exact production broker and stop-signal methods.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
/* CONTROL_JSON */
static class SetupCatalogue {
    internal static bool Revision(object value) { return ControlJson.Integer(value, 1, Int32.MaxValue); }
    internal static bool Hostname(object value) {
        return value is string && Regex.IsMatch((string)value, @"\A[a-z0-9][a-z0-9.-]*[a-z0-9]\z");
    }
}
public sealed class FinishRefreshNativeProbe {
    sealed class Producer { internal string Role = "cli"; }
    sealed class Lease { internal Producer Producer = new Producer(); }
    sealed class Request {
        internal string Key = "answer.check";
        internal Dictionary<string,object> Frame = new Dictionary<string,object>();
        internal Dictionary<string,object> Context = new Dictionary<string,object>();
    }
    sealed class Pending { internal Request Request = new Request(); }
    readonly object gate = new object();
    readonly string Run = new string('1', 32);
    readonly List<Dictionary<string,object>> projected = new List<Dictionary<string,object>>();
    readonly Lease owner = new Lease();
    Pending pending;
    object operation = null; // No active provider in these finish-only broker probes.
    string approvedHostname = "brain.example.invalid", checkedAnswer;
    internal bool answerPresented;
    bool checkedSource;
    string installationOperation, installationHostname, installationAnswer;
    int leaseChecks;
    void RequireLease(Dictionary<string,object> frame, Lease actual) {
        leaseChecks++;
        ControlJson.Require(actual == owner && Object.Equals(frame["run"], Run), "FIXTURE_LEASE");
    }
    void Project(Dictionary<string,object> frame) { projected.Add(frame); }
/* PROJECT_JOURNEY */
    Dictionary<string,object> Finish() {
        return ControlJson.Obj("type", "installation-finish", "run", Run, "hostname", approvedHostname,
            "operation", new string('2',32), "files", "loading", "connection", "verified", "answerReceipt", null,
            "google", "pending", "checks", "checking", "fileCount", null);
    }
    void Receive(Dictionary<string,object> payload) {
        ProjectJourney(ControlJson.Obj("v", 2, "type", "journey-presentation", "run", Run,
            "lease", new string('8',32), "payload", payload), owner);
    }
    static void Check(bool value, string code) { if (!value) throw new Exception("FINISH_NATIVE_" + code); }
    void Reject(Dictionary<string,object> frame) {
        int before = projected.Count, reached = leaseChecks;
        bool rejected = false;
        try { Receive(frame); } catch (InvalidDataException) { rejected = true; }
        Check(rejected && leaseChecks == reached + 1 && projected.Count == before, "negative_decision_reached");
    }
    public static int RunBroker() {
        var probe = new FinishRefreshNativeProbe();
        var frame = probe.Finish();
        probe.Receive(frame);
        Check(probe.projected.Count == 2 && Object.Equals(probe.projected[0]["type"], "operations"), "initial_capability");
        frame = probe.Finish(); frame["files"] = "indexed"; frame["fileCount"] = 2;
        probe.Receive(frame);
        Check(probe.projected.Count == 3 && Object.Equals(probe.projected[2]["fileCount"], 2), "update_without_operations_replay");
        frame["checks"] = "done"; frame["answerReceipt"] = new string('3',32);
        probe.Reject(frame); // Genuine projection reached, but no owner approval.
        probe.checkedAnswer = new string('3',32);
        probe.Receive(frame);
        Check(probe.projected.Count == 4, "checked_answer_updates");
        var stale = new Dictionary<string,object>(frame); stale["operation"] = new string('4',32); probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale["hostname"] = "other.example.invalid"; probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale["answerReceipt"] = null; stale["checks"] = "timeout"; probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale["fileCount"] = -1; probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale["files"] = "loading"; probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale["checks"] = "success-guessed"; probe.Reject(stale);
        stale = new Dictionary<string,object>(frame); stale.Remove("fileCount"); probe.Reject(stale);
        probe.pending = new Pending(); probe.Reject(frame); probe.pending = null;
        var legacy = new FinishRefreshNativeProbe();
        frame = legacy.Finish(); frame.Remove("checks"); frame.Remove("fileCount"); legacy.Receive(frame);
        Check(legacy.projected.Count == 2, "legacy_receipt_remains_valid");
        return 13;
    }
}
public sealed class FinishStopNativeProbe {
    string root, finishOperation;
    bool finishChecksActive;
    object visiblePrompt, visibleOperation;
    Uri finishAddress = new Uri("https://brain.example.invalid/");
    bool reconnectOpening, IsDisposed = false, recovering = false, finishedClaudeActive = false, bankSaving = false;
    bool finishClaudePending = true, finishGooglePending = true, finishedClaudeRetry = false;
    int fallbackExit = 0;
    readonly CancellationTokenSource closed = new CancellationTokenSource();
    Task engineCycle;
    sealed class Broker { internal bool Completed = true; }
    sealed class SetupBankKeys {
        internal string Daily { get; private set; }
        internal static SetupBankKeys RepairDaily(string root, string host, CancellationToken token) {
            throw new Exception("UNEXPECTED_SCHEDULER_REPAIR");
        }
    }
    Broker broker = new Broker();
    readonly List<object> messages = new List<object>();
    void Send(object message) { messages.Add(message); }
    Task StartEngine(string provider, string operation) { throw new Exception("UNEXPECTED_ENGINE_START"); }
/* STOP_CHECKS */
/* CAN_RECONNECT */
/* REOPEN_CONNECTION */
    static void Check(bool value, string code) { if (!value) throw new Exception("FINISH_STOP_" + code); }
    public static void CheckRefreshDuringOwnedPrompt(string directory) {
        var probe = new FinishStopNativeProbe { root = directory, finishOperation = new string('2',32),
            finishChecksActive = true, visiblePrompt = new object(), engineCycle = new TaskCompletionSource<bool>().Task };
        var result = probe.ReopenConnection(probe.finishOperation, "refresh");
        Check(result.Status == TaskStatus.RanToCompletion && probe.messages.Count == 1, "refresh_wedged_waiting_for_prompt");
        var message = probe.messages[0];
        var type = message.GetType();
        Check(Object.Equals(type.GetProperty("type").GetValue(message, null), "finish-reconnect-unavailable") &&
            Object.Equals(type.GetProperty("operation").GetValue(message, null), probe.finishOperation) &&
            Object.Equals(type.GetProperty("provider").GetValue(message, null), "refresh"), "refresh_denial_correlation");
        Check(probe.finishChecksActive && probe.visiblePrompt != null && !probe.reconnectOpening, "answer_review_still_owned");
    }
    public static int Run(string directory) {
        var probe = new FinishStopNativeProbe { root = directory, finishOperation = new string('2',32) };
        string file = Path.Combine(directory, "finish-checks-stop.txt");
        Check(!probe.RequestFinishCheckStop() && !File.Exists(file), "inactive_reached");
        probe.finishChecksActive = true; probe.visiblePrompt = new object();
        Check(!probe.RequestFinishCheckStop() && !File.Exists(file), "review_remains_owned");
        probe.visiblePrompt = null; probe.visibleOperation = new object();
        Check(!probe.RequestFinishCheckStop() && !File.Exists(file), "provider_remains_owned");
        probe.visibleOperation = null;
        Check(probe.RequestFinishCheckStop() && !probe.finishChecksActive &&
            File.ReadAllText(file) == probe.finishOperation && new FileInfo(file).Length == 32, "current_operation_signal");
        Check(!probe.RequestFinishCheckStop(), "no_duplicate_signal");
        return 5;
    }
}
