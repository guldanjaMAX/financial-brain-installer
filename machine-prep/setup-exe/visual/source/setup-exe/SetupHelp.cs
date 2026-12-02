using System;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Principal;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class SetupFacts
{
    internal static bool Checkpoint(object value) {
        return Is(value, "fresh", "safe-continuation", "finished", "incomplete-remote-write", "incompatible", "unknown");
    }
    internal static bool Stage(object value) {
        return Is(value, "launcher", "welcome", "prepare", "choices", "cloudflare", "create", "first-files", "passkey",
            "model", "google", "connection", "sources", "first-answer", "finish", "recovery", "claude", "doctor", "tools");
    }
    internal static bool Reason(object value) {
        return Is(value, "none", "startup-timeout", "runtime-missing", "sdk-load-failed", "normal-user-required", "malformed-message",
            "preflight-failed", "control-lost", "active-close", "engine-exited", "engine-start-failed", "resume-unknown",
            "provider-cancelled", "provider-expired", "provider-failed", "help-requested", "certificate-requested",
            "claude-checkup-failed", "claude-sign-in-failed", "setup-interrupted", "progress-invalid", "progress-io",
            "bundle-invalid", "control-timeout", "first-files-timeout", "owner-paused", "tools-timeout",
            "reopen", "previous-brain", "installed-brain", "installed-manifest-missing", "installed-manifest-unsafe",
            "browser-dispatch-failed", "network", "offline");
    }
    internal static bool Is(object value, params string[] values) {
        return value is string && values.Contains((string)value, StringComparer.Ordinal);
    }
    internal static int OsBuild {
        get {
            var version = new VersionInfo { Size = Marshal.SizeOf(typeof(VersionInfo)) };
            return RtlGetVersion(ref version) == 0 ? version.Build : Environment.OSVersion.Version.Build;
        }
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct VersionInfo
    {
        public int Size, Major, Minor, Build, Platform;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    }
    [DllImport("ntdll.dll")] private static extern int RtlGetVersion(ref VersionInfo version);
}

// These are checks, not terminal text. Each check has exactly one result and next action.
internal sealed class SetupStop
{
    private static readonly Dictionary<string, string> Checks = new Dictionary<string, string>(StringComparer.Ordinal) {
        { "normal-user", "failed reopen-as-standard-user" },
        { "webview-runtime", "failed repair-webview" },
        { "webview-sdk", "failed verify-setup-package" },
        { "bundle-integrity", "failed verify-setup-package" },
        { "window-ready", "timed-out reopen-setup" },
        { "webview-process", "failed reopen-setup" },
        { "engine-preflight", "failed verify-setup-package" },
        { "windows-platform", "failed check-windows-version" },
        { "node-missing", "failed check-node-installation" },
        { "node-runtime", "failed check-node-installation" },
        { "install-drive", "failed check-install-drive-space" },
        { "git-runtime", "failed check-git-installation" },
        { "claude-runtime", "failed check-claude-installation" },
        { "claude-auth", "failed check-claude-sign-in" },
        { "claude-doctor", "failed check-claude-doctor" },
        { "claude-doctor-terminal", "failed check-setup-terminal" },
        { "claude-doctor-timeout", "timed-out check-claude-doctor" },
        { "claude-auth-timeout", "timed-out check-claude-sign-in" },
        { "tools-options", "failed verify-setup-package" },
        { "tools-launch", "failed check-tools-launch" },
        { "tools-timeout", "timed-out check-local-tools" },
        { "tools-receipt", "failed check-bootstrap-receipt" },
        { "bootstrap-status-write", "failed check-bootstrap-folder-access" },
        { "wrangler", "failed check-wrangler-installation" },
        { "dpapi-runtime-discovery", "failed check-windows-profile" },
        { "dpapi", "failed check-windows-credential-protection" },
        { "technician-skill", "failed check-skill-folder-access" },
        { "manifest", "failed review-install-record" },
        { "installed-brain", "failed review-install-record" },
        { "installed-manifest-missing", "failed review-install-record" },
        { "installed-manifest-unsafe", "failed review-install-record" },
        { "browser-dispatch", "failed retry-provider-check" },
        { "network", "interrupted check-connection" },
        { "preflight", "failed review-machine-prerequisites" },
        { "engine-launch", "failed check-engine-launch" },
        { "engine-exit", "failed review-engine-exit" },
        { "broker-lease", "interrupted check-setup-helper" },
        { "broker-startup", "timed-out check-setup-helper" },
        { "window-close", "cancelled reopen-setup" },
        { "setup-interrupted", "interrupted review-saved-progress" },
        { "provider-cancelled", "cancelled retry-provider-check" },
        { "provider-expired", "timed-out retry-provider-check" },
        { "provider-failed", "failed retry-provider-check" },
        { "owner-approval", "cancelled review-setup-choice" },
        { "creation-readback", "unverified review-created-resources" },
        { "saved-checkpoint", "unverified review-saved-progress" },
        { "checkpoint-write", "failed check-checkpoint-folder-access" },
        { "google-local-copy", "failed review-google-client-file" },
        { "passkey-proof", "unverified check-passkey-proof" },
        { "model-proof", "unverified check-model-configuration" },
        { "connection-proof", "unverified check-assistant-connection" },
        { "google-proof", "unverified check-google-connection" },
        { "journey-proof", "unverified check-setup-completion" },
        { "first-files-timeout", "timed-out check-first-files-progress" },
        { "product-operation", "failed review-product-operation" },
        { "receipt-shape", "failed verify-operation-receipt" },
        { "control-message", "failed verify-setup-message" },
        { "local-io", "failed check-local-file-access" },
        { "help-note-write", "failed check-local-folder-access" },
        { "check-unavailable", "unknown review-with-installer" }
    };
    private static readonly Regex Frame = new Regex(
        @"\AEngine stop ([a-z-]{1,24}) ([a-z0-9-]{1,40}) (-|(?:-?[0-9]{1,10}))\z",
        RegexOptions.CultureInvariant);

    internal readonly string Step, Result, Check, NextAction;
    internal readonly int? ExitCode;

    private SetupStop(string step, string check, string result, string nextAction, int? exitCode)
    {
        Step = step; Check = check; Result = result; NextAction = nextAction; ExitCode = exitCode;
    }

    internal static SetupStop Create(string step, string check, int? exitCode = null)
    {
        string values;
        if (!SetupFacts.Stage(step) || !Checks.TryGetValue(check ?? "", out values)) return null;
        string[] parts = values.Split(' ');
        return new SetupStop(step, check, parts[0], parts[1], exitCode);
    }

    internal string Line {
        get { return "Engine stop " + Step + " " + Check + " " +
            (ExitCode.HasValue ? ExitCode.Value.ToString(CultureInfo.InvariantCulture) : "-"); }
    }
    internal string Note {
        get { return "Step " + Step + ". Result " + Result + ". Check " + Check + ". Next action " + NextAction + "." +
            (ExitCode.HasValue ? " Exit code " + ExitCode.Value.ToString(CultureInfo.InvariantCulture) + "." : ""); }
    }
    internal object Record {
        get { return new { step = Step, result = Result, check = Check, nextAction = NextAction, exitCode = ExitCode }; }
    }

    internal static SetupStop Parse(string line)
    {
        if (line == null || line.Length > 112) return null;
        var match = Frame.Match(line);
        if (!match.Success) return null;
        string number = match.Groups[3].Value;
        int exit = 0;
        if (number != "-" && !Int32.TryParse(number, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out exit)) return null;
        var stop = Create(match.Groups[1].Value, match.Groups[2].Value, number == "-" ? (int?)null : exit);
        return stop != null && stop.Line == line ? stop : null;
    }

    internal static SetupStop ForRecovery(string reason, string stage = null, int? exit = null)
    {
        switch (reason) {
            case "help-requested": return null;
            case "normal-user-required": return Create("launcher", "normal-user");
            case "runtime-missing": return Create("launcher", "webview-runtime");
            case "sdk-load-failed": return Create("launcher", "webview-sdk");
            case "bundle-invalid": return Create("launcher", "bundle-integrity");
            case "startup-timeout": return Create("launcher", "window-ready");
            case "webview-process": return Create(stage ?? "launcher", "webview-process");
            case "preflight-failed": return Create("prepare", "engine-preflight");
            case "claude-checkup-failed": return Create(stage ?? "doctor", "check-unavailable", exit);
            // A recovery exit belongs to the engine, not the Claude auth check.
            case "claude-sign-in-failed": return Create(stage ?? "claude", "claude-auth");
            case "engine-start-failed": return Create(stage ?? "prepare", "engine-launch");
            case "engine-exited": return Create(stage ?? "launcher", "engine-exit", exit);
            case "control-lost": return Create(stage ?? "launcher", "broker-lease", exit);
            case "control-timeout": return Create(stage ?? "launcher", "broker-startup", exit);
            case "active-close": return Create(stage ?? "launcher", "window-close", exit);
            case "tools-timeout": return Create("tools", "tools-timeout", exit);
            case "installed-brain": return Create("prepare", "installed-brain", exit);
            case "previous-brain":
            case "installed-manifest-missing": return Create("prepare", "installed-manifest-missing", exit);
            case "installed-manifest-unsafe": return Create("prepare", "installed-manifest-unsafe", exit);
            case "browser-dispatch-failed": return Create(stage ?? "cloudflare", "browser-dispatch", exit);
            case "network":
            case "offline": return Create(stage ?? "launcher", "network", exit);
            case "reopen":
            case "setup-interrupted": return Create(stage ?? "launcher", "setup-interrupted");
            case "first-files-timeout": return Create("first-files", "first-files-timeout", exit);
            case "malformed-message": return Create(stage ?? "launcher", "control-message", exit);
            case "progress-invalid": return Create(stage ?? "launcher", "receipt-shape", exit);
            case "progress-io": return Create(stage ?? "launcher", "local-io", exit);
            case "provider-cancelled": return Create(stage ?? "claude", "provider-cancelled");
            case "provider-expired": return Create(stage ?? "claude", "provider-expired");
            case "provider-failed": return Create(stage ?? "claude", "provider-failed");
            default: return Create(stage ?? "launcher", "check-unavailable", exit);
        }
    }
}

// One bounded record in the per-user Setup directory. A closed or completed run
// removes it. An abruptly terminated host leaves the last flushed work boundary.
internal sealed class SetupStopJournal
{
    private readonly object gate = new object();
    private readonly object queue = new object();
    private Task pendingWrite = Task.FromResult(true);
    private readonly string local, artifact;
    private string current;
    private volatile bool failed;
    private bool sealedStop;
    internal bool Failed { get { return failed; } }

    internal SetupStopJournal(string local, Guid artifact)
    {
        this.local = local; this.artifact = artifact.ToString("N");
    }

    private string PathForNote(bool create)
    {
        if (String.IsNullOrEmpty(local) || !Path.IsPathRooted(local)) throw new IOException("STOP_NOTE_ROOT");
        var directory = Path.Combine(local, "FinancialBrainSetup");
        if ((File.GetAttributes(local) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
        if (create) Directory.CreateDirectory(directory);
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
        return Path.Combine(directory, "interrupted-setup-v1.txt");
    }

    internal SetupStop Previous()
    {
        lock (gate) {
            try {
                string path = PathForNote(false);
                if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                    throw new InvalidDataException("STOP_NOTE_SHAPE");
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var reader = new StreamReader(stream, new UTF8Encoding(false, true))) {
                    if (stream.Length > 160 || reader.ReadLine() != artifact) throw new InvalidDataException("STOP_NOTE_SHAPE");
                    var stop = SetupStop.Parse(reader.ReadLine());
                    if (stop == null || reader.Read() != -1) throw new InvalidDataException("STOP_NOTE_SHAPE");
                    return stop;
                }
            } catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
            catch (InvalidDataException) { return SetupStop.Create("launcher", "saved-checkpoint"); }
            catch (DecoderFallbackException) { return SetupStop.Create("launcher", "saved-checkpoint"); }
            catch (IOException) { failed = true; return SetupStop.Create("launcher", "help-note-write"); }
            catch (UnauthorizedAccessException) { failed = true; return SetupStop.Create("launcher", "help-note-write"); }
        }
    }

    // Stage markers arrive on the UI and ConPTY drain threads. Queue their disk writes in order.
    internal void Stage(string step)
    {
        var stop = SetupStop.Create(step, "setup-interrupted");
        if (stop != null) QueueWrite(() => Write(stop, false));
    }

    internal void Stop(SetupStop stop)
    {
        if (stop != null) QueueWrite(() => Write(stop, true)).GetAwaiter().GetResult();
    }

    private Task QueueWrite(Action write)
    {
        lock (queue) return pendingWrite = pendingWrite.ContinueWith(_ => write(), CancellationToken.None,
            TaskContinuationOptions.None, TaskScheduler.Default);
    }

    private void Write(SetupStop stop, bool final)
    {
        if (stop == null) return;
        lock (gate) {
            if ((sealedStop && !final) || current == stop.Line) return;
            sealedStop = final;
            string temporary = null;
            try {
                string path = PathForNote(true);
                temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                    4096, FileOptions.WriteThrough)) {
                    byte[] bytes = Encoding.UTF8.GetBytes(artifact + "\n" + stop.Line + "\n");
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                if (File.Exists(path)) {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
                    File.Replace(temporary, path, null);
                } else File.Move(temporary, path);
                current = stop.Line;
            } catch (IOException) { failed = true; }
            catch (UnauthorizedAccessException) { failed = true; }
            finally {
                if (temporary != null) {
                    try { File.Delete(temporary); }
                    catch (IOException) { failed = true; }
                    catch (UnauthorizedAccessException) { failed = true; }
                }
            }
        }
    }

    internal void Clear()
    {
        QueueWrite(ClearRecord).GetAwaiter().GetResult();
    }

    private void ClearRecord()
    {
        lock (gate) {
            try { File.Delete(PathForNote(false)); }
            catch (DirectoryNotFoundException) { }
            catch (IOException) { failed = true; }
            catch (UnauthorizedAccessException) { failed = true; }
            current = null;
            sealedStop = false;
        }
    }
}

// This journal accepts fixed events only. It never receives child output, exceptions,
// paths, environment variables, or control frames.
internal sealed class SetupLaunchLog : IDisposable
{
    internal enum Event {
        LauncherOpened, WindowOpened, WindowReady, WindowRetry, WindowLost, StartupTimeout,
        DuplicateWindow, SdkLoadFailed, RuntimeMissing, EngineStart, EngineStarted, EngineStartFailed,
        EngineExited, ControlListening, ControlGranted, ControlLost, ControlTimeout, TerminalLost,
        ProviderBindingLost, UiDispatchFailed, ProgressReadFailed, HandoffRetry, RetrySelected, RecoveryShown
    }
    private static readonly Regex Line = new Regex(
        @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z ([A-Za-z]+)\z",
        RegexOptions.CultureInvariant);
    private readonly Queue<string> recent = new Queue<string>();
    private StreamWriter file;
    private int written;

    internal SetupLaunchLog(bool preview, string common = null, string local = null)
    {
        if (!preview) return;
        common = common ?? Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        local = local ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        file = OpenPreviewLog(common, true) ?? OpenPreviewLog(local, false);
    }

    private static StreamWriter OpenPreviewLog(string root, bool shared)
    {
        if (String.IsNullOrEmpty(root)) return null;
        try {
            string product = Path.Combine(root, shared ? "FinancialBrain" : "FinancialBrainSetup");
            if (shared && !Directory.Exists(product)) return null;
            Directory.CreateDirectory(product);
            string logs = Path.Combine(product, "test-logs");
            if ((File.GetAttributes(product) & FileAttributes.ReparsePoint) != 0) return null;
            if (shared && !Directory.Exists(logs)) return null;
            Directory.CreateDirectory(logs);
            if ((File.GetAttributes(logs) & FileAttributes.ReparsePoint) != 0) return null;
            string user = Environment.UserName;
            if (String.IsNullOrWhiteSpace(user) || user == "." || user == ".." ||
                user.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || user.TrimEnd(' ', '.') != user) return null;
            string directory = Path.Combine(logs, user);
            Directory.CreateDirectory(directory);
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) return null;
            using (var identity = WindowsIdentity.GetCurrent()) {
                var owner = Directory.GetAccessControl(directory, AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier));
                if (!Equals(owner, identity.User)) return null;
            }
            string name = "launcher-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) +
                "-" + Guid.NewGuid().ToString("N") + ".log";
            return new StreamWriter(new FileStream(Path.Combine(directory, name), FileMode.CreateNew, FileAccess.Write,
                FileShare.Read), new UTF8Encoding(false)) { AutoFlush = true };
        } catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (System.Security.SecurityException) { return null; }
    }

    internal void Add(Event code)
    {
        if (!Enum.IsDefined(typeof(Event), code)) return;
        string line = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture) + " " + code;
        lock (recent) {
            if (recent.Count == 30) recent.Dequeue();
            recent.Enqueue(line);
            if (file != null && written++ < 512) {
                try { file.WriteLine(line); }
                catch (IOException) { Dispose(); }
                catch (UnauthorizedAccessException) { Dispose(); }
            }
        }
    }

    internal string[] Tail() { lock (recent) return recent.ToArray(); }
    internal static bool Valid(string line)
    {
        if (line == null || line.Length > 64) return false;
        var match = Line.Match(line);
        Event code;
        return match.Success && Enum.TryParse(match.Groups[1].Value, out code) && Enum.IsDefined(typeof(Event), code);
    }
    public void Dispose()
    {
        lock (recent) {
            if (file == null) return;
            try { file.Dispose(); }
            catch (IOException) { }
            finally { file = null; }
        }
    }
}

