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
    internal static bool Revision(object value) { return ControlJson.Integer(value, 1, Int32.MaxValue); }
    internal static bool Hostname(object value) {
        return value is string && Regex.IsMatch((string)value, @"\A[a-z0-9][a-z0-9.-]*[a-z0-9]\z");
    }
}
public sealed class DailyFolderNativeProbe {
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
    Pending pending = null;
    object operation = null; // No active provider in these finish-only broker probes.
    string approvedHostname = "brain.example.invalid", checkedAnswer = null;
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
    public static int RunDaily() {
        var probe = new DailyFolderNativeProbe();
        var frame = probe.Finish();
        frame["daily"] = ControlJson.Obj("state", "on", "nextRun", "2030-01-02T09:00:00.000Z");
        probe.Receive(frame);
        Check(probe.projected.Count == 2 && probe.leaseChecks == 1, "daily_proof_and_capability");
        var stale = new Dictionary<string,object>(frame);
        stale["daily"] = ControlJson.Obj("state", "on", "nextRun", null); probe.Reject(stale);
        stale["daily"] = ControlJson.Obj("state", "guessed", "nextRun", null); probe.Reject(stale);
        stale["daily"] = ControlJson.Obj("state", "on", "nextRun", "not-a-time"); probe.Reject(stale);
        stale["daily"] = ControlJson.Obj("state", "attention", "nextRun", null, "extra", true); probe.Reject(stale);
        frame["daily"] = ControlJson.Obj("state", "attention", "nextRun", null);
        probe.Receive(frame);
        Check(probe.projected.Count == 3, "failed_readback_stays_honest");
        return 6;
    }
}
