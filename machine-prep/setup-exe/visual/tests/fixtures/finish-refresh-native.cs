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
/* CONTROL_JSON */
static class SetupCatalogue {
    internal static bool Hostname(object value) {
        return value is string && Regex.IsMatch((string)value, @"\A[a-z0-9][a-z0-9.-]*[a-z0-9]\z");
    }
    internal static bool Revision(object value) { return ControlJson.Integer(value, 1, 9007199254740991L); }
}
public sealed class FinishRefreshNativeProbe {
    sealed class Producer { internal string Role = "cli"; }
    sealed class Lease {
        internal Producer Producer = new Producer();
        internal string UpdateHostname, UpdateDaily;
    }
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
    object operation = null;
    string approvedHostname = "brain.example.invalid", checkedAnswer;
    bool answerPresented, checkedSource;
    bool requireUpdateProof;
    string resolvedUpdateVersion;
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
        Check(probe.projected.Count == 2 && Object.Equals(probe.projected[0]["type"], "operations") &&
            !probe.answerPresented, "initial_capability");
        frame = probe.Finish(); frame["files"] = "indexed"; frame["fileCount"] = 2;
        frame["noteUnconfirmed"] = true;
        probe.Receive(frame);
        Check(probe.projected.Count == 3 && Object.Equals(probe.projected[2]["fileCount"], 2), "update_without_operations_replay");
        Check(Object.Equals(probe.projected[2]["noteUnconfirmed"], true), "missing_note_reaches_owner");
        var invalidNote = new Dictionary<string,object>(frame); invalidNote["noteUnconfirmed"] = "true"; probe.Reject(invalidNote);
        frame["checks"] = "done"; frame["answerReceipt"] = new string('3',32);
        probe.checkedAnswer = new string('3',32);
        probe.Reject(frame); // An unconfirmed note and a checked answer cannot coexist.
        frame.Remove("noteUnconfirmed");
        probe.checkedAnswer = null;
        var background = new Dictionary<string,object>(frame);
        background["checks"] = "background"; background["answerReceipt"] = null;
        probe.Receive(background);
        Check(Object.Equals(probe.projected.Last()["checks"], "background"), "late_review_pending");
        background["noteUnconfirmed"] = true; probe.Reject(background);
        probe.Reject(frame); // Genuine projection reached, but no owner approval.
        probe.checkedAnswer = new string('3',32);
        probe.Receive(frame);
        Check(probe.projected.Count == 5, "checked_answer_updates");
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
        return 18;
    }
    public static int RunRouteA() {
        var probe = new FinishRefreshNativeProbe { requireUpdateProof = true };
        var proof = ControlJson.Obj("type", "setup-update-proof", "run", probe.Run,
            "hostname", probe.approvedHostname, "version", "0.4.47", "status", "verified",
            "connection", "verified", "daily", "absent");
        probe.Reject(probe.Finish());
        probe.Reject(proof);
        probe.resolvedUpdateVersion = "0.4.48";
        probe.Reject(proof);
        proof["version"] = probe.resolvedUpdateVersion;
        probe.Receive(proof);
        Check(probe.projected.Count == 0, "update_proof_does_not_publish_finish");
        probe.Receive(probe.Finish());
        Check(probe.projected.Count == 2, "current_runtime_and_journey_publish_finish");
        probe.owner.UpdateHostname = null;
        probe.owner.UpdateDaily = null;
        probe.Reject(probe.Finish());
        return 6;
    }
}
public sealed class FinishStopNativeProbe {
    string root, finishOperation;
    bool finishChecksActive;
    object visiblePrompt, visibleOperation;
/* STOP_CHECKS */
    static void Check(bool value, string code) { if (!value) throw new Exception("FINISH_STOP_" + code); }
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