// ConPTY merges stdout and stderr. Retain only allowlisted diagnostics and a
// placeholder for each other line. Paths, private prompts and tokens stay out of the note.
internal sealed class EngineOutputTail
{
    private const string Redacted = "[engine output redacted]";
    private static readonly Regex Diagnostic = new Regex(
        @"\AEngine error (?:setup\.ps1|engine/setup\.ps1|start\.ps1|steps\.ps1|setup-control\.ps1|visual-bridge\.ps1|engine-observer\.ps1|unknown):[0-9]{1,5} (?:WINDOWS_REQUIRED|NUMBER_ONE_STOPPED|NUMBERED_FLOW_STOPPED|VISUAL_ENGINE_STOPPED|VISUAL_ENGINE_SOURCE_CHANGED|VISUAL_ENGINE_ANCHOR_CHANGED|VISUAL_ENGINE_PARSE_FAILED|DOWNLOAD_HASH|DOWNLOAD_SIZE|RUN_FOLDER_EXISTS|CHECKSUM_MISMATCH|SOURCE_PIN_MISMATCH|IDENTITY_MISMATCH|PACKAGE_INCOMPLETE|CHECKSUM_COUNT|CHECKSUM_FORMAT|CHECKSUM_PATH|PACKAGE_BYTES|ARCHIVE_COUNT|ARCHIVE_DETAILS|ARCHIVE_FILE_TYPE|EXTRACTION_FAILED|VERSION_MISMATCH|EARLY_SCREEN|PREFLIGHT_STOP|TOOLS_FAILED|PLAN_FAILED|SETUP_RESUME_HELP|CimAccessDenied|ParseError|PowerShellError)\z",
        RegexOptions.CultureInvariant);
    private static readonly Regex ParserId = new Regex(
        @"\A *\+ FullyQualifiedErrorId *: (?:UnexpectedToken|MissingEndCurlyBrace|TerminatorExpectedAtEndOfString) *\z",
        RegexOptions.CultureInvariant);
    private readonly Queue<string> recent = new Queue<string>();
    private readonly char[] line = new char[128];
    private enum Escape { None, Start, Csi, Osc, OscEnd }
    private Escape escape;
    private int length;
    private bool overflow;
    private readonly Action<string> observeLine, stageChanged;
    private volatile string stage;
    private volatile SetupStop stop, pending;
    internal string Stage { get { return stage; } }
    internal SetupStop Stop { get { return stop; } }
    internal SetupStop Pending { get { return pending; } }

