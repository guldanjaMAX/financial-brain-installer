using System;
using System.Collections.Generic;
using System.Globalization;
using System.Diagnostics.Eventing.Reader;
using System.Net.Sockets;
using System.Xml;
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
            "browser-dispatch-failed", "network", "offline", "proxy-settings", "proxy-auto", "proxy-auth");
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
        { "proxy-settings", "failed ask-it-about-proxy" },
        { "proxy-auto", "failed ask-it-about-proxy" },
        { "proxy-auth", "failed ask-it-about-proxy" },
        { "normal-user", "failed reopen-as-standard-user" },
        { "webview-runtime", "failed repair-webview" },
        { "webview-sdk", "failed verify-setup-package" },
        { "bundle-integrity", "failed verify-setup-package" },
        { "kit-folder", "failed check-local-kit-folder" },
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
        { "npm-cache-blocked", "failed ask-it-to-allow-npm-cache" },
        { "powershell-policy", "failed ask-it-about-powershell-policy" },
        { "cloudflare-port-in-use", "failed free-cloudflare-callback-port" },
        { "cloudflare-port-unavailable", "failed check-cloudflare-callback-port" },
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
        { "tool-blocked", "failed ask-it-to-allow-tool" },
        { "folder-blocked", "failed allow-setup-folder-write" },
        { "disk-space", "failed free-disk-space" },
        { "disk-full", "failed free-disk-space" },
        { "check-unavailable", "unknown review-with-installer" }
    };
    private static readonly Regex Frame = new Regex(
        @"\AEngine stop ([a-z-]{1,24}) ([a-z0-9-]{1,40}) (-|(?:-?[0-9]{1,10}))(?: (node|git|claude|storage) ([A-Za-z0-9+/]{1,3000}={0,2}))?\z",
        RegexOptions.CultureInvariant);

    internal readonly string Step, Result, Check, NextAction;
    internal readonly int? ExitCode;
    internal const int MaxLine = 3200;
    private string tool, toolPath;
    internal bool IsToolBlocked { get { return Check == "tool-blocked" && toolPath != null; } }
    internal string ToolName { get { return tool == "node" ? "Node.js" : tool == "git" ? "Git" : "Claude Code"; } }
    internal string ExpectedPublisher { get { return tool == "node" ? "OpenJS Foundation" : tool == "git" ? "Johannes Schindelin" : "Anthropic, PBC"; } }
    internal string ToolFacts { get { return "Tool: " + ToolName + ". Expected publisher: " + ExpectedPublisher +
        " (signature not verified by this check). Path: " + toolPath + "."; } }
    internal string ItRequest { get { return "Please review Windows app-control or antivirus rules and allow " + ToolName +
        " at \"" + toolPath + "\" for Financial Brain Setup; verify its publisher is " + ExpectedPublisher + "."; } }

    private string storageFolder, setupExe, storageEvidence;
    private int requiredGb;
    internal bool IsStorageStop { get { return storageFolder != null; } }
    internal bool IsFolderBlocked { get { return IsStorageStop && Check == "folder-blocked"; } }
    private bool DefenderConfirmed { get { return storageEvidence == "defender:1123"; } }
    internal string CallbackOwner { get; set; }
    internal static string PowerShellPath { get { return Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"); } }
    internal string StorageFolder { get { return storageFolder; } }
    internal string StorageHeadline { get {
        if (Check == "npm-cache-blocked") return "Windows blocked the npm cache";
        if (DefenderConfirmed) return "Controlled Folder Access blocked Setup";
        return IsFolderBlocked ? "Windows denied Setup access to its working folder" :
            "Your PC needs about " + requiredGb.ToString(CultureInfo.InvariantCulture) + " GB free on the drive containing " + storageFolder;
    } }
    internal string StorageAdvice { get {
        if (Check == "npm-cache-blocked")
            return "npm needs write access to " + storageFolder + " to prepare Wrangler for Cloudflare. " +
                "Ask IT to restore write access to the npm cache. Choose Try again after the change.";
        if (DefenderConfirmed)
            return "Microsoft Defender recorded event 1123 when " + setupExe + " tried to write to " + storageFolder + ". " +
                "Ask IT to review the blocked app and folder. Choose Try again after IT restores write access.";
        if (IsFolderBlocked)
            return "Setup could not write to " + storageFolder + ". Ask IT to check Controlled Folder Access and Windows folder permissions, " +
                "then choose Try again. Windows Defender event 1123 can identify a blocked app.";
        return (Check == "disk-full" ? "The drive ran out of space while Setup was working. " : "Setup needs more space to continue. ") +
            "Free space on this drive, then choose Try again. Setup will check saved progress before continuing.";
    } }
    internal string StorageItRequest { get {
        if (Check == "npm-cache-blocked")
            return "Please restore npm write access to \"" + storageFolder + "\" so Financial Brain Setup can prepare Wrangler.";
        if (DefenderConfirmed)
            return "Please review Microsoft Defender Controlled Folder Access event 1123 for \"" + setupExe +
                "\" writing to \"" + storageFolder + "\" and allow the approved app to write there.";
        return !IsFolderBlocked ? null : "Please review Controlled Folder Access and folder permissions for Financial Brain Setup at \"" +
            setupExe + "\" writing to \"" + storageFolder + "\"." +
            (storageEvidence == "-" ? "" : " Windows reported " + storageEvidence + ".");
    } }
    internal static SetupStop Storage(string step, string check, string folder, string exe, int gb, string evidence = "-")
    {
        if (!SetupFacts.Stage(step) || !SetupFacts.Is(check, "folder-blocked", "disk-space", "disk-full", "npm-cache-blocked") ||
            !SetupStorage.ValidPath(folder) || !SetupStorage.ValidPath(exe) ||
            !exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || gb < 1 || gb > 100 ||
            (evidence == "defender:1123" ? check != "folder-blocked" :
                !Regex.IsMatch(evidence ?? "", @"\A(?:-|win32:[0-9]{1,5}|hresult:[0-9A-F]{8})\z", RegexOptions.CultureInvariant))) return null;
        var values = Checks[check].Split(' ');
        return new SetupStop(step, check, values[0], values[1], null) {
            storageFolder = folder, setupExe = exe, requiredGb = gb, storageEvidence = evidence
        };
    }
    private string StorageData { get { return storageFolder + "\n" + setupExe + "\n" + requiredGb.ToString(CultureInfo.InvariantCulture) + "\n" + storageEvidence; } }

    // Call ONLY around a known executable launch. Never infer policy from terminal text,
    // an exit code, a missing executable, or an unrelated filesystem access failure.
    internal static SetupStop ForBlockedTool(string step, string tool, string path, Exception failure)
    {
        bool blocked = false;
        for (var cause = failure; cause != null; cause = cause.InnerException) {
            var native = cause as System.ComponentModel.Win32Exception;
            if (native != null && (native.NativeErrorCode == 5 || native.NativeErrorCode == 1260 ||
                native.NativeErrorCode == 577 || native.NativeErrorCode == 225 || native.NativeErrorCode == 226)) blocked = true;
        }
        return blocked ? Blocked(step, tool, path) : null;
    }
    private static SetupStop Blocked(string step, string tool, string path)
    {
        if (!SetupFacts.Stage(step) || !SetupFacts.Is(tool, "node", "git", "claude") || path == null || path.Length > 260 ||
            !Regex.IsMatch(path, @"\A[A-Za-z]:\\[^<>:""/|?*\x00-\x1f]+\z", RegexOptions.CultureInvariant) ||
            !String.Equals(Path.GetFileName(path), tool + ".exe", StringComparison.OrdinalIgnoreCase) ||
            path.Split('\\').Any(part => part == "." || part == "..")) return null;
        return new SetupStop(step, "tool-blocked", "failed", "ask-it-to-allow-tool", null) { tool = tool, toolPath = path };
    }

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
            (ExitCode.HasValue ? ExitCode.Value.ToString(CultureInfo.InvariantCulture) : "-") +
            (!IsToolBlocked ? "" : " " + tool + " " + Convert.ToBase64String(Encoding.UTF8.GetBytes(toolPath))) +
            (!IsStorageStop ? "" : " storage " + Convert.ToBase64String(Encoding.UTF8.GetBytes(StorageData))); }
    }
    // ConPTY is 132 columns wide. Keep each transport frame below 112 columns;
    // the complete canonical line is used only in memory and the local journal.
    internal string WireDiagnostic {
        get {
            if (!IsToolBlocked && !IsStorageStop) return Line;
            var frames = new StringBuilder();
            string value = Line;
            for (int offset = 0, part = 0; offset < value.Length; offset += 80, part++)
                frames.Append("Engine blocked-part ").Append(part.ToString(CultureInfo.InvariantCulture)).Append(" ")
                    .Append(value.Substring(offset, Math.Min(80, value.Length - offset))).Append('\n');
            return frames.Append("Engine blocked-end").ToString();
        }
    }
    internal string Note {
        get { return "Step " + Step + ". Result " + Result + ". Check " + Check + ". Next action " + NextAction + "." +
            (Check == "kit-folder" ? " Setup could not prepare its local setup files. Ask your installer to check the local app-data folder and verified setup package, then try again. Your Documents files were kept." : "") +
            (ExitCode.HasValue ? " Exit code " + ExitCode.Value.ToString(CultureInfo.InvariantCulture) + "." : "") +
            (!IsToolBlocked ? "" : Environment.NewLine + ToolFacts + Environment.NewLine + ItRequest) +
            (!IsStorageStop ? "" : Environment.NewLine + StorageHeadline + Environment.NewLine + StorageAdvice +
                (storageEvidence == "-" ? "" : Environment.NewLine + "Windows error " + storageEvidence + ".") +
                (StorageItRequest == null ? "" : Environment.NewLine + StorageItRequest)); }
    }
    internal object Record {
        get {
            var record = new Dictionary<string, object> { { "step", Step }, { "result", Result }, { "check", Check },
                { "nextAction", NextAction }, { "exitCode", ExitCode } };
            if (IsToolBlocked) record.Add("blockedTool", new { name = ToolName, expectedPublisher = ExpectedPublisher,
                publisherVerified = false, path = toolPath, itRequest = ItRequest });
            if (IsStorageStop) record.Add("storage", new { folder = storageFolder, setupExe, requiredGb, evidence = storageEvidence, itRequest = StorageItRequest });
            return record;
        }
    }

    internal static SetupStop Parse(string line)
    {
        if (line == null || line.Length > MaxLine) return null;
        var match = Frame.Match(line);
        if (!match.Success) return null;
        string number = match.Groups[3].Value;
        int exit = 0;
        if (number != "-" && !Int32.TryParse(number, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out exit)) return null;
        var stop = Create(match.Groups[1].Value, match.Groups[2].Value, number == "-" ? (int?)null : exit);
        if (match.Groups[4].Success) {
            if (stop == null || number != "-") return null;
            try {
                string data = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(match.Groups[5].Value));
                if (match.Groups[4].Value == "storage") {
                    string[] fields = data.Split('\n');
                    int gb;
                    if (fields.Length != 4 || !Int32.TryParse(fields[2], NumberStyles.None, CultureInfo.InvariantCulture, out gb)) return null;
                    stop = Storage(stop.Step, stop.Check, fields[0], fields[1], gb, fields[3]);
                } else {
                    if (stop.Check != "tool-blocked") return null;
                    stop = Blocked(stop.Step, match.Groups[4].Value, data);
                }
            } catch (FormatException) { return null; }
            catch (DecoderFallbackException) { return null; }
        } else if (stop != null && SetupFacts.Is(stop.Check, "tool-blocked", "folder-blocked", "disk-space", "disk-full", "npm-cache-blocked")) return null;
        return stop != null && stop.Line == line ? stop : null;
    }

    internal static SetupStop ForRecovery(string reason, string stage = null, int? exit = null)
    {
        switch (reason) {
            case "proxy-settings": return Create("prepare", "proxy-settings");
            case "proxy-auto": return Create("prepare", "proxy-auto");
            case "proxy-auth": return Create("prepare", "proxy-auth");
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

// Only explicit write boundaries call this adapter. Read failures and executable launches do not.
// Conservative integration allowances: 2 GB TEMP plus 6 GB install, additive on one volume.
// No measured peak was supplied. No package pins change.
public static class SetupStorage
{
    internal const long TempBytes = 2000000000L, InstallBytes = 6000000000L;
    internal static bool ValidPath(string path)
    {
        return path != null && path.Length <= 260 && Regex.IsMatch(path,
            @"\A[A-Za-z]:\\[^<>:""/|?*\x00-\x1f]*\z", RegexOptions.CultureInvariant) &&
            !path.Split('\\').Any(part => part == "." || part == ".." || part.EndsWith(" ") || part.EndsWith("."));
    }
    internal static long SpaceDeficit(bool sharedVolume, long tempFree, long installFree, long tempNeed, long installNeed)
    {
        long need = sharedVolume ? tempNeed + installNeed : tempNeed;
        if (tempFree < need) return need;
        return !sharedVolume && installFree < installNeed ? installNeed : 0;
    }
    internal static string WriteFailureKind(Exception failure)
    {
        bool denied = false, full = false;
        for (var cause = failure; cause != null; cause = cause.InnerException) {
            var native = cause as System.ComponentModel.Win32Exception;
            int code = native != null ? native.NativeErrorCode : cause.HResult & 0xffff;
            if ((native != null || (cause.HResult & unchecked((int)0xffff0000)) == unchecked((int)0x80070000)) &&
                (code == 112 || code == 39)) full = true;
            if (cause is UnauthorizedAccessException || cause.HResult == unchecked((int)0x80070005) ||
                (native != null && code == 5)) denied = true;
        }
        return full ? "disk-full" : denied ? "folder-blocked" : null;
    }
    internal static SetupStop ForWriteFailure(string step, string folder, string exe, Exception failure)
    {
        string kind = WriteFailureKind(failure);
        if (kind == null) return null;
        string evidence = "-";
        for (var cause = failure; cause != null; cause = cause.InnerException) {
            if (WriteFailureKind(cause) == null) continue;
            var native = cause as System.ComponentModel.Win32Exception;
            if (native != null) evidence = "win32:" + native.NativeErrorCode.ToString(CultureInfo.InvariantCulture);
            else if (cause is UnauthorizedAccessException || (cause.HResult & unchecked((int)0xffff0000)) == unchecked((int)0x80070000))
                evidence = "hresult:" + cause.HResult.ToString("X8", CultureInfo.InvariantCulture);
        }
        if (kind == "folder-blocked") {
            var entry = System.Reflection.Assembly.GetEntryAssembly();
            var confirmed = DefenderBlock(step, folder, exe, entry == null ? SetupStop.PowerShellPath : entry.Location);
            if (confirmed != null) return confirmed;
        }
        return SetupStop.Storage(step, kind, folder, exe, 6, evidence);
    }

    private static bool InFolder(string path, string folder)
    {
        return ValidPath(path) && ValidPath(folder) &&
            (String.Equals(path, folder, StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase));
    }

    internal static SetupStop MatchDefenderBlock(string step, string folder, string exe, string child, string xml)
    {
        var document = new XmlDocument { XmlResolver = null };
        document.LoadXml(xml);
        var eventId = document.SelectSingleNode("/*[local-name()='Event']/*[local-name()='System']/*[local-name()='EventID']");
        if (eventId == null || eventId.InnerText != "1123") return null;
        string path = null, writer = null;
        foreach (XmlElement data in document.GetElementsByTagName("Data").OfType<XmlElement>()) {
            if (data.GetAttribute("Name") == "Path") path = data.InnerText;
            if (data.GetAttribute("Name") == "Process Name") writer = data.InnerText;
        }
        if (!InFolder(path, folder) || writer == null ||
            (!String.Equals(writer, exe, StringComparison.OrdinalIgnoreCase) &&
             !String.Equals(writer, child, StringComparison.OrdinalIgnoreCase))) return null;
        return SetupStop.Storage(step, "folder-blocked", folder, writer, 6, "defender:1123");
    }

    internal static SetupStop DefenderBlock(string step, string folder, string exe, string child)
    {
        if (!ValidPath(folder)) return null;
        try {
            var query = new EventLogQuery("Microsoft-Windows-Windows Defender/Operational", PathType.LogName,
                "*[System[EventID=1123 and TimeCreated[timediff(@SystemTime) <= 15000]]]") { ReverseDirection = true };
            using (var reader = new EventLogReader(query)) {
                for (int i = 0; i < 16; i++) using (var entry = reader.ReadEvent(TimeSpan.FromMilliseconds(100))) {
                    if (entry == null) return null;
                    var stop = MatchDefenderBlock(step, folder, exe, child, entry.ToXml());
                    if (stop != null) return stop;
                }
            }
        } catch (EventLogException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        catch (XmlException) { }
        catch (TimeoutException) { }
        return null;
    }

    // Late file errors can arrive outside a known write boundary. Require a matching
    // Defender record or a denied target inside Setup's own directory.
    public static string SetupFolderDiagnostic(string step, string local, string exe, string target, Exception failure)
    {
        if (!ValidPath(local) || WriteFailureKind(failure) != "folder-blocked") return null;
        string folder = Path.Combine(local, "FinancialBrainSetup");
        var stop = DefenderBlock(step, folder, exe, SetupStop.PowerShellPath);
        if (stop == null && InFolder(target, folder))
            stop = SetupStop.Storage(step, "folder-blocked", folder, exe, 6, "win32:5");
        return stop == null ? null : stop.WireDiagnostic;
    }

    public static string NpmCacheDiagnostic(string cache, string exe)
    {
        if (!ValidPath(cache)) return null;
        // npm creates its temporary packages under _npx and logs at the cache root.
        foreach (string folder in new[] { cache, Path.Combine(cache, "_npx") }) {
            try { ProbeWrite(folder); }
            catch (Exception failure) {
                if (!IsPathProbeFailure(failure)) throw;
                var stop = WriteFailureKind(failure) == "folder-blocked" ?
                    SetupStop.Storage("tools", "npm-cache-blocked", folder, exe, 6, "win32:5") : null;
                if (stop != null) return stop.WireDiagnostic;
            }
        }
        return null;
    }
    public static string WriteDiagnostic(string step, string folder, string exe, Exception failure)
    {
        var stop = ForWriteFailure(step, folder, exe, failure);
        return stop == null ? null : stop.WireDiagnostic;
    }
    internal static SetupStop Check(string step, string temporary, string install, string exe,
        Func<string, long> available = null, Action<string> write = null, Func<string, string> volume = null)
    {
        if (write == null) write = ProbeWrite;
        var space = CheckSpace(step, temporary, install, exe, available, volume);
        if (space != null) return space;
        foreach (string folder in new[] { temporary, Path.Combine(install, "FinancialBrainSetup"), Path.Combine(install, "FinancialBrainClient") }) {
            try { write(folder); }
            catch (Exception error) {
                var stop = ForWriteFailure(step, folder, exe, error);
                if (stop == null) throw;
                return stop;
            }
        }
        return null;
    }
    internal static SetupStop CheckSpace(string step, string temporary, string install, string exe,
        Func<string, long> available = null, Func<string, string> volume = null)
    {
        if (available == null) available = Available;
        if (volume == null) volume = Volume;
        // Capacity is checked before creating directories, extracting, or starting any helper.
        long tempFree = available(temporary);
        long installFree;
        bool shared;
        try {
            installFree = available(install);
        } catch (Exception error) {
            if (tempFree >= TempBytes || !IsPathProbeFailure(error)) throw;
            return SpaceStop(step, temporary, exe, TempBytes);
        }
        try {
            shared = String.Equals(volume(temporary), volume(install), StringComparison.OrdinalIgnoreCase);
        } catch (Exception error) {
            if (!IsPathProbeFailure(error)) throw;
            // Some Windows paths report capacity but cannot return a volume GUID
            // (for example, a substituted drive). Keep a proven shortfall.
            if (tempFree < TempBytes) return SpaceStop(step, temporary, exe, TempBytes);
            if (installFree < InstallBytes) return SpaceStop(step, install, exe, InstallBytes);
            throw;
        }
        long need = SpaceDeficit(shared, tempFree, installFree, TempBytes, InstallBytes);
        return need == 0 ? null : SpaceStop(step, shared || tempFree < TempBytes ? temporary : install, exe, need);
    }
    private static SetupStop SpaceStop(string step, string folder, string exe, long need)
    {
        var stop = SetupStop.Storage(step, "disk-space", folder, exe, (int)Math.Ceiling(need / 1000000000d));
        if (stop == null) throw new IOException("STORAGE_PATH");
        return stop;
    }
    internal static bool IsPathProbeFailure(Exception error)
    {
        return error is IOException || error is UnauthorizedAccessException || error is System.ComponentModel.Win32Exception;
    }
    public static string CheckDiagnostic(string temporary, string install, string exe)
    {
        var stop = Check("prepare", temporary, install, exe);
        return stop == null ? null : stop.WireDiagnostic;
    }
    private static string Existing(string path)
    {
        if (!ValidPath(path)) throw new IOException("STORAGE_PATH");
        string cursor = path;
        while (!Directory.Exists(cursor)) {
            string parent = Path.GetDirectoryName(cursor.TrimEnd('\\'));
            if (String.IsNullOrEmpty(parent) || parent == cursor) throw new IOException("STORAGE_PATH");
            cursor = parent;
        }
        return cursor;
    }
    private static long Available(string path)
    {
        ulong free, total, unused;
        if (!GetDiskFreeSpaceEx(Existing(path), out free, out total, out unused))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        return free > (ulong)Int64.MaxValue ? Int64.MaxValue : (long)free;
    }
    private static string Volume(string path)
    {
        var mount = new StringBuilder(261);
        if (!GetVolumePathName(Existing(path), mount, mount.Capacity))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        var name = new StringBuilder(261);
        if (!GetVolumeNameForVolumeMountPoint(mount.ToString(), name, name.Capacity))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        return name.ToString();
    }
    private static void ProbeWrite(string folder)
    {
        // Never overwrite an owner file. Preserve existing reparse-point protections.
        for (string cursor = Existing(folder); !String.IsNullOrEmpty(cursor); cursor = Path.GetDirectoryName(cursor))
            if ((File.GetAttributes(cursor) & FileAttributes.ReparsePoint) != 0) throw new IOException("STORAGE_REPARSE");
        Directory.CreateDirectory(folder);
        string probe = Path.Combine(folder, ".setup-write-" + Guid.NewGuid().ToString("N") + ".tmp");
        using (var file = new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.DeleteOnClose)) {
            file.WriteByte(0); file.Flush(true);
        }
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetDiskFreeSpaceEx(string directory, out ulong available, out ulong total, out ulong free);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumePathName(string file, StringBuilder volume, int length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetVolumeNameForVolumeMountPoint(string mount, StringBuilder name, int length);
}

internal static class CloudflareCallback
{
    // The pinned Wrangler browser flow binds localhost on this fixed port.
    private const int Port = 8976;

    internal static SetupStop Check()
    {
        foreach (var address in new[] { IPAddress.Loopback, IPAddress.IPv6Loopback }) {
            if (address.AddressFamily == AddressFamily.InterNetworkV6 && !Socket.OSSupportsIPv6) continue;
            try {
                using (var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp)) {
                    socket.ExclusiveAddressUse = true;
                    socket.Bind(new IPEndPoint(address, Port));
                }
            } catch (SocketException error) {
                // Winsock can report access denied for an exclusive listener.
                int pid = ListenerPid(address);
                var stop = SetupStop.Create("create", pid > 0 || error.SocketErrorCode == SocketError.AddressAlreadyInUse ?
                    "cloudflare-port-in-use" : "cloudflare-port-unavailable");
                if (pid > 0) stop.CallbackOwner = OwnerName(pid);
                return stop;
            }
        }
        return null;
    }

    private static string OwnerName(int pid)
    {
        string name = null;
        try {
            using (var process = System.Diagnostics.Process.GetProcessById(pid)) name = process.ProcessName;
        } catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { }
        string id = pid.ToString(CultureInfo.InvariantCulture);
        return name != null && Regex.IsMatch(name, @"\A[^\p{C}]{1,80}\z") ? name + " (PID " + id + ")" : "process " + id;
    }

    private static int ListenerPid(IPAddress address)
    {
        int family = (int)address.AddressFamily, size = 0;
        const int listenerWithPid = 3, insufficientBuffer = 122;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (size == 0) GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, listenerWithPid, 0);
            if (size < sizeof(int) || size > 8 * 1024 * 1024) return 0;
            int capacity = size;
            IntPtr table = Marshal.AllocHGlobal(capacity);
            try {
                uint result = GetExtendedTcpTable(table, ref size, false, family, listenerWithPid, 0);
                if (result == insufficientBuffer) continue;
                if (result != 0) return 0;
                bool ipv6 = address.AddressFamily == AddressFamily.InterNetworkV6;
                // MIB_TCP[6]ROW_OWNER_PID consists of 4-byte-aligned fields.
                int count = Marshal.ReadInt32(table), rowSize = ipv6 ? 56 : 24;
                if (count < 0 || count > (capacity - sizeof(int)) / rowSize) return 0;
                byte[] expected = address.GetAddressBytes(), actual = new byte[expected.Length];
                for (int i = 0; i < count; i++) {
                    IntPtr row = IntPtr.Add(table, sizeof(int) + i * rowSize);
                    int port = (ushort)IPAddress.NetworkToHostOrder(Marshal.ReadInt16(row, ipv6 ? 20 : 8));
                    if (port != Port) continue;
                    Marshal.Copy(IntPtr.Add(row, ipv6 ? 0 : 4), actual, 0, actual.Length);
                    if (actual.SequenceEqual(expected) || actual.All(value => value == 0))
                        return Marshal.ReadInt32(row, rowSize - sizeof(int));
                }
                return 0;
            } finally { Marshal.FreeHGlobal(table); }
        }
        return 0;
    }

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int kind, int reserved);
}

