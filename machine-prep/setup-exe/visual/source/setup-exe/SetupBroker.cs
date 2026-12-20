using Microsoft.Win32.SafeHandles;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

internal sealed class ProcessIdentity
{
    internal readonly int Pid, ParentPid;
    internal readonly long Created;
    private ProcessIdentity(int pid, long created, int parentPid) { Pid = pid; Created = created; ParentPid = parentPid; }
    internal bool Matches(ProcessIdentity other) { return other != null && Pid == other.Pid && Created == other.Created; }

    internal static ProcessIdentity Read(int pid)
    {
        using (SafeFileHandle process = OpenProcess(0x1000, false, pid)) {
            if (process.IsInvalid) throw new InvalidDataException("CONTROL_PEER");
            return Read(pid, process.DangerousGetHandle());
        }
    }
    internal static ProcessIdentity Read(int pid, IntPtr process)
    {
        long created, exited, kernel, user;
        var basic = new Basic();
        if (!GetProcessTimes(process, out created, out exited, out kernel, out user) || exited != 0 ||
            NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(typeof(Basic)), IntPtr.Zero) != 0 ||
            basic.Pid.ToInt64() != pid) throw new InvalidDataException("CONTROL_PEER");
        return new ProcessIdentity(pid, created, checked((int)basic.Parent.ToInt64()));
    }
    // True only when this exact process has ended, or ends within the wait. A PID
    // reused by another process means this one is gone. Any unreadable state is false.
    internal bool ExitedWithin(uint milliseconds)
    {
        using (SafeFileHandle process = OpenProcess(0x101000, false, Pid)) {
            if (process.IsInvalid) return Marshal.GetLastWin32Error() == 87;
            long created, exited, kernel, user;
            if (!GetProcessTimes(process.DangerousGetHandle(), out created, out exited, out kernel, out user)) return false;
            if (created != Created) return true;
            return WaitForSingleObject(process, milliseconds) == 0;
        }
    }
    internal void StopOwned()
    {
        // Hold one handle across identity verification, termination and exit.
        // A recycled PID must never turn cancellation into killing another node.
        using (SafeFileHandle process = OpenProcess(0x101001, false, Pid)) {
            if (process.IsInvalid) {
                if (Marshal.GetLastWin32Error() == 87) return; // Already gone.
                throw new InvalidDataException("CONTROL_CHILD_STOP");
            }
            if (WaitForSingleObject(process, 0) == 0) return;
            ControlJson.Require(Matches(Read(Pid, process.DangerousGetHandle())), "CONTROL_CHILD_IDENTITY");
            if (!TerminateProcess(process, 1223) && WaitForSingleObject(process, 0) != 0)
                throw new InvalidDataException("CONTROL_CHILD_STOP");
            ControlJson.Require(WaitForSingleObject(process, 3000) == 0, "CONTROL_CHILD_RUNNING");
        }
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Basic { public IntPtr Status, Peb, Affinity, Priority, Pid, Parent; }
    [DllImport("kernel32.dll", SetLastError = true)] private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(SafeFileHandle process, uint exit);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);
    [DllImport("kernel32.dll")] private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(IntPtr process, int type, ref Basic basic, int length, IntPtr returned);
}

internal static class ControlJson
{
    internal const int Limit = 16384;
    internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private const long SafeInteger = 9007199254740991L;

    internal static Dictionary<string, object> Parse(string source, int limit = Limit)
    {
        var reader = new Reader(source, limit);
        var value = reader.Value(0) as Dictionary<string, object>;
        reader.Space();
        Require(value != null && reader.End, "CONTROL_JSON");
        return value;
    }
    internal static byte[] Bytes(object value)
    {
        var buffer = new StringBuilder();
        Canonical(buffer, value, 0);
        return Utf8.GetBytes(buffer.ToString());
    }
    internal static string Binding(object value)
    {
        using (SHA256 sha = SHA256.Create()) return Hex(sha.ComputeHash(Bytes(value)));
    }
    internal static string Hex(byte[] value) { return BitConverter.ToString(value).Replace("-", "").ToLowerInvariant(); }
    internal static void Require(bool condition, string code) { if (!condition) throw new InvalidDataException(code); }
    internal static Dictionary<string, object> Obj(params object[] args)
    {
        var value = new Dictionary<string, object>(StringComparer.Ordinal);
        for (int index = 0; index < args.Length; index += 2) value.Add((string)args[index], args[index + 1]);
        return value;
    }
    internal static Dictionary<string, object> Object(object value)
    {
        var obj = value as Dictionary<string, object>;
        Require(obj != null, "CONTROL_OBJECT");
        return obj;
    }
    internal static void Fields(Dictionary<string, object> value, params string[] fields)
    {
        Require(value.Count == fields.Length && fields.All(value.ContainsKey), "CONTROL_FIELDS");
    }
    internal static bool Match(object value, string pattern) { return value is string && Regex.IsMatch((string)value, pattern, RegexOptions.CultureInvariant); }
    internal static bool Id(object value) { return Match(value, @"\A[a-f0-9]{32}\z"); }
    internal static bool Digest(object value) { return Match(value, @"\A[a-f0-9]{64}\z"); }
    internal static bool Build(object value) { return Match(value, @"\A[ -~]{1,80}\z"); }
    internal static bool Enum(object value, params string[] items) { return value is string && items.Contains((string)value, StringComparer.Ordinal); }
    internal static bool Integer(object value, long min, long max)
    {
        if (!(value is long) && !(value is int)) return false;
        long number = Convert.ToInt64(value, CultureInfo.InvariantCulture);
        return min <= number && number <= max;
    }
    internal static bool Same(object left, object right) { return Bytes(left).SequenceEqual(Bytes(right)); }

    private static void Canonical(StringBuilder buffer, object value, int depth)
    {
        Require(depth <= 128, "CONTROL_DEPTH");
        if (value == null) { buffer.Append("null"); return; }
        if (value is string) {
            string body = (string)value;
            Utf8.GetByteCount(body);
            buffer.Append('"');
            foreach (char c in body) {
                if (c < ' ') buffer.Append(@"\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else { if (c == '"' || c == '\\') buffer.Append('\\'); buffer.Append(c); }
            }
            buffer.Append('"');
        } else if (value is bool) buffer.Append((bool)value ? "true" : "false");
        else if (Integer(value, -SafeInteger, SafeInteger)) buffer.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
        else if (value is Dictionary<string, object>) {
            var obj = (Dictionary<string, object>)value;
            buffer.Append('{');
            bool first = true;
            foreach (string key in obj.Keys.OrderBy(key => key, StringComparer.Ordinal)) {
                if (!first) buffer.Append(',');
                first = false;
                Canonical(buffer, key, depth + 1);
                buffer.Append(':');
                Canonical(buffer, obj[key], depth + 1);
            }
            buffer.Append('}');
        } else if (value is IList) {
            buffer.Append('[');
            bool first = true;
            foreach (object item in (IList)value) {
                if (!first) buffer.Append(',');
                first = false;
                Canonical(buffer, item, depth + 1);
            }
            buffer.Append(']');
        } else throw new InvalidDataException("CONTROL_SCALAR");
    }

    private sealed class Reader
    {
        private readonly string source;
        private int at;
        internal Reader(string source, int limit)
        {
            Require(source != null && source.Length <= limit && Utf8.GetByteCount(source) <= limit, "CONTROL_SIZE");
            this.source = source;
        }
        internal bool End { get { return at == source.Length; } }
        internal void Space()
        {
            while (!End && (source[at] == ' ' || source[at] == '\t' || source[at] == '\r' || source[at] == '\n')) at++;
        }
        private bool Eat(char c)
        {
            if (End || source[at] != c) return false;
            at++;
            return true;
        }
        private void Expect(char c) { Require(Eat(c), "CONTROL_JSON"); }
        internal object Value(int depth)
        {
            Space();
            Require(!End && depth <= 128, "CONTROL_JSON");
            if (Eat('{')) {
                var obj = Obj();
                Space();
                if (Eat('}')) return obj;
                do {
                    Space();
                    string key = ReadString();
                    Require(!obj.ContainsKey(key), "CONTROL_DUPLICATE_KEY");
                    Space();
                    Expect(':');
                    obj.Add(key, Value(depth + 1));
                    Space();
                } while (Eat(','));
                Expect('}');
                return obj;
            }
            if (Eat('[')) {
                var array = new List<object>();
                Space();
                if (Eat(']')) return array;
                do { array.Add(Value(depth + 1)); Space(); } while (Eat(','));
                Expect(']');
                return array;
            }
            char start = source[at];
            if (start == '"') return ReadString();
            if (start == 't') { Literal("true"); return true; }
            if (start == 'f') { Literal("false"); return false; }
            if (start == 'n') { Literal("null"); return null; }
            int begin = at;
            Eat('-');
            if (!Eat('0')) while (!End && source[at] >= '0' && source[at] <= '9') at++;
            long number;
            if (!Int64.TryParse(source.Substring(begin, at - begin), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out number) ||
                number < -SafeInteger || number > SafeInteger) throw new InvalidDataException("CONTROL_INTEGER");
            return number;
        }
        private void Literal(string value)
        {
            Require(at + value.Length <= source.Length && String.CompareOrdinal(source, at, value, 0, value.Length) == 0, "CONTROL_JSON");
            at += value.Length;
        }
        private string ReadString()
        {
            Expect('"');
            var value = new StringBuilder();
            while (!End) {
                if (Eat('"')) {
                    string text = value.ToString();
                    Utf8.GetByteCount(text);
                    return text;
                }
                char c = source[at++];
                Require(c >= ' ', "CONTROL_JSON");
                if (c != '\\') { value.Append(c); continue; }
                Require(!End, "CONTROL_JSON");
                c = source[at++];
                switch (c) {
                    case '"': case '\\': case '/': value.Append(c); break;
                    case 'b': value.Append('\b'); break;
                    case 'f': value.Append('\f'); break;
                    case 'n': value.Append('\n'); break;
                    case 'r': value.Append('\r'); break;
                    case 't': value.Append('\t'); break;
                    case 'u':
                        int code;
                        if (at + 4 > source.Length ||
                            !Int32.TryParse(source.Substring(at, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code))
                            throw new InvalidDataException("CONTROL_JSON");
                        value.Append((char)code);
                        at += 4;
                        break;
                    default: throw new InvalidDataException("CONTROL_JSON");
                }
            }
            throw new InvalidDataException("CONTROL_JSON");
        }
    }
}

internal static class ControlFrame
{
    internal static async Task<Dictionary<string, object>> Read(Stream pipe, CancellationToken token, bool bounded = false)
    {
        byte[] prefix = new byte[4];
        await ReadExact(pipe, prefix, 0, bounded ? 1 : 4, token).ConfigureAwait(false);
        if (!bounded) return await Body(pipe, prefix, token).ConfigureAwait(false);
        // An idle producer may wait indefinitely. A partial frame gets a finite deadline.
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token)) {
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            using (timeout.Token.Register(pipe.Dispose)) {
                await ReadExact(pipe, prefix, 1, 4, timeout.Token).ConfigureAwait(false);
                return await Body(pipe, prefix, timeout.Token).ConfigureAwait(false);
            }
        }
    }
    private static async Task<Dictionary<string, object>> Body(Stream pipe, byte[] prefix, CancellationToken token)
    {
        uint size = (uint)(prefix[0] | (prefix[1] << 8) | (prefix[2] << 16) | (prefix[3] << 24));
        ControlJson.Require(size >= 1 && size <= ControlJson.Limit, "CONTROL_FRAME_SIZE");
        var payload = new byte[size];
        try {
            await ReadExact(pipe, payload, 0, payload.Length, token).ConfigureAwait(false);
            return ControlJson.Parse(ControlJson.Utf8.GetString(payload));
        } finally { Array.Clear(payload, 0, payload.Length); }
    }
    internal static async Task Write(Stream pipe, Dictionary<string, object> value, CancellationToken token)
    {
        byte[] payload = ControlJson.Bytes(value);
        try {
            ControlJson.Require(payload.Length <= ControlJson.Limit, "CONTROL_FRAME_SIZE");
            byte[] prefix = { (byte)payload.Length, (byte)(payload.Length >> 8), 0, 0 };
            await pipe.WriteAsync(prefix, 0, 4, token).ConfigureAwait(false);
            await pipe.WriteAsync(payload, 0, payload.Length, token).ConfigureAwait(false);
        } finally { Array.Clear(payload, 0, payload.Length); }
    }
    private static async Task ReadExact(Stream pipe, byte[] bytes, int offset, int end, CancellationToken token)
    {
        while (offset < end) {
            int read = await pipe.ReadAsync(bytes, offset, end - offset, token).ConfigureAwait(false);
            if (read == 0) throw new EndOfStreamException("CONTROL_EOF");
            offset += read;
        }
    }
}