    internal EngineOutputTail() : this(null, null) { }

    internal EngineOutputTail(Action<string> observeLine, Action<string> stageChanged)
    {
        this.observeLine = observeLine;
        this.stageChanged = stageChanged;
    }

    internal void Append(char[] text, int count)
    {
        for (int i = 0; i < count; i++) {
            char value = text[i];
            switch (escape) {
                case Escape.Start:
                    escape = value == '[' ? Escape.Csi : value == ']' ? Escape.Osc : Escape.None;
                    continue;
                case Escape.Csi:
                    if (value >= '@' && value <= '~') escape = Escape.None;
                    continue;
                case Escape.Osc:
                    if (value == '\a') escape = Escape.None;
                    else if (value == '\x1b') escape = Escape.OscEnd;
                    continue;
                case Escape.OscEnd:
                    escape = value == '\\' || value == '\a' ? Escape.None : Escape.Osc;
                    continue;
            }
            if (value == '\x1b') escape = Escape.Start;
            else if (value == '\n') EndLine();
            else if (value != '\r') {
                if (length < line.Length) line[length++] = value;
                else overflow = true;
            }
        }
    }

    private void EndLine()
    {
        if (length == 0 && !overflow) return;
        string sanitized = Redacted;
        // The Tools adapter may classify a bounded prefix, even if a private
        // locator makes that line longer than the support allowlist permits.
        if (observeLine != null) observeLine(new string(line, 0, length));
        if (!overflow) {
            string text = new string(line, 0, length);
            if (text.StartsWith("Engine stage ", StringComparison.Ordinal) && SetupFacts.Stage(text.Substring(13))) {
                stage = text.Substring(13);
                pending = null;
                if (stageChanged != null) stageChanged(stage);
                sanitized = null;
            } else if (text.StartsWith("Engine pending ", StringComparison.Ordinal) &&
                SetupStop.Parse("Engine stop " + text.Substring(15)) != null) {
                pending = SetupStop.Parse("Engine stop " + text.Substring(15));
                sanitized = null;
            } else if (SetupStop.Parse(text) != null) {
                if (stop == null) stop = SetupStop.Parse(text);
                sanitized = text;
            } else if (Diagnostic.IsMatch(text)) sanitized = text;
            else if (ParserId.IsMatch(text)) sanitized = "PowerShell parser error";
        }
        Array.Clear(line, 0, length);
        length = 0;
        overflow = false;
        if (sanitized == null) return;
        if (recent.Count == 20) recent.Dequeue();
        recent.Enqueue(sanitized);
    }