internal sealed class SetupStorageException : IOException
{
    internal readonly SetupStop Stop;
    internal SetupStorageException(SetupStop stop) : base("SETUP_STORAGE_STOP") { Stop = stop; }
}

// One bounded record in the per-user Setup directory. A closed or completed run
// removes it. An abruptly terminated host leaves the last flushed work boundary.
internal sealed class SetupStopJournal
{
    private readonly object gate = new object();
    private readonly object queue = new object();
    private Task pendingWrite = Task.FromResult(true);
    private readonly string local, fallback, artifact;
    private string current;
    private volatile bool failed;
    private bool sealedStop;
    internal bool Failed { get { return failed; } }

    internal SetupStopJournal(string local, Guid artifact, string fallback = null)
    {
        this.local = local; this.artifact = artifact.ToString("N");
        this.fallback = fallback ?? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
    }
    private string[] Roots { get { return new[] { local, fallback }.Where(root => !String.IsNullOrEmpty(root)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(); } }

    private string PathForNote(string root, bool create)
    {
        if (String.IsNullOrEmpty(root) || !Path.IsPathRooted(root)) throw new IOException("STOP_NOTE_ROOT");
        var directory = Path.Combine(root, "FinancialBrainSetup");
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
        if (create) Directory.CreateDirectory(directory);
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
        return Path.Combine(directory, "interrupted-setup-v1.txt");
    }

    internal SetupStop Previous()
    {
        lock (gate) {
            SetupStop newest = null;
            DateTime newestTime = DateTime.MinValue;
            bool unreadable = false;
            foreach (string root in Roots) {
                try {
                    string path = PathForNote(root, false);
                    if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                        throw new InvalidDataException("STOP_NOTE_SHAPE");
                    using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                    using (var reader = new StreamReader(stream, new UTF8Encoding(false, true))) {
                        if (stream.Length > SetupStop.MaxLine + 40 || reader.ReadLine() != artifact) throw new InvalidDataException("STOP_NOTE_SHAPE");
                        string record = reader.ReadLine();
                        // A live work boundary is only evidence of interruption when
                        // a new Setup instance opens the previous instance's journal.
                        const string active = "Engine stage ";
                        var stop = record != null && record.StartsWith(active, StringComparison.Ordinal)
                            ? SetupStop.Create(record.Substring(active.Length), "setup-interrupted")
                            : SetupStop.Parse(record);
                        if (stop == null || reader.Read() != -1) throw new InvalidDataException("STOP_NOTE_SHAPE");
                        DateTime stamp = File.GetLastWriteTimeUtc(path);
                        if (newest == null || stamp >= newestTime) { newest = stop; newestTime = stamp; }
                    }
                } catch (FileNotFoundException) { }
                catch (DirectoryNotFoundException) { }
                catch (InvalidDataException) { unreadable = true; }
                catch (DecoderFallbackException) { unreadable = true; }
                catch (IOException) { unreadable = true; }
                catch (UnauthorizedAccessException) { unreadable = true; }
            }
            failed = newest == null && unreadable;
            return newest ?? (unreadable ? SetupStop.Create("launcher", "saved-checkpoint") : null);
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
            string record = final ? stop.Line : "Engine stage " + stop.Step;
            if ((sealedStop && !final) || current == record) return;
            sealedStop = final;
            foreach (string root in Roots) {
                string temporary = null;
                try {
                    string path = PathForNote(root, true);
                    temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                    using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                        4096, FileOptions.WriteThrough)) {
                        byte[] bytes = Encoding.UTF8.GetBytes(artifact + "\n" + record + "\n");
                        stream.Write(bytes, 0, bytes.Length);
                        stream.Flush(true);
                    }
                    if (File.Exists(path)) {
                        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException("STOP_NOTE_ROOT");
                        File.Replace(temporary, path, null);
                    } else File.Move(temporary, path);
                    current = record;
                    failed = false;
                    return;
                } catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                finally {
                    if (temporary != null) {
                        try { File.Delete(temporary); }
                        catch (IOException) { }
                        catch (UnauthorizedAccessException) { }
                    }
                }
            }
            failed = true;
        }
    }

    internal void Clear()
    {
        QueueWrite(ClearRecord).GetAwaiter().GetResult();
    }

    private void ClearRecord()
    {
        lock (gate) {
            foreach (string root in Roots) {
                try { File.Delete(PathForNote(root, false)); }
                catch (DirectoryNotFoundException) { }
                catch (IOException) { failed = true; }
                catch (UnauthorizedAccessException) { failed = true; }
            }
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

    private const string SdkTypes = "Exception|FileLoadException|FileNotFoundException|DllNotFoundException|BadImageFormatException|TypeLoadException|MissingMethodException|MethodAccessException|InvalidOperationException|COMException|Win32Exception|UnauthorizedAccessException|SecurityException";
    private static readonly Regex SdkFailureLine = new Regex(
        @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z SdkLoadFailed Type=(?:" +
        SdkTypes + @") HResult=0x[0-9A-F]{8}\z", RegexOptions.CultureInvariant);

    internal void AddSdkFailure(Exception failure)
    {
        // Reflection/JIT wrappers hide the load failure. Only known BCL type
        // names and numeric HRESULTs may cross the help-note privacy boundary.
        for (int depth = 0; depth < 8 && failure != null && failure.InnerException != null &&
            (failure is System.Reflection.TargetInvocationException || failure is TypeInitializationException); depth++)
            failure = failure.InnerException;
        if (failure == null) return;
        Type actual = failure.GetType();
        Type known = new[] { typeof(FileLoadException), typeof(FileNotFoundException), typeof(DllNotFoundException),
            typeof(BadImageFormatException), typeof(TypeLoadException), typeof(MissingMethodException),
            typeof(MethodAccessException), typeof(InvalidOperationException), typeof(COMException),
            typeof(System.ComponentModel.Win32Exception), typeof(UnauthorizedAccessException),
            typeof(System.Security.SecurityException) }.FirstOrDefault(type => type == actual);
        AddCode("SdkLoadFailed Type=" + (known == null ? "Exception" : known.Name) + " HResult=0x" +
            failure.HResult.ToString("X8", CultureInfo.InvariantCulture));
    }

    internal void Add(Event code)
    {
        if (!Enum.IsDefined(typeof(Event), code)) return;
        AddCode(code.ToString());
    }
    private void AddCode(string code)
    {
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
        if (line == null || line.Length > 160) return false;
        if (SdkFailureLine.IsMatch(line)) return true;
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
// placeholder for each other line. Only a validated blocked-tool executable path may
// enter the reviewed help note; other paths, private prompts and tokens stay out.
// Content-free diagnostic grammar only; these receipts are never installation proof.
internal static class SetupCreationTiming
{
    private static readonly Regex Line = new Regex(
        @"\ASetup timing ([a-f0-9]{16}) ([1-9][0-9]{0,5}) (0|[1-9][0-9]{0,5}) (verify|storage|d1|r2|vectorize|vectorize-metadata|migrations|migration|deployment|worker-build|worker-upload|index-schedule|secrets|secret-write|readiness|worker-inventory|writer-pause|first-files-load|first-index) ([0-9]{1,13}) (-|[0-9]{1,13}) (-|[0-9]{1,10}) (-|[0-9]{1,10}) (running|done|failed)\z",
        RegexOptions.CultureInvariant);

    internal static Dictionary<string, object> Parse(string text)
    {
        if (text == null || text.Length > 128) return null;
        var match = Line.Match(text);
        if (!match.Success) return null;
        long span = Number(match.Groups[2].Value), parent = Number(match.Groups[3].Value);
        long? end = NullableNumber(match.Groups[6].Value), elapsed = NullableNumber(match.Groups[7].Value),
            items = NullableNumber(match.Groups[8].Value);
        string status = match.Groups[9].Value;
        if (span > 100000 || parent >= span || elapsed > Int32.MaxValue || items > Int32.MaxValue ||
            (status == "running" ? end != null || elapsed != null : end == null || elapsed == null)) return null;
        return new Dictionary<string, object> {
            { "schema", 1 }, { "attempt", match.Groups[1].Value }, { "span", span }, { "parent", parent },
            { "step", match.Groups[4].Value }, { "startMs", Number(match.Groups[5].Value) },
            { "endMs", end }, { "elapsedMs", elapsed }, { "items", items }, { "status", status }
        };
    }

    private static long Number(string value) { return Int64.Parse(value, NumberStyles.None, CultureInfo.InvariantCulture); }
    private static long? NullableNumber(string value) { return value == "-" ? (long?)null : Number(value); }
}

internal sealed class EngineOutputTail
{
    private const string Redacted = "[engine output redacted]";
    private static readonly Regex Diagnostic = new Regex(
        @"\AEngine error (?:setup\.ps1|engine/setup\.ps1|start\.ps1|steps\.ps1|setup-control\.ps1|visual-bridge\.ps1|engine-observer\.ps1|unknown):[0-9]{1,5} (?:REPARSE_PATH|LOCAL_PATH_REQUIRED|EXISTING_KIT_CHANGED|ZIP_COUNT|ZIP_PATH|WINDOWS_REQUIRED|NUMBER_ONE_STOPPED|NUMBERED_FLOW_STOPPED|VISUAL_ENGINE_STOPPED|VISUAL_ENGINE_SOURCE_CHANGED|VISUAL_ENGINE_ANCHOR_CHANGED|VISUAL_ENGINE_PARSE_FAILED|DOWNLOAD_HASH|DOWNLOAD_SIZE|RUNTIME_PACKAGE_MISSING|RUNTIME_PACKAGE_SIZE|RUNTIME_PACKAGE_HASH|RUN_FOLDER_EXISTS|CHECKSUM_MISMATCH|SOURCE_PIN_MISMATCH|IDENTITY_MISMATCH|PACKAGE_INCOMPLETE|CHECKSUM_COUNT|CHECKSUM_FORMAT|CHECKSUM_PATH|PACKAGE_BYTES|ARCHIVE_COUNT|ARCHIVE_DETAILS|ARCHIVE_FILE_TYPE|EXTRACTION_FAILED|VERSION_MISMATCH|EARLY_SCREEN|PREFLIGHT_STOP|TOOLS_FAILED|PLAN_FAILED|SETUP_RESUME_HELP|CimAccessDenied|ParseError|PowerShellError)\z",
        RegexOptions.CultureInvariant);
    // Kit summary of a product child's stop: last timing step, the runner's sanitised code, exit.
    // Fixed vocabulary and shapes only, so it is safe in the support tail.
    internal static readonly Regex ProductStop = new Regex(
        @"\AEngine product-stop (-|verify|storage|d1|r2|vectorize|vectorize-metadata|migrations|migration|deployment|worker-build|worker-upload|index-schedule|secrets|secret-write|readiness|worker-inventory|writer-pause|first-files-load|first-index) (-|[A-Z][A-Z0-9_]{2,47}) (-?[0-9]{1,10})\z",
        RegexOptions.CultureInvariant);
    private static readonly Regex ParserId = new Regex(
        @"\A *\+ FullyQualifiedErrorId *: (?:UnexpectedToken|MissingEndCurlyBrace|TerminatorExpectedAtEndOfString) *\z",
        RegexOptions.CultureInvariant);
    private readonly Queue<string> recent = new Queue<string>();
    private readonly StringBuilder blockedFrame = new StringBuilder();
    private int blockedPart;
    private static readonly Regex BlockedPart = new Regex(@"\AEngine blocked-part ([0-9]{1,2}) ([\x20-\x7e]{1,80})\z", RegexOptions.CultureInvariant);
    private readonly char[] line = new char[128];
    private enum Escape { None, Start, Csi, Osc, OscEnd }
    private Escape escape;
    private int length;
    private bool overflow;
    private readonly Action<string> observeLine, stageChanged;
    private StreamWriter log;
    private int loggedLines;
    private volatile string stage;
    private volatile SetupStop stop, pending;
    internal string Stage { get { return stage; } }
    internal SetupStop Stop { get { return stop; } }
    internal SetupStop Pending { get { return pending; } }

    internal EngineOutputTail() : this(null, null) { }

    internal EngineOutputTail(Action<string> observeLine, Action<string> stageChanged, string logRoot = null)
    {
        this.observeLine = observeLine;
        this.stageChanged = stageChanged;
        log = OpenLog(logRoot);
        WriteLog("Engine starting");
    }

    private static StreamWriter OpenLog(string local)
    {
        if (String.IsNullOrEmpty(local) || !Path.IsPathRooted(local)) return null;
        try {
            string product = Path.Combine(local, "FinancialBrainSetup");
            string directory = Path.Combine(product, "logs");
            foreach (string folder in new[] { local, product, directory }) {
                if (folder != local) Directory.CreateDirectory(folder);
                if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0) return null;
            }
            string name = "engine-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) +
                "-" + Guid.NewGuid().ToString("N") + ".log";
            return new StreamWriter(new FileStream(Path.Combine(directory, name), FileMode.CreateNew, FileAccess.Write,
                FileShare.Read), new UTF8Encoding(false)) { AutoFlush = true };
        } catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (System.Security.SecurityException) { return null; }
    }

    private void WriteLog(string diagnostic, bool summary = false)
    {
        if (log == null || (!summary && loggedLines++ >= 4096)) return;
        try {
            log.WriteLine(DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture) + " " + diagnostic);
        } catch (IOException) { CloseLog(); }
        catch (UnauthorizedAccessException) { CloseLog(); }
    }

    private void CloseLog()
    {
        var writer = log;
        log = null;
        if (writer == null) return;
        try { writer.Dispose(); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    // The session calls this after draining the terminal, even if the window has closed.
    internal void Complete(int? exitCode)
    {
        try {
            EndLine();
            WriteLog("Engine exited " + (stage ?? "-") + " " +
                (exitCode.HasValue ? exitCode.Value.ToString(CultureInfo.InvariantCulture) : "-"), true);
        } finally { CloseLog(); }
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
            var part = BlockedPart.Match(text);
            if (part.Success && Int32.Parse(part.Groups[1].Value, CultureInfo.InvariantCulture) == blockedPart &&
                blockedFrame.Length + part.Groups[2].Value.Length <= SetupStop.MaxLine) {
                blockedFrame.Append(part.Groups[2].Value); blockedPart++;
                sanitized = null;
            } else if (text == "Engine blocked-end" && blockedPart > 0) {
                var blocked = SetupStop.Parse(blockedFrame.ToString());
                if ((blocked != null && blocked.IsToolBlocked) || (blocked != null && blocked.IsStorageStop)) {
                    if (stop == null) stop = blocked;
                    sanitized = blocked.Line;
                }
                blockedFrame.Clear(); blockedPart = 0;
            } else {
                blockedFrame.Clear(); blockedPart = 0;
            }
            if (sanitized == null || text == "Engine blocked-end") { }
            else if (text.StartsWith("Engine stage ", StringComparison.Ordinal) && SetupFacts.Stage(text.Substring(13))) {
                stage = text.Substring(13);
                pending = null;
                if (stageChanged != null) stageChanged(stage);
                WriteLog(text);
                sanitized = null;
            } else if (text.StartsWith("Engine pending ", StringComparison.Ordinal) &&
                SetupStop.Parse("Engine stop " + text.Substring(15)) != null) {
                pending = SetupStop.Parse("Engine stop " + text.Substring(15));
                WriteLog("Engine pending " + pending.Step + " " + pending.Check);
                sanitized = null;
            } else if (SetupStop.Parse(text) != null) {
                if (stop == null) stop = SetupStop.Parse(text);
                sanitized = text;
            } else if (Diagnostic.IsMatch(text) || ProductStop.IsMatch(text)) sanitized = text;
            else if (ParserId.IsMatch(text)) sanitized = "PowerShell parser error";
        } else { blockedFrame.Clear(); blockedPart = 0; }
        Array.Clear(line, 0, length);
        length = 0;
        overflow = false;
        if (sanitized == null) return;
        if (recent.Count == 20) recent.Dequeue();
        recent.Enqueue(sanitized);
        if (log != null && loggedLines < 4096) {
            // The local log omits the Help note's optional paths and the
            // product's open-ended diagnostic code.
            var parsed = SetupStop.Parse(sanitized);
            var product = ProductStop.Match(sanitized);
            if (parsed != null) sanitized = SetupStop.Create(parsed.Step, parsed.Check, parsed.ExitCode).Line;
            else if (product.Success) sanitized = "Engine product-stop " + product.Groups[1].Value + " - " + product.Groups[3].Value;
            WriteLog(sanitized);
        }
    }

    // Read only after the drain task completes. The drain thread is the sole writer.
    internal string[] Tail()
    {
        EndLine();
        return recent.ToArray();
    }
    internal static bool Valid(string text)
    {
        return text != null && text.Length <= SetupStop.MaxLine &&
            (text == Redacted || text == "PowerShell parser error" || Diagnostic.IsMatch(text) || ProductStop.IsMatch(text) ||
                SetupStop.Parse(text) != null);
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
        BrainWindowsProxy.Apply(request);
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

// BEGIN shared Windows proxy support.
public sealed class BrainProxyPlan
{
    public string Http, Https, Bypass;
    public bool Configured { get { return Http != null || Https != null; } }
}

public static class BrainWindowsProxy
{
    private static bool initialized;
    private static IWebProxy prepared;
    private static readonly string[] ProbeAddresses = {
        "https://nodejs.org", "https://github.com", "https://release-assets.githubusercontent.com",
        "https://claude.ai", "https://financialbrain.ai", "https://registry.npmjs.org", "https://api.cloudflare.com"
    };
    [StructLayout(LayoutKind.Sequential)] private struct IeConfig {
        [MarshalAs(UnmanagedType.Bool)] public bool AutoDetect;
        public IntPtr AutoConfigUrl, Proxy, Bypass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct HttpConfig {
        public uint AccessType;
        public IntPtr Proxy, Bypass;
    }
    [DllImport("winhttp.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetIEProxyConfigForCurrentUser(out IeConfig config);
    [DllImport("winhttp.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetDefaultProxyConfiguration(out HttpConfig config);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
    private static string Text(IntPtr p) { return p == IntPtr.Zero ? null : Marshal.PtrToStringUni(p); }
    private static void Free(IntPtr p) { if (p != IntPtr.Zero) GlobalFree(p); }
    private static string Env(string name) { return Environment.GetEnvironmentVariable(name); }
    private static Exception Stop(string code) { return new InvalidOperationException(code); }

    // Public for offline fixture injection. No OS, network, credentials or environment mutation.
    public static BrainProxyPlan Plan(string http, string https, string bypass)
    {
        var plan = new BrainProxyPlan { Http = Address(http), Https = Address(https) };
        if (!plan.Configured) return plan;
        // Some clients fall back from HTTPS_PROXY to HTTP_PROXY. A one-scheme Windows
        // proxy cannot be exported faithfully, so ask IT instead of routing it wrongly.
        if (plan.Http == null || plan.Https == null) throw Stop("PROXY_CONFIGURATION");
        var tokens = new List<string> { "localhost", "127.0.0.1", "[::1]" };
        foreach (string raw in (bypass ?? "").Split(new[] { ';', ',' }, StringSplitOptions.RemoveEmptyEntries)) {
            string token = raw.Trim();
            IPAddress ip;
            if (token.IndexOf(':') != token.LastIndexOf(':') && !token.StartsWith("[", StringComparison.Ordinal) &&
                IPAddress.TryParse(token, out ip)) token = "[" + ip.ToString() + "]";
            if (token == "<local>" || token.IndexOf('/') >= 0 || token.IndexOf('\\') >= 0 ||
                token.IndexOf('@') >= 0 || token.IndexOf('<') >= 0 || token.IndexOf('>') >= 0)
                throw Stop("PROXY_CONFIGURATION");
            foreach (char c in token) if (c > 127 || !(Char.IsLetterOrDigit(c) || ".-_:*[]".IndexOf(c) >= 0)) throw Stop("PROXY_CONFIGURATION");
            if (token.Contains("*") && token != "*" && !(token.StartsWith("*.", StringComparison.Ordinal) && token.IndexOf('*', 1) < 0))
                throw Stop("PROXY_CONFIGURATION");
            if (!tokens.Contains(token)) tokens.Add(token);
        }
        plan.Bypass = String.Join(",", tokens.ToArray());
        if (plan.Bypass.Length > 16384) throw Stop("PROXY_CONFIGURATION");
        return plan;
    }
    private static string Address(string value)
    {
        if (String.IsNullOrEmpty(value)) return null;
        foreach (char c in value) if (Char.IsWhiteSpace(c) || Char.IsControl(c)) throw Stop("PROXY_CONFIGURATION");
        Uri uri;
        if (!Uri.TryCreate(value.Contains("://") ? value : "http://" + value, UriKind.Absolute, out uri) ||
            uri.Scheme != "http" || String.IsNullOrEmpty(uri.Host) || uri.AbsolutePath != "/" ||
            !String.IsNullOrEmpty(uri.Query) || !String.IsNullOrEmpty(uri.Fragment)) throw Stop("PROXY_CONFIGURATION");
        if (!String.IsNullOrEmpty(uri.UserInfo)) throw Stop("PROXY_AUTH_REQUIRED");
        return uri.GetLeftPart(UriPartial.Authority);
    }
    public static BrainProxyPlan WindowsPlan(string proxy, string bypass)
    {
        if (String.IsNullOrWhiteSpace(proxy)) return Plan(null, null, null);
        if (!proxy.Contains("=")) return Plan(proxy, proxy, bypass);
        string http = null, https = null;
        foreach (string entry in proxy.Split(';')) {
            string[] pair = entry.Trim().Split(new[] { '=' }, 2);
            if (pair.Length != 2) throw Stop("PROXY_CONFIGURATION");
            if (pair[0].Equals("http", StringComparison.OrdinalIgnoreCase)) http = pair[1];
            if (pair[0].Equals("https", StringComparison.OrdinalIgnoreCase)) https = pair[1];
        }
        if (http == null && https == null) throw Stop("PROXY_CONFIGURATION");
        return Plan(http, https, bypass);
    }
    // Selection is separate from the Win32 snapshot so offline tests exercise the real decision.
    public static BrainProxyPlan Select(string inetProxy, string inetBypass, string pacUrl, bool autoDetect,
        string winProxy, string winBypass, Func<Uri, Uri> resolveAutomatic)
    {
        if (!String.IsNullOrEmpty(pacUrl)) throw Stop("PROXY_AUTOMATIC");
        BrainProxyPlan manual = WindowsPlan(inetProxy, inetBypass);
        if (autoDetect) {
            IWebProxy expected = manual.Configured ? new RoutedProxy(manual) : null;
            foreach (string address in ProbeAddresses) {
                var target = new Uri(address);
                Uri route = resolveAutomatic(target) ?? target;
                Uri fallback = expected == null ? target : expected.GetProxy(target);
                if (route != fallback) throw Stop("PROXY_AUTOMATIC");
            }
        }
        return manual.Configured ? manual : WindowsPlan(winProxy, winBypass);
    }
    private static BrainProxyPlan Discover()
    {
        // Existing explicit environment settings take precedence, as npm/Wrangler expect.
        string http = Env("HTTP_PROXY"), https = Env("HTTPS_PROXY");
        if (!String.IsNullOrEmpty(http) || !String.IsNullOrEmpty(https))
            return Plan(String.IsNullOrEmpty(http) ? https : http, String.IsNullOrEmpty(https) ? http : https, Env("NO_PROXY"));
        IeConfig ie = new IeConfig();
        HttpConfig win = new HttpConfig();
        try {
            // A fresh profile can have no WinINET key; still check machine WinHTTP.
            if (!WinHttpGetIEProxyConfigForCurrentUser(out ie) && Marshal.GetLastWin32Error() != 2)
                throw Stop("PROXY_CONFIGURATION");
            if (!WinHttpGetDefaultProxyConfiguration(out win)) throw Stop("PROXY_CONFIGURATION");
            // Resolve only if WPAD is enabled. Never request Windows credentials.
            IWebProxy automatic = ie.AutoDetect ? WebRequest.GetSystemWebProxy() : null;
            return Select(Text(ie.Proxy), Text(ie.Bypass), Text(ie.AutoConfigUrl), ie.AutoDetect,
                win.AccessType == 3 ? Text(win.Proxy) : null, Text(win.Bypass),
                target => automatic == null ? target : automatic.GetProxy(target));
        } finally {
            Free(ie.AutoConfigUrl); Free(ie.Proxy); Free(ie.Bypass); Free(win.Proxy); Free(win.Bypass);
        }
    }
    public static void Initialize()
    {
        if (initialized) return;
        try {
            BrainProxyPlan plan;
            if (Env("BRAIN_SETUP_PROXY") == "direct") { initialized = true; return; }
            if (Env("BRAIN_SETUP_PROXY") == "v1") plan = Plan(Env("HTTP_PROXY"), Env("HTTPS_PROXY"), Env("NO_PROXY"));
            else plan = Discover();
            if (plan.Configured) {
                Environment.SetEnvironmentVariable("HTTP_PROXY", plan.Http);
                Environment.SetEnvironmentVariable("HTTPS_PROXY", plan.Https);
                Environment.SetEnvironmentVariable("NO_PROXY", plan.Bypass);
                Environment.SetEnvironmentVariable("npm_config_proxy", plan.Http);
                Environment.SetEnvironmentVariable("npm_config_https_proxy", plan.Https);
                Environment.SetEnvironmentVariable("npm_config_noproxy", plan.Bypass);
                Environment.SetEnvironmentVariable("NODE_USE_ENV_PROXY", "1");
                Environment.SetEnvironmentVariable("BRAIN_SETUP_PROXY", "v1");
                prepared = new RoutedProxy(plan);
                WebRequest.DefaultWebProxy = prepared;
            } else Environment.SetEnvironmentVariable("BRAIN_SETUP_PROXY", "direct");
            initialized = true;
        } catch (Exception error) { throw Stop(Code(error)); }
    }
    public static void Apply(HttpWebRequest request)
    {
        Initialize();
        if (prepared != null) request.Proxy = prepared;
    }
    public static bool IsProxyAuth(Exception error)
    {
        for (Exception cause = error; cause != null; cause = cause.InnerException) {
            var web = cause as WebException;
            var response = web == null ? null : web.Response as HttpWebResponse;
            if (response != null && (int)response.StatusCode == 407) return true;
        }
        return false;
    }
    public static string Code(Exception error)
    {
        for (Exception cause = error; cause != null; cause = cause.InnerException)
            if (cause.Message == "PROXY_AUTOMATIC" || cause.Message == "PROXY_CONFIGURATION" || cause.Message == "PROXY_AUTH_REQUIRED")
                return cause.Message;
        return IsProxyAuth(error) ? "PROXY_AUTH_REQUIRED" : "PROXY_CONFIGURATION";
    }
    private sealed class RoutedProxy : IWebProxy
    {
        private readonly BrainProxyPlan plan;
        internal RoutedProxy(BrainProxyPlan value) { plan = value; }
        public ICredentials Credentials { get; set; }
        public Uri GetProxy(Uri destination) {
            if (IsBypassed(destination)) return destination;
            return new Uri(destination.Scheme == "https" ? plan.Https : plan.Http);
        }
        public bool IsBypassed(Uri destination) {
            string host = destination.Host.Trim('[', ']').ToLowerInvariant();
            foreach (string entry in plan.Bypass.Split(',')) {
                string token = entry.ToLowerInvariant(), name = token;
                if (token == "*") return true;
                int colon = token.LastIndexOf(':');
                if (token.StartsWith("[", StringComparison.Ordinal)) {
                    int close = token.IndexOf(']');
                    if (close < 0) continue;
                    name = token.Substring(1, close - 1);
                    if (close + 1 < token.Length) {
                        int port;
                        if (token[close + 1] != ':' || !Int32.TryParse(token.Substring(close + 2), out port) || port != destination.Port) continue;
                    }
                } else if (colon > 0 && token.IndexOf(':') == colon) {
                    int port;
                    if (!Int32.TryParse(token.Substring(colon + 1), out port) || port != destination.Port) continue;
                    name = token.Substring(0, colon);
                }
                name = name.Trim('[', ']');
                if (name.StartsWith("*.", StringComparison.Ordinal)) name = name.Substring(1);
                if (name.StartsWith(".", StringComparison.Ordinal)) {
                    if (host.EndsWith(name, StringComparison.Ordinal)) return true;
                } else if (host == name) return true;
            }
            return false;
        }
    }
}