internal static class SetupCatalogue
{
    internal static bool Text(object value, int min = 1)
    {
        string text = value as string;
        return text != null && text.Length >= min && text.Count(c => !Char.IsLowSurrogate(c)) <= 128 && ControlJson.Utf8.GetByteCount(text) <= 512 &&
            !text.Any(c => Char.IsControl(c) || c == '<' || c == '>' || c == '\u2028' || c == '\u2029') && !Sensitive(text);
    }
    internal static bool Sensitive(string text)
    {
        return Regex.IsMatch(text, @"(?i)(https?://|bearer\s|-----BEGIN|\b(?:sk-|gh[pousr]_|github_pat_|ya29\.|eyJ)[A-Za-z0-9._-]{16,}|[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})",
            RegexOptions.CultureInvariant);
    }
    internal static bool Slug(object value) { return ControlJson.Match(value, @"\A[a-z0-9][a-z0-9-]{1,40}\z"); }
    internal static bool Hostname(object value) { return ControlJson.Match(value, @"\A(?=.{1,253}\z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z"); }
    internal static bool FixedCode(object value) { return ControlJson.Match(value, @"\A[a-z][a-z0-9.-]{0,63}\z"); }

    internal static void Choices(Dictionary<string, object> choices)
    {
        ControlJson.Fields(choices, "schema", "revision", "displayName", "slug", "ocr", "folderSelection", "answerModel");
        ControlJson.Require(ControlJson.Integer(choices["schema"], 2, 2) && Revision(choices["revision"]) &&
            Name(choices["displayName"]) && Slug(choices["slug"]) && choices["ocr"] is bool &&
            ControlJson.Enum(choices["answerModel"], "built-in", "paid-requested"), "CONTROL_CHOICES");
        var folder = ControlJson.Object(choices["folderSelection"]);
        if (folder.ContainsKey("mode") && ControlJson.Enum(folder["mode"], "skip")) ControlJson.Fields(folder, "mode");
        else {
            ControlJson.Fields(folder, "mode", "selectionId");
            ControlJson.Require(ControlJson.Enum(folder["mode"], "selected") && ControlJson.Id(folder["selectionId"]), "CONTROL_FOLDER");
        }
    }
    internal static bool Revision(object value) { return ControlJson.Integer(value, 1, Int32.MaxValue); }
    private static bool Name(object value) { return Text(value) && !String.IsNullOrWhiteSpace((string)value); }
    private static bool Digests(Dictionary<string, object> context, params string[] keys) { return keys.All(key => ControlJson.Digest(context[key])); }
    private static bool Ids(Dictionary<string, object> context, params string[] keys) { return keys.All(key => ControlJson.Id(context[key])); }
    private static bool Identity(object value) { return ControlJson.Id(value); }
    private static bool NullableDate(object value)
    {
        DateTime date;
        return value == null || (ControlJson.Match(value, @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}\z") &&
            DateTime.TryParseExact((string)value, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out date));
    }

    internal static void ValidatePrompt(PromptRequest prompt)
    {
        var context = prompt.Context;
        bool valid;
        switch (prompt.Key) {
            case "setup.welcome":
                ControlJson.Fields(context, "scopeDigest"); valid = Digests(context, "scopeDigest"); break;
            case "windows.ready":
                ControlJson.Fields(context, "tool", "publisherVerified");
                valid = ControlJson.Enum(context["tool"], "node", "git") && context["publisherVerified"] is bool; break;
            case "choices.review":
                ControlJson.Fields(context, "choices", "scopeDigest", "costRevision"); Choices(ControlJson.Object(context["choices"]));
                valid = Digests(context, "scopeDigest") && ControlJson.Digest(context["costRevision"]) &&
                    ControlJson.Same(ControlJson.Object(context["choices"])["revision"], prompt.Frame["revision"]); break;
            case "setup.name":
                ControlJson.Fields(context, "initial"); valid = Text(context["initial"], 0); break;
            case "setup.slug": case "slug.collision":
                ControlJson.Fields(context, "initial", "reasonCode");
                valid = (ControlJson.Enum(context["initial"], "") || Slug(context["initial"])) && ControlJson.Enum(context["reasonCode"], "initial", "collision", "unavailable"); break;
            case "setup.ocr": case "model.choice":
                ControlJson.Fields(context, "costRevision"); valid = ControlJson.Digest(context["costRevision"]); break;
            case "folder.select":
                ControlJson.Fields(context, "selectionId", "label");
                valid = (context["selectionId"] == null && context["label"] == null) || (Ids(context, "selectionId") && Text(context["label"])); break;
            case "folder.include":
                ControlJson.Fields(context, "selectionId", "includesSubfolders");
                valid = Ids(context, "selectionId") && Object.Equals(context["includesSubfolders"], true); break;
            case "folder.skip": ControlJson.Fields(context); valid = true; break;
            case "creation.approve": case "creation.resume":
                ControlJson.Fields(context, "accountId", "choicesDigest", "scopeDigest");
                valid = Identity(context["accountId"]) && Digests(context, "choicesDigest", "scopeDigest"); break;
            case "retry.proof": case "retry.record":
                ControlJson.Fields(context, "checkpointClass", "planDigest");
                valid = ControlJson.Enum(context["checkpointClass"], "fresh", "continue", "partial", "unknown") && Digests(context, "planDigest"); break;
            case "cloudflare.adopt": case "cloudflare.refresh":
                ControlJson.Fields(context, "accountId", "authAttempt"); valid = Identity(context["accountId"]) && Ids(context, "authAttempt"); break;
            case "cloudflare.account":
                ControlJson.Fields(context, "authAttempt", "choices", "page", "totalPages");
                var choices = context["choices"] as IList;
                valid = Ids(context, "authAttempt") && choices != null && choices.Count <= 25 &&
                    Revision(context["totalPages"]) && ControlJson.Integer(context["page"], 1, Convert.ToInt64(context["totalPages"], CultureInfo.InvariantCulture));
                if (valid) {
                    var ids = new HashSet<string>(StringComparer.Ordinal);
                    foreach (object option in choices) {
                        var item = ControlJson.Object(option);
                        ControlJson.Fields(item, "id", "label", "accountId");
                        valid = Ids(item, "id") && Text(item["label"]) && Identity(item["accountId"]) && ids.Add((string)item["id"]);
                        if (!valid) break;
                    }
                }
                break;
            case "cloudflare.paid":
                ControlJson.Fields(context, "accountId", "label", "authAttempt", "costRevision");
                valid = Identity(context["accountId"]) && Text(context["label"]) && Ids(context, "authAttempt") && ControlJson.Digest(context["costRevision"]); break;
            case "smoke.approve":
                ControlJson.Fields(context, "scopeDigest", "costRevision"); valid = Digests(context, "scopeDigest") && ControlJson.Digest(context["costRevision"]); break;
            case "host.approve":
                ControlJson.Fields(context, "accountId", "hostname", "planDigest");
                valid = Identity(context["accountId"]) && Hostname(context["hostname"]) && Digests(context, "planDigest"); break;
            case "passkey.choice":
                ControlJson.Fields(context, "hostname"); valid = Hostname(context["hostname"]); break;
            case "google.choice":
                ControlJson.Fields(context, "manifestIdentity"); valid = ControlJson.Digest(context["manifestIdentity"]); break;
            case "passkey.start":
                ControlJson.Fields(context, "hostname", "attempt"); valid = Hostname(context["hostname"]) && Ids(context, "attempt"); break;
            case "connection.preview": case "connection.replace":
                ControlJson.Fields(context, "manifestIdentity", "previewDigest", "summary");
                var summary = context["summary"] as IList;
                valid = ControlJson.Digest(context["manifestIdentity"]) && Digests(context, "previewDigest") && summary != null && summary.Count <= 25;
                if (valid) foreach (object entry in summary) {
                    var item = ControlJson.Object(entry);
                    ControlJson.Fields(item, "changeKind", "targetLabel");
                    valid = ControlJson.Enum(item["changeKind"], "add", "update", "replace", "remove", "unchanged") && Text(item["targetLabel"]);
                    if (!valid) break;
                }
                break;
            case "source.review":
                ControlJson.Fields(context, "sourceId", "scopeDigest", "previewRevision", "count", "from", "through", "costRevision");
                valid = ControlJson.Enum(context["sourceId"], "folder", "drive", "gmail", "calendar") && Digests(context, "scopeDigest") &&
                    Revision(context["previewRevision"]) && ControlJson.Digest(context["costRevision"]) &&
                    (context["count"] == null || ControlJson.Integer(context["count"], 0, 9007199254740991L)) &&
                    NullableDate(context["from"]) && NullableDate(context["through"]) &&
                    (context["from"] == null || context["through"] == null || String.CompareOrdinal((string)context["from"], (string)context["through"]) <= 0); break;
            case "answer.check":
                ControlJson.Fields(context, "answerReceipt", "sourceReceipt"); valid = Ids(context, "answerReceipt", "sourceReceipt"); break;
            case "claude.checkup":
                ControlJson.Fields(context, "reason");
                valid = ControlJson.Enum(context["reason"], "timed-out", "unverified"); break;
            case "doctor.action":
                ControlJson.Fields(context, "toolVersion", "stateId");
                valid = ControlJson.Build(context["toolVersion"]) && FixedCode(context["stateId"]); break;
            case "help.send": throw new InvalidDataException("CONTROL_LOCAL_HELP");
            default: throw new InvalidDataException("CONTROL_KEY");
        }
        ControlJson.Require(valid, "CONTROL_CONTEXT");
    }