    // Read only after the drain task completes. The drain thread is the sole writer.
    internal string[] Tail()
    {
        EndLine();
        return recent.ToArray();
    }
    internal static bool Valid(string text)
    {
        return text != null && text.Length <= 128 &&
            (text == Redacted || text == "PowerShell parser error" || Diagnostic.IsMatch(text) || SetupStop.Parse(text) != null);
    }
}

internal sealed class HelpEnvelope
{
    internal const string Address = "help@financialbrain.ai";
    internal readonly string RequestId, ReplyTo, Build, Stage, ReasonCode, CheckpointClass;
    internal readonly int NoteVersion, OsBuild;
    private readonly string[] launcherLog;
    private readonly int? engineExitCode;
    private readonly string[] engineOutput;
    private readonly SetupStop stop;
    private readonly bool noteStorageFailed;
    internal HelpEnvelope(string requestId, string replyTo, string build, string stage, string reason, string checkpoint,
        int noteVersion, IEnumerable<string> launcherLog = null, int? engineExitCode = null, IEnumerable<string> engineOutput = null,
        SetupStop stop = null, bool noteStorageFailed = false)
    {
        RequestId = requestId; ReplyTo = replyTo; Build = build; ReasonCode = reason;
        CheckpointClass = checkpoint; NoteVersion = noteVersion; OsBuild = SetupFacts.OsBuild;
        this.launcherLog = (launcherLog ?? Enumerable.Empty<string>()).Where(SetupLaunchLog.Valid).Take(30).ToArray();
        this.engineExitCode = engineExitCode;
        var tail = (engineOutput ?? Enumerable.Empty<string>()).Where(EngineOutputTail.Valid).Reverse().Take(20).ToArray();
        this.stop = stop ?? tail.Select(SetupStop.Parse).LastOrDefault(value => value != null);
        Stage = this.stop == null ? stage : this.stop.Step;
        int chars = 0;
        this.engineOutput = tail.Where(line => SetupStop.Parse(line) == null)
            .TakeWhile(line => (chars += line.Length + 4) <= 1400).Reverse().ToArray();
        this.noteStorageFailed = noteStorageFailed;
    }
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly Regex Email = new Regex(
        @"\A[A-Za-z0-9](?:[A-Za-z0-9_+.-]{0,62}[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}\z",
        RegexOptions.CultureInvariant);
    private static readonly Regex Sensitive = new Regex(
        @"(?i)(https?://|bearer\s|-----BEGIN|\b(?:sk|ghp|gho|AIza|xox[baprs])[-_][A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})",
        RegexOptions.CultureInvariant);
    internal static bool IsId(string value) {
        return value != null && Regex.IsMatch(value, @"\A[a-f0-9]{32}\z", RegexOptions.CultureInvariant);
    }
    internal static bool ValidReply(string value) {
        return value != null && value.Length <= 254 && Email.IsMatch(value) && !value.Contains("..") &&
            !Sensitive.IsMatch(value) &&
            !Regex.IsMatch(value, @"\d(?:[._+-]*\d){6}") &&
            !Regex.IsMatch(value.Split('@')[0], @"password|passcode|\bPIN\b|secret|sign[ -]?in code|recovery code|authorization|bearer|credential|(?:api|admin|access|private)[ _-]?key|token",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }
    internal string Reference {
        get { return "FB-" + String.Join("-", Regex.Matches(RequestId.Substring(0, 16).ToUpperInvariant(), ".{4}").Cast<Match>().Select(match => match.Value)); }
    }
    internal string Note {
        get {
            return "Setup build " + Build + ". Windows " + OsBuild + ". Step " + Stage +
                ". Reason " + ReasonCode + ". Saved progress " + CheckpointClass + "." +
                (stop == null ? "" : Environment.NewLine + stop.Note) +
                (!noteStorageFailed || (stop != null && stop.Check == "help-note-write") ? "" :
                    Environment.NewLine + SetupStop.Create("recovery", "help-note-write").Note) +
                (launcherLog.Length == 0 ? "" : Environment.NewLine + "Launcher and broker log" +
                    Environment.NewLine + String.Join(Environment.NewLine, launcherLog)) +
                (!engineExitCode.HasValue ? "" : Environment.NewLine + "Engine exit code " +
                    engineExitCode.Value.ToString(CultureInfo.InvariantCulture) + Environment.NewLine +
                    "Engine output (last 20 stdout and stderr lines)" + Environment.NewLine +
                    (engineOutput.Length == 0 ? "(no output)" : String.Join(Environment.NewLine, engineOutput)));
        }
    }
    internal string CopyText {
        get { return "Financial Brain Setup help" + Environment.NewLine + "Reference " + Reference +
            Environment.NewLine + Note + (String.IsNullOrEmpty(ReplyTo) ? "" : Environment.NewLine + "Reply address " + ReplyTo); }
    }
    internal byte[] Encode()
    {
        if (!IsId(RequestId) || !ValidReply(ReplyTo) || Build == null || !Regex.IsMatch(Build, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z") || Sensitive.IsMatch(Build) ||
            !SetupFacts.Stage(Stage) || !SetupFacts.Reason(ReasonCode) || !SetupFacts.Checkpoint(CheckpointClass) ||
            NoteVersion != 1 || OsBuild < 17763) throw new InvalidDataException("HELP_ENVELOPE");
        var json = new JavaScriptSerializer();
        string encoded = json.Serialize(new {
            schema = 1, requestId = RequestId, replyTo = ReplyTo, build = Build,
            platform = new { os = "windows", build = OsBuild, arch = Environment.Is64BitOperatingSystem ? "x64" : "x86" },
            stage = Stage, reasonCode = ReasonCode, checkpointClass = CheckpointClass, noteVersion = NoteVersion
        });
        if (launcherLog.Length != 0 || engineExitCode.HasValue || stop != null || noteStorageFailed) {
            var extended = json.Deserialize<Dictionary<string, object>>(encoded);
            if (launcherLog.Length != 0) extended.Add("launcherLog", launcherLog);
            if (engineExitCode.HasValue) extended.Add("engineExit", new { code = engineExitCode.Value, output = engineOutput });
            if (stop != null) extended.Add("stop", stop.Record);
            if (noteStorageFailed) extended.Add("storageCheck", "help-note-write");
            encoded = json.Serialize(extended);
        }
        byte[] bytes = Utf8.GetBytes(encoded);
        if (bytes.Length > 4096) throw new InvalidDataException("HELP_ENVELOPE");
        return bytes;
    }
}

internal sealed class DeliveryReceipt
{
    internal readonly string RequestId, State, ReceiptId, AcceptedAt;
    internal DeliveryReceipt(string requestId, string state, string receiptId = null, string acceptedAt = null)
    {
        RequestId = requestId; State = state; ReceiptId = receiptId; AcceptedAt = acceptedAt;
    }
    internal string UserText {
        get {
            switch (State) {
                case "delivered": return "Sent. The team will reply to the address shown here.";
                case "accepted": case "pending": return "Delivery is unconfirmed. The note is available to copy.";
                case "cancelled": return "Send cancelled. The note is available to copy.";
                default: return "Not sent. Your help note is still here.";
            }
        }
    }
    internal static DeliveryReceipt Decode(byte[] bytes, string request)
    {
        if (bytes == null || bytes.Length > 4096) throw new InvalidDataException("HELP_RECEIPT");
        string json = new UTF8Encoding(false, true).GetString(bytes);
        // The service receipt is a flat object of fixed strings, nulls and a schema integer.
        // No escapes or free metadata are needed for these identifiers.
        const string field = "\"([A-Za-z]+)\"\\s*:\\s*(\"[0-9A-Za-z.:+_-]+\"|null|1)";
        if (!Regex.IsMatch(json, @"\A\s*\{\s*" + field + @"(?:\s*,\s*" + field + @"){4}\s*\}\s*\z"))
            throw new InvalidDataException("HELP_RECEIPT");
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (Match entry in Regex.Matches(json, field)) {
            if (values.ContainsKey(entry.Groups[1].Value)) throw new InvalidDataException("HELP_RECEIPT");
            string value = entry.Groups[2].Value;
            values.Add(entry.Groups[1].Value, value == "null" ? null : value.Trim('"'));
        }
        if (new[] { "schema", "requestId", "state", "receiptId", "acceptedAt" }.Any(name => !values.ContainsKey(name)) ||
            !Regex.IsMatch(json, "\"schema\"\\s*:\\s*1\\s*[,}]") || values["requestId"] != request ||
            !SetupFacts.Is(values["state"], "accepted", "delivered", "pending", "failed")) throw new InvalidDataException("HELP_RECEIPT");
        DateTimeOffset time;
        string id = values["receiptId"], date = values["acceptedAt"];
        if ((id != null && !HelpEnvelope.IsId(id)) ||
            (date != null && (!Regex.IsMatch(date, @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,7})?Z\z") ||
                !DateTimeOffset.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out time))) ||
            (values["state"] == "delivered" && (id == null || date == null))) throw new InvalidDataException("HELP_RECEIPT");
        return new DeliveryReceipt(request, values["state"], id, date);
    }
}