    internal static bool Reply(PromptRequest pending, PromptReply reply, string technicalReview)
    {
        foreach (string field in new[] { "run", "lease", "seq", "request", "key", "revision", "binding" })
            if (!ControlJson.Same(pending.Frame[field], reply.Frame[field])) return false;
        string action = reply.Action;
        object value = reply.Frame["value"];
        var c = pending.Context;
        if (action == "pause") return value == null;
        switch (pending.Key) {
            case "setup.welcome": case "creation.approve": case "creation.resume": case "cloudflare.adopt": case "cloudflare.refresh":
            case "smoke.approve": case "host.approve": case "connection.preview": case "connection.replace":
            case "source.review": case "doctor.action":
                return YesOrDecline(action, value);
            case "windows.ready":
                return action == "approve" ? Object.Equals(c["publisherVerified"], true) && Object.Equals(value, true) : action == "decline" && value == null;
            case "choices.review": return action == "approve" ? Object.Equals(value, true) : action == "edit" && value == null;
            case "setup.name": return action == "submit" && Name(value);
            case "setup.slug": case "slug.collision": return action == "submit" && Slug(value);
            case "setup.ocr": return action == "submit" && value is bool;
            case "folder.select":
                return action == "include" ? c["selectionId"] != null && Object.Equals(value, c["selectionId"]) : action == "skip" && value == null;
            case "folder.include": return YesOrDecline(action, value) || (action == "edit" && value == null);
            case "folder.skip": return action == "skip" ? Object.Equals(value, true) : action == "edit" && value == null;
            case "retry.proof": case "retry.record":
                return action == "reviewed-continue" ? Object.Equals(technicalReview, c["planDigest"]) && Object.Equals(value, true) : action == "help" && value == null;
            case "cloudflare.account":
                if (action == "switch") return value == null;
                if (action == "page") return ControlJson.Integer(value, 1, Convert.ToInt64(c["totalPages"], CultureInfo.InvariantCulture));
                return action == "submit" && ((IList)c["choices"]).Cast<Dictionary<string, object>>().Any(item => Object.Equals(item["id"], value));
            case "cloudflare.paid": return action == "paid" ? Object.Equals(value, true) :
                ControlJson.Enum(action, "free", "decline", "switch") && value == null;
            case "passkey.choice": case "google.choice": case "claude.checkup": return (action == "open" || action == "later") && value == null;
            case "passkey.start": return action == "open" && value == null;
            case "model.choice": return action == "skip" ? ControlJson.Enum(value, "built-in") : action == "submit" && (ControlJson.Enum(value, "paid-requested") || AnthropicClipboardKey.Valid(value as string));
            case "answer.check": return action == "matched" ? Object.Equals(value, true) : action == "needs-help" && value == null;
            default: return false;
        }
    }
    private static bool YesOrDecline(string action, object value)
    {
        return action == "approve" ? Object.Equals(value, true) : action == "decline" && value == null;
    }
}

internal sealed class PromptRequest
{
    internal readonly Dictionary<string, object> Frame, Context;
    internal string Key { get { return (string)Frame["key"]; } }
    internal PromptRequest(Dictionary<string, object> frame)
    {
        ControlJson.Fields(frame, "v", "type", "run", "lease", "seq", "request", "key", "revision", "binding", "context");
        ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2) && ControlJson.Enum(frame["type"], "prompt") &&
            ControlJson.Id(frame["run"]) && ControlJson.Id(frame["lease"]) && SetupCatalogue.Revision(frame["seq"]) &&
            ControlJson.Id(frame["request"]) && SetupCatalogue.FixedCode(frame["key"]) && SetupCatalogue.Revision(frame["revision"]) &&
            ControlJson.Digest(frame["binding"]), "CONTROL_PROMPT");
        Frame = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(frame)));
        Context = ControlJson.Object(Frame["context"]);
        SetupCatalogue.ValidatePrompt(this);
    }
}
internal sealed class PromptReply
{
    internal readonly Dictionary<string, object> Frame;
    internal string Action { get { return (string)Frame["action"]; } }
    internal PromptReply(Dictionary<string, object> frame)
    {
        ControlJson.Fields(frame, "v", "type", "run", "lease", "seq", "request", "key", "revision", "binding", "action", "value");
        ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2) && ControlJson.Enum(frame["type"], "reply") &&
            ControlJson.Id(frame["run"]) && ControlJson.Id(frame["lease"]) && SetupCatalogue.Revision(frame["seq"]) &&
            ControlJson.Id(frame["request"]) && SetupCatalogue.FixedCode(frame["key"]) && SetupCatalogue.Revision(frame["revision"]) &&
            ControlJson.Digest(frame["binding"]), "CONTROL_REPLY");
        Frame = ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(frame)));
    }
}


internal sealed class SetupBroker : IDisposable
{
    private readonly object gate = new object();
    private readonly CancellationTokenSource lifetime = new CancellationTokenSource();
    private readonly List<NamedPipeServerStream> pipes = new List<NamedPipeServerStream>();
    private readonly HashSet<string> used = new HashSet<string>(StringComparer.Ordinal);
    private readonly Dictionary<int, Producer> producers = new Dictionary<int, Producer>();
    private readonly Func<long> now;
    private readonly ProviderSurface provider;
    private readonly bool requireUpdateProof, passkeyOnly;
    private string resolvedUpdateVersion;
    private Producer next;
    private Lease active;
    private Pending pending;
    private ProviderOperation operation, wranglerCallback;
    private ProcessIdentity navigationPeer;
    private int sequence;
    private bool paused, listening, completed;
    private bool handoffStarted;
    private string pauseReason;
    internal bool HandoffStarted { get { lock (gate) return handoffStarted; } }
    internal string PauseReason { get { lock (gate) return pauseReason; } }
    internal bool InvalidReceipt { get { lock (gate) return invalidReceipt; } }
    private bool invalidReceipt;
    private Dictionary<string, object> lastStatus, lastHeartbeat;
    internal Dictionary<string, object> LatestHeartbeat() { lock (gate) return lastHeartbeat; }
    internal bool Completed { get { lock (gate) return completed && !paused; } }
    internal int NextPromptSequence { get { lock (gate) return sequence; } }
    internal Dictionary<string, object> LatestStatus() { lock (gate) return lastStatus; }
    private long lastTick = -1, lastWorkTick = -1;
    internal readonly string PipeName = "financial-brain-setup-" + Guid.NewGuid().ToString("N");
    internal readonly string NavigationPipeName = "financial-brain-provider-" + Guid.NewGuid().ToString("N");
    internal readonly string Run, Build, Catalog;
    internal event Action<PromptRequest> Prompt;
    internal event Action PromptConsumed;
    internal event Action<Dictionary<string, object>> ControlChanged;
    internal event Action<string> Paused;
    internal Func<PromptRequest, bool> PromptAllowed;
    internal Func<ProviderOperation, bool> OperationAllowed;
    internal Dictionary<string,string> OwnerGrant;

    private sealed class Producer
    {
        internal ProcessIdentity Identity;
        internal string Role;
        internal string TechnicalReview;
        internal int CancelledChild;
    }
    private sealed class Lease
    {
        internal readonly string Id = Guid.NewGuid().ToString("N");
        internal Producer Producer;
        internal NamedPipeServerStream Pipe;
        internal string UpdateHostname;
        internal string UpdateDaily;
        internal int UpdatePhase = -1;
        internal bool GrantIssued;
    }
    private sealed class Pending
    {
        internal PromptRequest Request;
        internal readonly TaskCompletionSource<PromptReply> Reply = new TaskCompletionSource<PromptReply>(TaskCreationOptions.RunContinuationsAsynchronously);
        internal bool Issued;
    }

    internal SetupBroker(string run, string build, string catalog, Func<long> clock, ProviderSurface provider = null,
        int firstSequence = 1) : this(run, build, catalog, clock, provider, firstSequence, false, false) { }

    internal SetupBroker(string run, string build, string catalog, Func<long> clock, ProviderSurface provider,
        int firstSequence, bool requireUpdateProof, bool passkeyOnly)
    {
        ControlJson.Require(ControlJson.Id(run) && ControlJson.Build(build) && ControlJson.Digest(catalog), "CONTROL_IDENTITY");
        Run = run; Build = build; Catalog = catalog; now = clock; this.provider = provider; sequence = firstSequence;
        this.requireUpdateProof = requireUpdateProof; this.passkeyOnly = passkeyOnly;
    }