internal sealed class HelpDeliveryUnconfirmed : IOException
{
    internal HelpDeliveryUnconfirmed() : base("HELP_DELIVERY_UNCONFIRMED") { }
}

internal interface ISetupHelpTransport
{
    Task<byte[]> SendAsync(string requestId, byte[] envelope, CancellationToken cancellation);
    Task<byte[]> LookupAsync(string requestId, CancellationToken cancellation);
}

internal sealed class SetupHelp
{
    private readonly ISetupHelpTransport transport;
    private readonly SemaphoreSlim serial = new SemaphoreSlim(1, 1);
    private readonly Dictionary<string, Attempt> attempts = new Dictionary<string, Attempt>(StringComparer.Ordinal);
    private sealed class Attempt
    {
        internal byte[] Fingerprint;
        internal DeliveryReceipt Receipt;
    }
    internal SetupHelp(ISetupHelpTransport transport) { this.transport = transport; }
    internal static SetupHelp ForBuild() { return new SetupHelp(new PinnedHelpTransport()); }

    internal async Task<DeliveryReceipt> SendAsync(HelpEnvelope envelope, CancellationToken cancellation)
    {
        string request = envelope != null && HelpEnvelope.IsId(envelope.RequestId) ? envelope.RequestId : null;
        if (cancellation.IsCancellationRequested) return new DeliveryReceipt(request, "cancelled");
        byte[] payload = null;
        Attempt active = null;
        bool locked = false;
        try {
            if (envelope == null) throw new InvalidDataException("HELP_ENVELOPE");
            payload = envelope.Encode();
            if (transport == null) return new DeliveryReceipt(request, "not-sent");
            byte[] fingerprint;
            using (var hash = SHA256.Create()) fingerprint = hash.ComputeHash(payload);
            await serial.WaitAsync(cancellation).ConfigureAwait(false);
            locked = true;
            Attempt prior;
            if (attempts.TryGetValue(request, out prior)) {
                if (!prior.Fingerprint.SequenceEqual(fingerprint)) throw new InvalidDataException("HELP_REQUEST_REUSE");
                if (prior.Receipt != null && prior.Receipt.State == "delivered") return prior.Receipt;
                var lookup = await transport.LookupAsync(request, cancellation).ConfigureAwait(false);
                if (lookup != null) return prior.Receipt = DeliveryReceipt.Decode(lookup, request);
                // The help intake has no lookup. Never POST the same request after an uncertain response.
                if (prior.Receipt != null && (prior.Receipt.State == "pending" || prior.Receipt.State == "accepted"))
                    return prior.Receipt;
            } else {
                if (attempts.Count >= 32) throw new InvalidDataException("HELP_ATTEMPT_LIMIT");
                prior = new Attempt { Fingerprint = fingerprint };
                attempts.Add(request, prior);
            }
            cancellation.ThrowIfCancellationRequested();
            active = prior;
            byte[] response = await transport.SendAsync(request, payload, cancellation).ConfigureAwait(false);
            try { return prior.Receipt = DeliveryReceipt.Decode(response, request); }
            catch (InvalidDataException) { return prior.Receipt = new DeliveryReceipt(request, "pending"); }
            catch (DecoderFallbackException) { return prior.Receipt = new DeliveryReceipt(request, "pending"); }
        } catch (HelpDeliveryUnconfirmed) {
            var receipt = new DeliveryReceipt(request, "pending");
            if (active != null) active.Receipt = receipt;
            return receipt;
        } catch (OperationCanceledException) {
            return new DeliveryReceipt(request, cancellation.IsCancellationRequested ? "cancelled" : "not-sent");
        } catch (Exception) {
            return new DeliveryReceipt(request, cancellation.IsCancellationRequested ? "cancelled" : "not-sent");
        } finally {
            if (locked) serial.Release();
            if (payload != null) Array.Clear(payload, 0, payload.Length);
        }
    }
}