    internal void Start()
    {
        lock (gate) {
            ControlJson.Require(!listening && !paused, "CONTROL_LISTEN");
            listening = true;
            Listen(PipeName, Serve);
            if (provider != null) Listen(NavigationPipeName, Navigate);
        }
    }
    internal void RegisterKit(ProcessIdentity identity)
    {
        lock (gate) {
            ControlJson.Require(!paused && producers.Count == 0, "CONTROL_REGISTER");
            next = new Producer { Identity = identity, Role = "kit" };
            producers.Add(identity.Pid, next);
        }
        CheckNegotiation(identity);
    }
    private async void CheckNegotiation(ProcessIdentity identity)
    {
        try { await Task.Delay(TimeSpan.FromSeconds(90), lifetime.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) { return; }
        bool missing;
        lock (gate) missing = !paused && next != null && next.Identity.Matches(identity);
        if (missing) Pause("startup-timeout");
    }
    // The reviewed native launch adapter registers a handle identity. A hello cannot register itself.
    internal void RegisterHandoff(ProcessIdentity child, string role, string technicalReview = null)
    {
        lock (gate) {
            ControlJson.Require(!paused && pending == null && operation == null && active != null && next == null &&
                producers.Count < 8 && ControlJson.Enum(role, "cli", "provider"), "CONTROL_HANDOFF");
            ProcessIdentity parent = active.Producer.Identity;
            ControlJson.Require(child.ParentPid == parent.Pid && child.Created >= parent.Created &&
                parent.Matches(ProcessIdentity.Read(parent.Pid)) && child.Matches(ProcessIdentity.Read(child.Pid)), "CONTROL_ANCESTRY");
            next = new Producer { Identity = child, Role = role, TechnicalReview = technicalReview };
            producers.Add(child.Pid, next);
        }
        CheckNegotiation(child);
    }
    internal void ReturnLease(ProcessIdentity parent)
    {
        lock (gate) {
            Producer registered;
            ControlJson.Require(!paused && pending == null && operation == null && next == null && active != null &&
                active.Producer.Identity.ParentPid == parent.Pid && producers.TryGetValue(parent.Pid, out registered) &&
                registered.Identity.Matches(parent) && parent.Matches(ProcessIdentity.Read(parent.Pid)), "CONTROL_HANDOFF");
            next = producers[parent.Pid];
            producers.Remove(active.Producer.Identity.Pid);
        }
        CheckNegotiation(parent);
    }
    internal void RegisterNavigationPeer(ProcessIdentity child)
    {
        lock (gate) {
            ControlJson.Require(!paused && active != null && operation != null && navigationPeer == null &&
                child.ParentPid == active.Producer.Identity.Pid && child.Created >= active.Producer.Identity.Created &&
                active.Producer.Identity.Matches(ProcessIdentity.Read(child.ParentPid)) &&
                child.Matches(ProcessIdentity.Read(child.Pid)), "CONTROL_NAV_PEER");
            navigationPeer = child;
        }
    }

    internal const string FirstFilesDisclosure =
        "Load your chosen folder and its subfolders. Setup checks the first batch and can load the rest after you finish.";

    internal Task<PromptReply> AskAsync(PromptRequest request, CancellationToken token)
    {
        Pending answer;
        lock (gate) {
            RequireTurn(request.Frame);
            ControlJson.Require((request.Key != "doctor.action" || PromptAllowed != null) && (PromptAllowed == null || PromptAllowed(request)), "CONTROL_PROMPT_SCOPE");
            // Keep a private copy even when the UI adapter receives a display snapshot.
            answer = new Pending { Request = new PromptRequest(request.Frame) };
            pending = answer;
        }
        if (request.Key == "source.review" && active != null && active.Producer.Role == "cli" &&
            !Object.Equals(ControlJson.Binding(FirstFilesDisclosure), request.Context["scopeDigest"])) {
            Project(ControlJson.Obj("type", "disclosures", "run", Run, "entries", new[] {
                ControlJson.Obj("digest", request.Context["scopeDigest"], "text", "Use the selected source and the range shown here.")
            }));
        }
        if (Prompt != null) Prompt(request);
        return AwaitAnswer(answer, token);
    }

    private async Task<PromptReply> AwaitAnswer(Pending answer, CancellationToken token)
    {
        using (token.Register(() => Pause("control-lost"))) return await answer.Reply.Task.ConfigureAwait(false);
    }

    internal bool Submit(PromptReply answer)
    {
        lock (gate) {
            if (paused || pending == null || pending.Issued || active == null ||
                !SetupCatalogue.Reply(pending.Request, answer, active.Producer.TechnicalReview)) return false;
            if (pending.Request.Key == "answer.check" && answer.Action == "matched" && !answerPresented) return false;
            pending.Issued = true;
            pending.Reply.TrySetResult(answer);
            return true;
        }
    }

    internal void Pause(string reason)
    {
        Pause(reason, false);
    }
    private void Pause(string reason, bool badReceipt)
    {
        NamedPipeServerStream[] close;
        lock (gate) {
            if (paused) return;
            paused = true;
            pauseReason = reason;
            invalidReceipt = badReceipt;
            active = null; next = null; navigationPeer = null; operation = wranglerCallback = null;
            if (pending != null) {
                if (pending.Request.Key == "model.choice" && pending.Reply.Task.Status == TaskStatus.RanToCompletion)
                    pending.Reply.Task.Result.Frame["value"] = null;
                pending.Reply.TrySetCanceled();
            }
            pending = null;
            close = pipes.ToArray();
        }
        lifetime.Cancel();
        foreach (var pipe in close) pipe.Dispose();
        if (provider != null) provider.Cancel();
        if (Paused != null) Paused(reason);
    }
    public void Dispose() { Pause("control-lost"); }

    private void RequireTurn(Dictionary<string, object> frame)
    {
        ControlJson.Require(!paused && !completed && pending == null && operation == null && active != null && next == null &&
            Object.Equals(frame["run"], Run) && Object.Equals(frame["lease"], active.Id) &&
            ControlJson.Integer(frame["seq"], sequence, sequence) && used.Count < 4096 &&
            used.Add((string)frame["request"]), "CONTROL_TURN");
    }

    private void RequireLease(Dictionary<string, object> frame, Lease owner)
    {
        ControlJson.Require(!paused && active == owner && Object.Equals(frame["run"], Run) &&
            Object.Equals(frame["lease"], owner.Id) && owner.Producer.Identity.Matches(ProcessIdentity.Read(owner.Producer.Identity.Pid)),
            "CONTROL_LEASE");
    }

    private Dictionary<string, object> NextSequence(Lease owner)
    {
        ControlJson.Require(sequence < Int32.MaxValue, "CONTROL_SEQUENCE");
        return ControlJson.Obj("v", 2, "type", "lease-ready", "run", Run, "lease", owner.Id, "nextSeq", ++sequence);
    }

    private async Task Serve(NamedPipeServerStream pipe)
    {
        Lease owner = null;
        try {
            ProcessIdentity peer = LocalPipe.Peer(pipe);
            lock (gate) ControlJson.Require(next != null && next.Identity.Matches(peer), "CONTROL_PEER");
            var hello = await InitialFrame(pipe).ConfigureAwait(false);
            ControlJson.Fields(hello, "v", "type", "run", "build", "catalog", "producer");
            Lease previous;
            Dictionary<string, object> ack;
            int cancelledChild;
            lock (gate) {
                ControlJson.Require(!paused && next != null && next.Identity.Matches(peer) && pending == null && operation == null &&
                    peer.Matches(ProcessIdentity.Read(peer.Pid)) && ControlJson.Integer(hello["v"], 2, 2) &&
                    ControlJson.Enum(hello["type"], "hello") && Object.Equals(hello["run"], Run) &&
                    Object.Equals(hello["build"], Build) && Object.Equals(hello["catalog"], Catalog) &&
                    Object.Equals(hello["producer"], next.Role), "CONTROL_HELLO");
                previous = active;
                owner = active = new Lease { Producer = next, Pipe = pipe };
                cancelledChild = next.CancelledChild;
                next.CancelledChild = 0;
                // Mark before writing: a failed write can still have delivered the grant.
                handoffStarted = true;
                next = null;
                lastStatus = lastHeartbeat = null;
                ack = ControlJson.Obj("v", 2, "type", "hello-ack", "run", Run, "build", Build, "catalog", Catalog,
                    "lease", owner.Id, "nextSeq", sequence);
#if SETUP_TEST
                if (owner.Producer.Role == "cli" && TestSetup.Active != null)
                    ack["testSession"] = ControlJson.Obj("schema", 1, "accountId", TestSetup.Active.AccountId);
#endif
            }
            if (previous != null) previous.Pipe.Dispose();
            // Private wrapper receipt, never projected to the page or accepted
            // from a producer. Only the registered kit can reclaim this turn.
            if (cancelledChild != 0)
                await ControlFrame.Write(pipe, ControlJson.Obj("v", 2, "type", "producer-cancelled", "run", Run,
                    "build", Build, "catalog", Catalog, "provider", "google", "pid", cancelledChild), lifetime.Token).ConfigureAwait(false);
            // Only advertise availability on the authenticated CLI lease. The
            // page sees the original acknowledgement, never the private copy.
            var wireAck = ack;
            if (OwnerGrant != null && owner.Producer.Role == "cli")
                wireAck = new Dictionary<string,object>(ack) { {"ownerCloudflare", true} };
            await ControlFrame.Write(pipe, wireAck, lifetime.Token).ConfigureAwait(false);
#if SETUP_TEST
            // The account marker goes to the registered CLI only, never to the page.
            if (ack.ContainsKey("testSession")) { ack = new Dictionary<string, object>(ack); ack.Remove("testSession"); }
#endif
            Project(ack);
            await Exchange(pipe, owner).ConfigureAwait(false);
        } catch (Exception error) {
            if (owner != null) {
                bool lost;
                lock (gate) lost = active == owner && next == null && !completed;
                bool malformed = error is InvalidDataException || error is DecoderFallbackException;
                string reason = lost ? LostReason(owner, malformed) : null;
                // The exit check can wait up to 2 s; the lease must still be this owner's.
                if (lost) lock (gate) lost = active == owner && next == null && !completed;
                if (lost) Pause(reason, malformed);
            }
        }
    }

    // A product CLI that ended (its own error, or killed) closes its pipe end. That is
    // an exited helper, not a lost control channel. Malformed frames stay control-lost.
    private static string LostReason(Lease owner, bool malformed)
    {
        if (malformed || owner.Producer.Role != "cli") return "control-lost";
        try { return owner.Producer.Identity.ExitedWithin(2000) ? "engine-exited" : "control-lost"; }
        catch { return "control-lost"; }
    }

    private async Task<Dictionary<string, object>> InitialFrame(NamedPipeServerStream pipe)
    {
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token)) {
            timeout.CancelAfter(TimeSpan.FromSeconds(10));
            using (timeout.Token.Register(pipe.Dispose))
                return await ControlFrame.Read(pipe, timeout.Token).ConfigureAwait(false);
        }
    }

    private Task<Dictionary<string, object>> ReadNext(NamedPipeServerStream pipe)
    {
        return ControlFrame.Read(pipe, lifetime.Token, true);
    }

    private void Project(Dictionary<string, object> frame)
    {
        if (ControlChanged != null) ControlChanged(frame);
    }

    private async Task Exchange(NamedPipeServerStream pipe, Lease owner)
    {
        var reading = ReadNext(pipe);
        while (!lifetime.IsCancellationRequested) {
            var frame = await reading.ConfigureAwait(false);
            lock (gate) RequireLease(frame, owner);
            ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2) && frame["type"] is string, "CONTROL_TYPE");
            switch ((string)frame["type"]) {
                case "owner-cloudflare":
                    ControlJson.Fields(frame, "v", "type", "run", "lease");
                    ControlJson.Require(OwnerGrant != null && owner.Producer.Role == "cli" && !owner.GrantIssued,
                        "CONTROL_LEASE");
                    owner.GrantIssued = true;
                    // This reply has no Project path. ControlFrame clears its wire buffer.
                    await ControlFrame.Write(pipe, ControlJson.Obj("v", 2, "type", "owner-cloudflare",
                        "run", Run, "lease", owner.Id, "grant", ControlJson.Obj("mode", OwnerGrant["mode"],
                            "accountId", OwnerGrant["accountId"], "token", OwnerGrant["token"])), lifetime.Token).ConfigureAwait(false);
                    break;
                case "producer-handoff":
                    ControlJson.Fields(frame, "v", "type", "run", "lease", "pid");
                    ControlJson.Require(owner.Producer.Role == "kit" && ControlJson.Integer(frame["pid"], 1, Int32.MaxValue), "CONTROL_HANDOFF");
                    var child = ProcessIdentity.Read(Convert.ToInt32(frame["pid"], CultureInfo.InvariantCulture));
                    RegisterHandoff(child, "cli");
                    await ControlFrame.Write(pipe, ControlJson.Obj("v", 2, "type", "producer-handoff-ack",
                        "run", Run, "lease", owner.Id, "pid", child.Pid), lifetime.Token).ConfigureAwait(false);
                    break;
                case "producer-return":
                    ControlJson.Fields(frame, "v", "type", "run", "lease");
                    ControlJson.Require(owner.Producer.Role == "cli", "CONTROL_HANDOFF");
                    ReturnLease(ProcessIdentity.Read(owner.Producer.Identity.ParentPid));
                    await ControlFrame.Write(pipe, ControlJson.Obj("v", 2, "type", "producer-return-ack",
                        "run", Run, "lease", owner.Id), lifetime.Token).ConfigureAwait(false);
                    return;
                case "prompt":
                    var question = new PromptRequest(frame);
                    var answer = AskAsync(question, lifetime.Token);
                    reading = await Until(pipe, owner, answer).ConfigureAwait(false);
                    var answered = (await answer.ConfigureAwait(false)).Frame;
                    try { await ControlFrame.Write(pipe, answered, lifetime.Token).ConfigureAwait(false); }
                    finally { if (question.Key == "model.choice") answered["value"] = null; }
                    var consumed = await ReadConsumed(pipe, owner, reading).ConfigureAwait(false);
                    Dictionary<string, object> grant = Consume(owner, consumed);
                    Project(consumed);
                    if (grant == null) { Pause("control-lost"); return; }
                    await ControlFrame.Write(pipe, grant, lifetime.Token).ConfigureAwait(false);
                    Project(grant);
                    if (PromptConsumed != null) PromptConsumed();
                    break;
                case "heartbeat": case "status": AcceptStatus(frame, owner); break;
                case "setup-update-progress": AcceptUpdateProgress(frame, owner); break;
                case "journey-presentation": ProjectJourney(frame, owner); break;
                case "operation-open":
                    reading = await RunOperation(pipe, owner, frame).ConfigureAwait(false);
                    if (reading == null) return; // Google cancellation retired this producer.
                    continue;
                default: throw new InvalidDataException("CONTROL_TYPE");
            }
            reading = ReadNext(pipe);
        }
    }

    private async Task<Task<Dictionary<string, object>>> Until(NamedPipeServerStream pipe, Lease owner, Task answer,
        ProviderOperation request = null, TaskCompletionSource<VerifiedOperationResult> productProof = null)
    {
        var reading = ReadNext(pipe);
        while (true) {
            await Task.WhenAny(answer, reading).ConfigureAwait(false);
            if (!reading.IsCompleted) return reading;
            var interim = await reading.ConfigureAwait(false);
            lock (gate) RequireLease(interim, owner);
            if (productProof != null && ControlJson.Enum(interim["type"], "operation-result")) {
                ControlJson.Fields(interim, "v", "type", "run", "lease", "request", "operation", "binding", "result", "reason");
                var candidate = new VerifiedOperationResult(request, (string)interim["result"], (string)interim["reason"]);
                ControlJson.Require(ControlJson.Integer(interim["v"], 2, 2) &&
                    new[] { "run", "lease", "request", "operation", "binding" }.All(key => Object.Equals(interim[key], candidate.Frame[key])) &&
                    productProof.TrySetResult(candidate), "CONTROL_PROVIDER_PROOF");
            } else if (ControlJson.Enum(interim["type"], "journey-presentation")) ProjectJourney(interim, owner);
            else AcceptStatus(interim, owner);
            reading = ReadNext(pipe);
        }
    }

    private Dictionary<string, object> Consume(Lease owner, Dictionary<string, object> frame)
    {
        ControlJson.Fields(frame, "v", "type", "run", "lease", "seq", "request", "outcome");
        lock (gate) {
            RequireLease(frame, owner);
            ControlJson.Require(pending != null && pending.Issued &&
                ControlJson.Integer(frame["v"], 2, 2) && ControlJson.Enum(frame["type"], "consumed") &&
                ControlJson.Integer(frame["seq"], sequence, sequence) && Object.Equals(frame["request"], pending.Request.Frame["request"]) &&
                ControlJson.Enum(frame["outcome"], "accepted", "declined", "paused", "invalid"), "CONTROL_CONSUMED");
            string submitted = pending.Reply.Task.Result.Action;
            string expected = ControlJson.Enum(submitted, "decline", "free", "cancel") ? "declined" :
                ControlJson.Enum(submitted, "help", "needs-help", "pause") ? "paused" : "accepted";
            ControlJson.Require(Object.Equals(frame["outcome"], expected) || ControlJson.Enum(frame["outcome"], "invalid"), "CONTROL_CONSUMED");
            if (expected == "paused" || ControlJson.Enum(frame["outcome"], "invalid")) return null;
            if (pending.Request.Key == "passkey.start" && submitted == "open") {
                passkeyBinding = (string)pending.Request.Frame["binding"];
                passkeyHost = (string)ControlJson.Object(pending.Request.Frame["context"])["hostname"];
            }
            if (pending.Request.Key == "host.approve" && submitted == "approve")
                approvedHostname = (string)pending.Request.Context["hostname"];
            if (pending.Request.Key == "answer.check" && submitted == "matched" && answerPresented)
                checkedAnswer = (string)pending.Request.Context["answerReceipt"];
            if (pending.Request.Key == "answer.check") answerPresented = false;
            if (pending.Request.Key == "cloudflare.account" && submitted == "submit") {
                var options = (IList)pending.Request.Context["choices"];
                var selected = options.Cast<object>().Select(ControlJson.Object).Single(item =>
                    Object.Equals(item["id"], pending.Reply.Task.Result.Frame["value"]));
                cloudflareAccount = cloudflarePlanAccount = (string)selected["accountId"];
                cloudflarePlanLabel = (string)selected["label"];
                cloudflareAuthAttempt = (string)pending.Request.Context["authAttempt"];
            }
            if (pending.Request.Key == "cloudflare.paid") cloudflarePlanAccount = cloudflarePlanLabel = null;
            if (ControlJson.Enum(pending.Request.Key, "cloudflare.account", "cloudflare.paid") && submitted == "switch") {
                cloudflareAccount = cloudflareAuthAttempt = cloudflarePlanAccount = cloudflarePlanLabel = null;
            }
            pending = null;
            return NextSequence(owner);
        }
    }

    private async Task<Dictionary<string, object>> ReadConsumed(NamedPipeServerStream pipe, Lease owner,
        Task<Dictionary<string, object>> reading, ProviderOperation cancelledCallback = null)
    {
        while (true) {
            var frame = await reading.ConfigureAwait(false);
            lock (gate) RequireLease(frame, owner);
            if (ControlJson.Enum(frame["type"], "consumed")) return frame;
            if (cancelledCallback != null && ControlJson.Enum(frame["type"], "operation-result")) {
                // A producer result already in flight can cross native cancellation.
                ControlJson.Fields(frame, "v", "type", "run", "lease", "request", "operation", "binding", "result", "reason");
                ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2) &&
                    new[] { "run", "lease", "request", "operation", "binding" }.All(key =>
                        Object.Equals(frame[key], cancelledCallback.Frame[key])) &&
                    ControlJson.Enum(frame["result"], "verified", "cancelled", "failed") &&
                    ProviderOperation.KnownReason(frame["reason"]), "CONTROL_PROVIDER_PROOF");
                cancelledCallback = null;
            } else AcceptStatus(frame, owner);
            reading = ReadNext(pipe);
        }
    }

    private void AcceptStatus(Dictionary<string, object> frame, Lease owner)
    {
        ControlJson.Require(ControlJson.Integer(frame["v"], 2, 2), "CONTROL_STATUS");
        lock (gate) {
            RequireLease(frame, owner);
            if (ControlJson.Enum(frame["type"], "heartbeat")) {
                ControlJson.Fields(frame, "v", "type", "run", "lease", "tick");
                ControlJson.Require(ControlJson.Integer(frame["tick"], lastTick + 1, now()), "CONTROL_HEARTBEAT");
                lastTick = Convert.ToInt64(frame["tick"], CultureInfo.InvariantCulture);
                lastHeartbeat = frame;
                return;
            }
            ControlJson.Fields(frame, "v", "type", "run", "lease", "operation", "state", "reason", "workTick");
            ControlJson.Require(ControlJson.Enum(frame["type"], "status") && ProviderOperation.KnownStatusOperation(frame["operation"]) &&
                ControlJson.Enum(frame["state"], "running", "waiting", "verified", "paused", "failed") &&
                ProviderOperation.KnownReason(frame["reason"]) && ControlJson.Integer(frame["workTick"], Math.Max(0, lastWorkTick), now()), "CONTROL_STATUS");
            lastWorkTick = Convert.ToInt64(frame["workTick"], CultureInfo.InvariantCulture);
            lastStatus = frame;
            if (active != null && active.Producer.Role == "kit" && pending == null && operation == null &&
                ControlJson.Enum(frame["operation"], "setup") && ControlJson.Enum(frame["state"], "verified")) {
                ControlJson.Require(!requireUpdateProof || installationOperation != null || passkeyOnly && resolvedUpdateVersion != null,
                    "CONTROL_UPDATE_PROOF");
                completed = true;
            }
        }
        // Keep the two Claude milestones even when both arrive during one UI poll interval.
        if (ControlJson.Enum(frame["operation"], "claude", "doctor")) Project(frame);
    }

    private void AcceptUpdateProgress(Dictionary<string, object> frame, Lease owner)
    {
        var phases = new[] { "checking", "package-verified", "tools-staged", "installing", "readback", "verified" };
        string phase = frame["phase"] as string;
        int index = Array.IndexOf(phases, phase);
        bool verified = phase == "verified";
        if (verified) ControlJson.Fields(frame, "v", "type", "run", "lease", "phase", "version");
        else ControlJson.Fields(frame, "v", "type", "run", "lease", "phase");
        lock (gate) {
            RequireLease(frame, owner);
            ControlJson.Require(requireUpdateProof && owner.Producer.Role == "kit" && pending == null &&
                operation == null && index >= 0 && index > owner.UpdatePhase && (owner.UpdatePhase >= 0 || index == 0),
                "CONTROL_UPDATE_PROGRESS");
            owner.UpdatePhase = index;
            if (phase == "checking") resolvedUpdateVersion = null;
            if (verified) {
                string version = frame["version"] as string;
                ControlJson.Require(version != null && Regex.IsMatch(version, @"\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z"),
                    "CONTROL_UPDATE_PROOF");
                resolvedUpdateVersion = version;
            }
        }
        Project(ControlJson.Obj("type", "setup-update-progress", "run", Run, "phase", phase));
    }

    private async Task CancelGoogleChild(Lease owner, ProviderOperation request, VerifiedOperationResult result)
    {
        await Task.Run(() => {
            Producer parent = null;
            lock (gate) {
                RequireLease(request.Frame, owner);
                var child = owner.Producer.Identity;
                ControlJson.Require(operation == request && next == null && pending == null &&
                    owner.Producer.Role == "cli" && producers.TryGetValue(child.ParentPid, out parent) &&
                    parent.Role == "kit" && child.ParentPid == parent.Identity.Pid && child.Created >= parent.Identity.Created &&
                    parent.Identity.Matches(ProcessIdentity.Read(parent.Identity.Pid)) && sequence < Int32.MaxValue,
                    "CONTROL_GOOGLE_CANCEL");
                // Keep exit and lease return under one gate: WaitForExit in the
                // kit wakes immediately, and its hello must see the returned kit.
                child.StopOwned();
                ControlJson.Require(parent.Identity.Matches(ProcessIdentity.Read(parent.Identity.Pid)), "CONTROL_GOOGLE_CANCEL");
                // No receipt from the retired child can grant Google consent.
                // Clear the visible operation before a new kit hello is projected.
                Project(result.Frame);
                operation = wranglerCallback = null;
                navigationPeer = null;
                active = null;
                producers.Remove(child.Pid);
                ++sequence;
                parent.CancelledChild = child.Pid;
                next = parent;
            }
            owner.Pipe.Dispose();
            CheckNegotiation(parent.Identity);
        }).ConfigureAwait(false);
    }

    private async Task<Task<Dictionary<string, object>>> RunOperation(NamedPipeServerStream pipe, Lease owner, Dictionary<string, object> frame)
    {
        var request = new ProviderOperation(frame);
        TaskCompletionSource<VerifiedOperationResult> productProof = null;
        Task<VerifiedOperationResult> resultTask;
        lock (gate) {
            RequireLease(frame, owner);
            RequireTurn(frame);
            if (provider != null && owner.Producer.Role == "cli" && !provider.CanOpen(request))
                productProof = RegisterProductBrowser(request);
            ControlJson.Require(provider != null && OperationAllowed != null && OperationAllowed(request), "CONTROL_PROVIDER");
            operation = request;
            // Establish the surface before a navigation client can claim this operation.
            resultTask = provider.OpenAsync(request);
        }
        var reading = await Until(pipe, owner, resultTask, request, productProof).ConfigureAwait(false);
        var result = await resultTask.ConfigureAwait(false);
        if (request.Provider == "google" && result.Result == "cancelled" && productProof != null) {
            await CancelGoogleChild(owner, request, result).ConfigureAwait(false);
            return null;
        }
        bool callback;
        lock (gate) {
            RequireLease(frame, owner);
            ControlJson.Require(operation == request && result.Matches(request), "CONTROL_PROVIDER_PROOF");
            callback = wranglerCallback == request;
            navigationPeer = null;
        }
        await ControlFrame.Write(pipe, result.Frame, lifetime.Token).ConfigureAwait(false);
        var consumed = await ReadConsumed(pipe, owner, reading,
            callback && ControlJson.Enum(result.Result, "cancelled", "expired") ? request : null).ConfigureAwait(false);
        ControlJson.Fields(consumed, "v", "type", "run", "lease", "seq", "request", "outcome");
        string expected = result.Result == "verified" ? "accepted" : result.Result == "cancelled" ? "declined" :
            result.Result == "expired" && !callback ? "paused" : "invalid";
        Dictionary<string, object> grant;
        lock (gate) {
            RequireLease(consumed, owner);
            ControlJson.Require(operation == request && ControlJson.Integer(consumed["v"], 2, 2) &&
                ControlJson.Integer(consumed["seq"], sequence, sequence) && Object.Equals(consumed["request"], frame["request"]) &&
                (Object.Equals(consumed["outcome"], expected) || ControlJson.Enum(consumed["outcome"], "invalid")), "CONTROL_CONSUMED");
            operation = wranglerCallback = null;
            grant = NextSequence(owner);
        }
        Project(result.Frame);
        if (expected == "paused") { Pause("control-lost"); throw new OperationCanceledException(); }
        await ControlFrame.Write(pipe, grant, lifetime.Token).ConfigureAwait(false);
        Project(grant);
        return ReadNext(pipe);
    }

    private string passkeyHost;
    private string passkeyBinding;
    private string approvedHostname, checkedAnswer, cloudflarePlanAccount, cloudflarePlanUri, cloudflareAccount, cloudflareAuthAttempt, cloudflarePlanLabel;

    internal Uri CloudflareUpgrade(string request)
    {
        lock (gate) {
            if (paused || pending == null || pending.Issued || pending.Reply.Task.IsCompleted ||
                pending.Request.Key != "cloudflare.paid" || !Object.Equals(pending.Request.Frame["request"], request)) return null;
            var context = pending.Request.Context;
            if (cloudflareAccount == null || !Object.Equals(context["accountId"], cloudflareAccount) ||
                !Object.Equals(context["authAttempt"], cloudflareAuthAttempt)) return null;
            return new Uri(CloudflarePlanAddress(cloudflareAccount));
        }
    }

    private static string CloudflarePlanAddress(string account) {
        return "https://dash.cloudflare.com/?to=/" + account + "/workers/plans";
    }
    private bool answerPresented, checkedSource;
    private string installationOperation, installationHostname, installationAnswer;

    // The native Ready action owns this address, projected by the previous
    // broker. Bind a new finished helper before it accepts any producer.
    internal void BindFinishedBrain(Uri address)
    {
        lock (gate) {
            ControlJson.Require(!listening && !paused && active == null && pending == null &&
                approvedHostname == null && ProviderSurface.ValidHttps(address) &&
                address.AbsoluteUri == "https://" + address.IdnHost + "/", "CONTROL_FINISHED_HOST");
            approvedHostname = address.IdnHost;
        }
    }

    private void ProjectJourney(Dictionary<string, object> frame, Lease owner)
    {
        ControlJson.Fields(frame, "v", "type", "run", "lease", "payload");
        var payload = ControlJson.Object(frame["payload"]);
        lock (gate) {
            RequireLease(frame, owner);
            ControlJson.Require(owner.Producer.Role == "cli" && ControlJson.Integer(frame["v"], 2, 2) &&
                Object.Equals(payload["run"], Run), "CONTROL_JOURNEY");
            switch ((string)payload["type"]) {
                case "setup-update-proof":
                    ControlJson.Fields(payload, "type", "run", "hostname", "version", "status", "connection", "daily");
                    ControlJson.Require(requireUpdateProof && resolvedUpdateVersion != null && owner.UpdateHostname == null &&
                        pending == null && operation == null && SetupCatalogue.Hostname(payload["hostname"]) &&
                        (approvedHostname == null || Object.Equals(payload["hostname"], approvedHostname)) &&
                        Object.Equals(payload["version"], resolvedUpdateVersion) &&
                        ControlJson.Enum(payload["status"], "verified") && ControlJson.Enum(payload["connection"], "verified") &&
                        ControlJson.Enum(payload["daily"], "on", "absent"), "CONTROL_UPDATE_PROOF");
                    owner.UpdateHostname = (string)payload["hostname"];
                    owner.UpdateDaily = (string)payload["daily"];
                    return;
                case "creation-restored":
                    ControlJson.Fields(payload, "type", "run", "accountId", "hostname", "planDigest", "revision");
                    ControlJson.Require(pending == null && operation == null && ControlJson.Id(payload["accountId"]) &&
                        SetupCatalogue.Hostname(payload["hostname"]) && ControlJson.Digest(payload["planDigest"]) &&
                        SetupCatalogue.Revision(payload["revision"]), "CONTROL_JOURNEY");
                    break;
                case "source-receipts": {
                    ControlJson.Fields(payload, "type", "run", "operation", "provider", "rows");
                    var receipts = payload["rows"] as IList;
                    bool google = ControlJson.Enum(payload["provider"], "google");
                    ControlJson.Require(installationOperation != null && Object.Equals(payload["operation"], installationOperation) &&
                        (google || ControlJson.Enum(payload["provider"], "microsoft")) &&
                        receipts != null && receipts.Count > 0 && receipts.Count <= 3, "CONTROL_JOURNEY");
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    foreach (object entry in receipts) {
                        var item = ControlJson.Object(entry);
                        ControlJson.Fields(item, "sourceId", "loaded");
                        ControlJson.Require(item["loaded"] is bool && (google ?
                            ControlJson.Enum(item["sourceId"], "gmail", "calendar", "drive") :
                            ControlJson.Enum(item["sourceId"], "microsoft")) &&
                            seen.Add((string)item["sourceId"]), "CONTROL_JOURNEY");
                    }
                    break;
                }
                case "sources":
                    ControlJson.Fields(payload, "type", "run", "states");
                    var rows = payload["states"] as IList;
                    ControlJson.Require(rows != null && rows.Count == 4, "CONTROL_JOURNEY");
                    var ids = new HashSet<string>(StringComparer.Ordinal);
                    checkedSource = false;
                    bool pendingFolder = false;
                    foreach (object row in rows) {
                        var source = ControlJson.Object(row);
                        ControlJson.Fields(source, "sourceId", "selected", "phase", "accepted", "stored", "queryVisible",
                            "coverage", "remaining", "reasonCode");
                        ControlJson.Require(ControlJson.Enum(source["sourceId"], "folder", "drive", "gmail", "calendar") &&
                            ids.Add((string)source["sourceId"]), "CONTROL_JOURNEY");
                        if (!Object.Equals(source["selected"], true)) continue;
                        long minimum = ControlJson.Enum(source["sourceId"], "folder") ? 1 : 0;
                        bool loaded = ControlJson.Enum(source["phase"], "checked") && !Object.Equals(source["reasonCode"], "empty") &&
                            ControlJson.Integer(source["stored"], minimum, 9007199254740991L) &&
                            ControlJson.Same(source["stored"], source["accepted"]) && ControlJson.Same(source["stored"], source["queryVisible"]) &&
                            ControlJson.Integer(source["remaining"], 0, 0);
                        checkedSource |= loaded;
                        pendingFolder |= !loaded && minimum == 1;
                    }
                    checkedSource &= !pendingFolder;
                    break;
                case "answer-preview":
                    ControlJson.Fields(payload, "type", "run", "binding", "answerReceipt", "sourceReceipt", "question",
                        "figurePeriod", "coverage", "gaps", "estimates", "sourceCheck");
                    ControlJson.Require(pending != null && pending.Request.Key == "answer.check" &&
                        Object.Equals(payload["binding"], pending.Request.Frame["binding"]) &&
                        new[] { "answerReceipt", "sourceReceipt" }.All(key => Object.Equals(payload[key], pending.Request.Context[key])) &&
                        new[] { "question", "figurePeriod", "coverage", "gaps", "estimates", "sourceCheck" }.All(key =>
                            payload[key] is string && ((string)payload[key]).Length > 0 && ((string)payload[key]).Length <= 512 &&
                            !((string)payload[key]).Any(Char.IsControl)), "CONTROL_JOURNEY");
                    answerPresented = true;
                    break;
                case "finish-ready":
                    ControlJson.Require(!requireUpdateProof, "CONTROL_UPDATE_PROOF");
                    ControlJson.Fields(payload, "type", "run", "hostname", "answerReceipt", "reopenReceipt", "operation");
                    ControlJson.Require(pending == null && checkedSource && checkedAnswer != null &&
                        Object.Equals(payload["answerReceipt"], checkedAnswer) && SetupCatalogue.Hostname(payload["hostname"]) &&
                        (approvedHostname == null || Object.Equals(payload["hostname"], approvedHostname)) &&
                        ControlJson.Id(payload["reopenReceipt"]) && ControlJson.Id(payload["operation"]), "CONTROL_JOURNEY");
                    Project(ControlJson.Obj("type", "operations", "run", Run, "allowedOperations", new[] {
                        ControlJson.Obj("operation", payload["operation"], "view", "finish", "provider", "brain", "mode", "browser")
                    }));
                    break;
                case "installation-finish": {
                    object proofDaily;
                    string dailyState = payload.TryGetValue("daily", out proofDaily)
                        ? ControlJson.Object(proofDaily)["state"] as string : "absent";
                    ControlJson.Require(!requireUpdateProof || (Object.Equals(owner.UpdateHostname, payload["hostname"]) &&
                        ControlJson.Enum(payload["connection"], "verified") && owner.UpdateDaily == dailyState),
                        "CONTROL_UPDATE_PROOF");
                    var finishFields = new Dictionary<string, object>(payload, StringComparer.Ordinal);
                    if (payload.ContainsKey("noteUnconfirmed")) {
                        ControlJson.Require(Object.Equals(payload["noteUnconfirmed"], true) &&
                            payload.ContainsKey("answerReceipt") && payload["answerReceipt"] == null, "CONTROL_JOURNEY");
                        finishFields.Remove("noteUnconfirmed");
                    }
                    if (payload.ContainsKey("daily")) {
                        var daily = ControlJson.Object(payload["daily"]);
                        ControlJson.Fields(daily, "state", "nextRun");
                        DateTimeOffset next;
                        bool on = ControlJson.Enum(daily["state"], "on");
                        ControlJson.Require(ControlJson.Enum(daily["state"], "on", "attention", "paused") &&
                            (on ? daily["nextRun"] is string && DateTimeOffset.TryParseExact((string)daily["nextRun"],
                                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture,
                                System.Globalization.DateTimeStyles.AssumeUniversal, out next) : daily["nextRun"] == null), "CONTROL_JOURNEY");
                        finishFields.Remove("daily");
                    }
                    if (payload.ContainsKey("checks") || payload.ContainsKey("fileCount")) {
                        ControlJson.Require(payload.ContainsKey("checks") && payload.ContainsKey("fileCount") &&
                            ControlJson.Enum(payload["checks"], "checking", "background", "done", "waiting", "timeout") &&
                            (!ControlJson.Enum(payload["checks"], "background") || payload["answerReceipt"] == null &&
                                ControlJson.Enum(payload["connection"], "verified") && !payload.ContainsKey("noteUnconfirmed")) &&
                            (payload["fileCount"] == null || ControlJson.Enum(payload["files"], "indexed") &&
                                ControlJson.Integer(payload["fileCount"], 1, 9007199254740991L)) &&
                            (!ControlJson.Enum(payload["checks"], "done") || payload["answerReceipt"] != null &&
                                !ControlJson.Enum(payload["files"], "loading", "unconfirmed")), "CONTROL_JOURNEY");
                        finishFields.Remove("checks"); finishFields.Remove("fileCount");
                    }
                    if (payload.ContainsKey("claudeAction")) {
                        ControlJson.Fields(finishFields, "type", "run", "hostname", "operation", "files", "connection", "answerReceipt", "google", "claudeAction");
                        ControlJson.Require(ControlJson.Enum(payload["google"], "verified", "pending") &&
                            ControlJson.Enum(payload["claudeAction"], "sign-in", "connect") &&
                            ControlJson.Enum(payload["connection"], "loading"), "CONTROL_JOURNEY");
                    } else if (payload.ContainsKey("google")) {
                        ControlJson.Fields(finishFields, "type", "run", "hostname", "operation", "files", "connection", "answerReceipt", "google");
                        ControlJson.Require(ControlJson.Enum(payload["google"], "verified", "pending"), "CONTROL_JOURNEY");
                    } else ControlJson.Fields(finishFields, "type", "run", "hostname", "operation", "files", "connection", "answerReceipt");
                    ControlJson.Require(pending == null && SetupCatalogue.Hostname(payload["hostname"]) &&
                        (approvedHostname == null || Object.Equals(payload["hostname"], approvedHostname)) &&
                        ControlJson.Id(payload["operation"]) &&
                        ControlJson.Enum(payload["files"], "skipped", "empty", "indexed", "loading", "partial", "unconfirmed") &&
                        ControlJson.Enum(payload["connection"], "verified", "loading") &&
                        (payload["answerReceipt"] == null || ControlJson.Id(payload["answerReceipt"]) &&
                            Object.Equals(payload["answerReceipt"], checkedAnswer) && ControlJson.Enum(payload["connection"], "verified")),
                        "CONTROL_JOURNEY");
                    if (installationOperation == null) {
                        installationOperation = (string)payload["operation"];
                        installationHostname = (string)payload["hostname"];
                        Project(ControlJson.Obj("type", "operations", "run", Run, "allowedOperations", new[] {
                            ControlJson.Obj("operation", payload["operation"], "view", "finish", "provider", "brain", "mode", "browser")
                        }));
                    } else ControlJson.Require(Object.Equals(payload["operation"], installationOperation) &&
                        Object.Equals(payload["hostname"], installationHostname) &&
                        (installationAnswer == null || Object.Equals(payload["answerReceipt"], installationAnswer)), "CONTROL_JOURNEY");
                    installationAnswer = (string)payload["answerReceipt"];
                    break;
                }
                default: throw new InvalidDataException("CONTROL_JOURNEY");
            }
        }
        Project(payload);
    }

    private TaskCompletionSource<VerifiedOperationResult> RegisterProductBrowser(ProviderOperation request)
    {
        string hostname;
        string view = null;
        string accountLabel = null;
        double minutes;
        switch (request.Provider) {
            case "brain":
                ControlJson.Require(passkeyBinding == request.Binding && passkeyHost != null, "CONTROL_PROVIDER_PROOF");
                hostname = passkeyHost;
                ControlJson.Require(hostname == approvedHostname, "CONTROL_PROVIDER_PROOF");
                passkeyBinding = passkeyHost = null;
                minutes = 15;
                break;
            case "google": hostname = "accounts.google.com"; minutes = 15; break;
            case "cloudflare":
                hostname = "dash.cloudflare.com"; minutes = 15;
                if (cloudflarePlanAccount != null) {
                    view = "plan";
                    cloudflarePlanUri = CloudflarePlanAddress(cloudflarePlanAccount);
                    accountLabel = cloudflarePlanLabel;
                    cloudflarePlanAccount = null;
                    cloudflarePlanLabel = null;
                }
                break;
            default: throw new InvalidDataException("CONTROL_PROVIDER");
        }
        ControlJson.Require(request.Mode == "browser", "CONTROL_PROVIDER");
        var proof = new TaskCompletionSource<VerifiedOperationResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        provider.Register(new ProviderCapability(request.Operation, request.Provider, request.Binding, request.Mode,
            new Uri("https://" + hostname + "/"), null, DateTimeOffset.UtcNow.AddMinutes(minutes),
            (operation, token) => proof.Task, view, accountLabel: accountLabel));
        return proof;
    }

    private async Task Navigate(NamedPipeServerStream pipe)
    {
        ProcessIdentity peer = LocalPipe.Peer(pipe);
        var frame = await InitialFrame(pipe).ConfigureAwait(false);
        bool start = frame.ContainsKey("type") && ControlJson.Enum(frame["type"], "start");
        if (start) ControlJson.Fields(frame, "v", "type", "run", "operation", "provider");
        else ControlJson.Fields(frame, "v", "type", "run", "operation", "provider", "uri");
        ProviderOperation current;
        // The two named pipes can deliver open and navigate in either order.
        var deadline = System.Diagnostics.Stopwatch.StartNew();
        while (true) {
            lock (gate) {
                bool owner = active != null && active.Producer.Role == "cli" && active.Producer.Identity.Matches(peer);
                ControlJson.Require(!paused && (owner || navigationPeer != null && navigationPeer.Matches(peer)), "CONTROL_NAV_PEER");
                current = operation;
            }
            if (current != null) break;
            ControlJson.Require(deadline.ElapsedMilliseconds < 10000, "CONTROL_NAV_PEER");
            await Task.Delay(10, lifetime.Token).ConfigureAwait(false);
        }
        lock (gate) {
            bool owner = active != null && active.Producer.Role == "cli" && active.Producer.Identity.Matches(peer);
            ControlJson.Require(!paused && current == operation && (owner || navigationPeer != null && navigationPeer.Matches(peer)) &&
                peer.Matches(ProcessIdentity.Read(peer.Pid)) && ControlJson.Integer(frame["v"], 2, 2) &&
                (start ? owner && current.Provider == "cloudflare" && current.Mode == "browser" && cloudflarePlanUri == null :
                    ControlJson.Enum(frame["type"], "navigate") && frame["uri"] is string) &&
                Object.Equals(frame["run"], Run) &&
                Object.Equals(frame["operation"], current.Operation) && Object.Equals(frame["provider"], current.Provider), "CONTROL_NAV_BINDING");
            if (current.Provider == "cloudflare" && cloudflarePlanUri != null) {
                ControlJson.Require(Object.Equals(frame["uri"], cloudflarePlanUri), "CONTROL_PROVIDER_ORIGIN");
                cloudflarePlanUri = null;
            }
            if (start) wranglerCallback = current;
            navigationPeer = null;
        }
        if (start) await provider.StartAsync(current).ConfigureAwait(false);
        else await provider.NavigateAsync(current, (string)frame["uri"]).ConfigureAwait(false);
        await ControlFrame.Write(pipe, ControlJson.Obj("v", 2, "type", "opened", "run", Run, "operation", current.Operation),
            lifetime.Token).ConfigureAwait(false);
    }

    private void Listen(string name, Func<NamedPipeServerStream, Task> service)
    {
        var channel = new HashSet<NamedPipeServerStream>();
        Task.Run(async () => {
            try {
                while (!lifetime.IsCancellationRequested) {
                    NamedPipeServerStream pipe;
                    lock (gate) {
                        if (paused) return;
                        pipe = LocalPipe.Create(name);
                        pipes.Add(pipe);
                        channel.Add(pipe);
                    }
                    try { await Task.Factory.FromAsync(pipe.BeginWaitForConnection, pipe.EndWaitForConnection, null).ConfigureAwait(false); }
                    catch { Drop(pipe, channel); if (lifetime.IsCancellationRequested) return; throw; }
                    bool full;
                    // Reserve an instance for the next listener, even while one peer is negotiating.
                    lock (gate) full = channel.Count(candidate => candidate == pipe || candidate.IsConnected) >= 3;
                    if (full) Drop(pipe, channel);
                    else Handle(pipe, service, channel);
                }
            } catch { if (!lifetime.IsCancellationRequested) Pause("control-lost"); }
        });
    }
    private async void Handle(NamedPipeServerStream pipe, Func<NamedPipeServerStream, Task> service,
        HashSet<NamedPipeServerStream> channel)
    {
        try { await service(pipe).ConfigureAwait(false); }
        catch (Exception) { /* An unregistered peer gets neither a lease nor diagnostics. */ }
        finally { Drop(pipe, channel); }
    }
    private void Drop(NamedPipeServerStream pipe, HashSet<NamedPipeServerStream> channel)
    {
        lock (gate) {
            channel.Remove(pipe);
            pipes.Remove(pipe);
        }
        pipe.Dispose();
    }
}

internal static class LocalPipe
{
    internal static NamedPipeServerStream Create(string name)
    {
        IntPtr descriptor;
        using (var identity = WindowsIdentity.GetCurrent())
            if (!ConvertStringSecurityDescriptorToSecurityDescriptor("D:P(A;;GA;;;" + identity.User.Value + ")", 1, out descriptor, IntPtr.Zero))
                throw new InvalidOperationException("CONTROL_DACL");
        try {
            var security = new Security { Length = Marshal.SizeOf(typeof(Security)), Descriptor = descriptor };
            // Duplex, overlapped, byte mode, local clients only.
            SafePipeHandle handle = CreateNamedPipe(@"\\.\pipe\" + name, 0x40000003, 0x8, 4, 4096, 4096, 0, ref security);
            if (handle.IsInvalid) { handle.Dispose(); throw new IOException("CONTROL_PIPE"); }
            try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
            catch { handle.Dispose(); throw; }
        } finally { LocalFree(descriptor); }
    }
    internal static ProcessIdentity Peer(NamedPipeServerStream pipe)
    {
        uint id;
        if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out id)) throw new InvalidDataException("CONTROL_PEER");
        return ProcessIdentity.Read(checked((int)id));
    }
    [StructLayout(LayoutKind.Sequential)] private struct Security { public int Length; public IntPtr Descriptor; public int Inherit; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint mode, uint pipeMode, uint max, uint output, uint input, uint timeout, ref Security security);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr pointer);
    [DllImport("kernel32.dll")] private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint client);
}