internal sealed class PinnedHelpTransport : ISetupHelpTransport
{
    private static readonly Uri Endpoint = new Uri("https://financialbrain.ai/api/help-intake");
    private readonly Func<Uri, byte[], CancellationToken, Task<byte[]>> post;
    internal PinnedHelpTransport(Func<Uri, byte[], CancellationToken, Task<byte[]>> post = null)
    {
        this.post = post ?? Post;
    }

    public Task<byte[]> LookupAsync(string id, CancellationToken cancellation) { return Task.FromResult<byte[]>(null); }

    public async Task<byte[]> SendAsync(string id, byte[] envelope, CancellationToken cancellation)
    {
        var json = new JavaScriptSerializer();
        var fields = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(envelope));
        object log;
        var lines = fields.TryGetValue("launcherLog", out log) ? ((System.Collections.IEnumerable)log).Cast<string>() : null;
        var note = new HelpEnvelope(id, (string)fields["replyTo"], (string)fields["build"], (string)fields["stage"],
            (string)fields["reasonCode"], (string)fields["checkpointClass"], (int)fields["noteVersion"], lines);
        var version = Regex.Match(note.Build, @"\A(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.\d{1,3})?\z");
        if (!version.Success) throw new InvalidDataException("HELP_BUILD");
        byte[] payload = Encoding.UTF8.GetBytes(json.Serialize(new {
            schema_version = 1, product_version = version.Groups[1].Value, platform = "win32",
            reference_id = note.Reference, summary = "The check did not finish. Help is still needed.",
            reply_to = note.ReplyTo, note = note.Note
        }));
        try {
            byte[] response = await post(Endpoint, payload, cancellation).ConfigureAwait(false);
            try {
                if (response == null || response.Length > 2048) throw new HelpDeliveryUnconfirmed();
                var result = json.Deserialize<Dictionary<string, object>>(ControlUtf8(response));
                object ok, reference;
                if (result == null || !result.TryGetValue("ok", out ok) || !Equals(ok, true) ||
                    !result.TryGetValue("reference_id", out reference) || !Equals(reference, note.Reference))
                    throw new HelpDeliveryUnconfirmed();
            } catch (ArgumentException) { throw new HelpDeliveryUnconfirmed(); }
            catch (InvalidOperationException) { throw new HelpDeliveryUnconfirmed(); }
            return Encoding.UTF8.GetBytes(json.Serialize(new {
                schema = 1, requestId = id, state = "delivered", receiptId = id,
                acceptedAt = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)
            }));
        } finally { Array.Clear(payload, 0, payload.Length); }
    }

    private static string ControlUtf8(byte[] bytes) { return new UTF8Encoding(false, true).GetString(bytes); }

    private static async Task<byte[]> Post(Uri uri, byte[] payload, CancellationToken cancellation)
    {
        var request = (HttpWebRequest)WebRequest.Create(uri);
        request.AllowAutoRedirect = false;
        request.UseDefaultCredentials = false;
        request.Accept = "application/json";
        request.Method = "POST";
        request.ContentType = "application/json";
        request.ContentLength = payload.Length;
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
            timeout.CancelAfter(TimeSpan.FromSeconds(12));
            using (timeout.Token.Register(request.Abort)) {
                bool posting = false;
                try {
                    using (Stream output = await request.GetRequestStreamAsync().ConfigureAwait(false)) {
                        posting = true;
                        await output.WriteAsync(payload, 0, payload.Length, timeout.Token).ConfigureAwait(false);
                    }
                    using (var response = (HttpWebResponse)await request.GetResponseAsync().ConfigureAwait(false))
                    using (Stream input = response.GetResponseStream())
                    using (var buffer = new MemoryStream()) {
                        if ((int)response.StatusCode < 200 || (int)response.StatusCode >= 300)
                            throw new InvalidDataException("HELP_HTTP");
                        if (!String.Equals((response.ContentType ?? "").Split(';')[0].Trim(), "application/json",
                            StringComparison.OrdinalIgnoreCase) || response.ContentLength > 2048)
                            throw new HelpDeliveryUnconfirmed();
                        byte[] block = new byte[1024];
                        int count;
                        while ((count = await input.ReadAsync(block, 0, block.Length, timeout.Token).ConfigureAwait(false)) != 0) {
                            if (buffer.Length + count > 2048) throw new HelpDeliveryUnconfirmed();
                            buffer.Write(block, 0, count);
                        }
                        return buffer.ToArray();
                    }
                } catch (WebException exception) {
                    using (var response = exception.Response as HttpWebResponse) {
                        if (posting && (response == null || (int)response.StatusCode >= 500))
                            throw new HelpDeliveryUnconfirmed();
                    }
                    cancellation.ThrowIfCancellationRequested();
                    throw;
                } catch (OperationCanceledException) {
                    if (posting) throw new HelpDeliveryUnconfirmed();
                    throw;
                } catch (IOException error) {
                    if (posting && !(error is HelpDeliveryUnconfirmed))
                        throw new HelpDeliveryUnconfirmed();
                    throw;
                }
            }
        }
    }
}