// No timer or global clipboard listener. VisualHost calls Focus only on Activated,
// and Take only for an explicit click. The WebView receives only a found boolean.
internal sealed class AnthropicClipboardKey : IDisposable
{
    private readonly Func<string> read;
    private readonly Action clear;
    private string request, copied;
    private byte[] savedDigest;
    private bool focused;
    internal AnthropicClipboardKey(Func<string> read, Action clear) { this.read = read; this.clear = clear; }
    internal static bool Valid(string text)
    {
        return text != null && text.Length >= 20 && text.Length <= 2048 &&
            Regex.IsMatch(text, @"\Ask-ant-[\x21-\x7e]+\z", RegexOptions.CultureInvariant) &&
            !text.StartsWith("sk-ant-admin", StringComparison.Ordinal) && !text.StartsWith("sk-ant-oat", StringComparison.Ordinal);
    }
    internal void Scope(string activeRequest) { if (request != activeRequest) copied = null; request = activeRequest; }
    internal void Blur() { focused = false; }
    internal bool? Focus()
    {
        if (focused) return null;
        focused = true;
        if (request == null) return null;
        copied = Read();
        return copied != null;
    }
    private string Read() { try { string text = read(); return Valid(text) ? text : null; } catch { return null; } }
    internal string Take(string activeRequest, bool detected)
    {
        if (request == null || request != activeRequest) return null;
        string text = detected ? copied : Read();
        copied = null;
        return text;
    }
    internal void Remember(string text)
    {
        ForgetDigest();
        if (!Valid(text)) return;
        byte[] bytes = Encoding.UTF8.GetBytes(text);
        try { using (var sha = SHA256.Create()) savedDigest = sha.ComputeHash(bytes); }
        finally { Array.Clear(bytes, 0, bytes.Length); }
    }
    internal void Saved()
    {
        if (savedDigest == null) return;
        string text = null;
        byte[] bytes = null, digest = null;
        try {
            text = read(); bytes = Encoding.UTF8.GetBytes(text);
            using (var sha = SHA256.Create()) digest = sha.ComputeHash(bytes);
            bool equal = digest.Length == savedDigest.Length;
            for (int i = 0; i < digest.Length; i++) equal &= digest[i] == savedDigest[i];
            if (equal) clear();
        } catch { /* Clipboard belongs to the owner; a busy clipboard is left alone. */ }
        finally {
            text = null;
            if (bytes != null) Array.Clear(bytes, 0, bytes.Length);
            if (digest != null) Array.Clear(digest, 0, digest.Length);
            ForgetDigest();
        }
    }
    private void ForgetDigest() { if (savedDigest != null) Array.Clear(savedDigest, 0, savedDigest.Length); savedDigest = null; }
    public void Dispose() { request = copied = null; ForgetDigest(); }
}
