using System;
using System.Collections.Generic;
using System.Globalization;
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
            "model", "google", "connection", "sources", "first-answer", "finish", "recovery");
    }
    internal static bool Reason(object value) {
        return Is(value, "none", "startup-timeout", "runtime-missing", "sdk-load-failed", "normal-user-required", "malformed-message",
            "preflight-failed", "control-lost", "active-close", "engine-exited", "engine-start-failed", "resume-unknown",
            "provider-cancelled", "provider-expired", "provider-failed", "help-requested", "certificate-requested",
            "claude-checkup-failed", "claude-sign-in-failed");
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

internal sealed class HelpEnvelope
{
    internal readonly string RequestId, ReplyTo, Build, Stage, ReasonCode, CheckpointClass;
    internal readonly int NoteVersion, OsBuild;
    internal HelpEnvelope(string requestId, string replyTo, string build, string stage, string reason, string checkpoint, int noteVersion)
    {
        RequestId = requestId; ReplyTo = replyTo; Build = build; Stage = stage; ReasonCode = reason;
        CheckpointClass = checkpoint; NoteVersion = noteVersion; OsBuild = SetupFacts.OsBuild;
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
    internal byte[] Encode()
    {
        if (!IsId(RequestId) || ReplyTo == null || ReplyTo.Length > 254 || !Email.IsMatch(ReplyTo) || ReplyTo.Contains("..") ||
            Sensitive.IsMatch(ReplyTo) || Build == null || !Regex.IsMatch(Build, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z") || Sensitive.IsMatch(Build) ||
            !SetupFacts.Stage(Stage) || !SetupFacts.Reason(ReasonCode) || !SetupFacts.Checkpoint(CheckpointClass) ||
            NoteVersion != 1 || OsBuild < 17763) throw new InvalidDataException("HELP_ENVELOPE");
        byte[] bytes = Utf8.GetBytes(new JavaScriptSerializer().Serialize(new {
            schema = 1, requestId = RequestId, replyTo = ReplyTo, build = Build,
            platform = new { os = "windows", build = OsBuild, arch = Environment.Is64BitOperatingSystem ? "x64" : "x86" },
            stage = Stage, reasonCode = ReasonCode, checkpointClass = CheckpointClass, noteVersion = NoteVersion
        }));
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
                case "accepted": case "pending": return "Delivery is unconfirmed. Use Check delivery to try again.";
                case "cancelled": return "Send cancelled. You can check delivery if a request was already in progress.";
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
    internal static SetupHelp ForBuild() { return new SetupHelp(null); } // MAIN supplies the reviewed build-pinned transport.

    internal async Task<DeliveryReceipt> SendAsync(HelpEnvelope envelope, CancellationToken cancellation)
    {
        string request = envelope != null && HelpEnvelope.IsId(envelope.RequestId) ? envelope.RequestId : null;
        if (cancellation.IsCancellationRequested) return new DeliveryReceipt(request, "cancelled");
        byte[] payload = null;
        bool locked = false;
        try {
            if (envelope == null) throw new InvalidDataException("HELP_ENVELOPE");
            payload = envelope.Encode();
            if (transport == null) return new DeliveryReceipt(request, "not-sent");
            byte[] fingerprint;
            using (var hash = System.Security.Cryptography.SHA256.Create()) fingerprint = hash.ComputeHash(payload);
            await serial.WaitAsync(cancellation).ConfigureAwait(false);
            locked = true;
            Attempt prior;
            if (attempts.TryGetValue(request, out prior)) {
                if (!prior.Fingerprint.SequenceEqual(fingerprint)) throw new InvalidDataException("HELP_REQUEST_REUSE");
                if (prior.Receipt != null && prior.Receipt.State == "delivered") return prior.Receipt;
                var lookup = await transport.LookupAsync(request, cancellation).ConfigureAwait(false);
                if (lookup != null) return prior.Receipt = DeliveryReceipt.Decode(lookup, request);
            } else {
                if (attempts.Count >= 32) throw new InvalidDataException("HELP_ATTEMPT_LIMIT");
                prior = new Attempt { Fingerprint = fingerprint };
                attempts.Add(request, prior);
            }
            cancellation.ThrowIfCancellationRequested();
            byte[] response = await transport.SendAsync(request, payload, cancellation).ConfigureAwait(false);
            try { return prior.Receipt = DeliveryReceipt.Decode(response, request); }
            catch (InvalidDataException) { return new DeliveryReceipt(request, "pending"); }
            catch (DecoderFallbackException) { return new DeliveryReceipt(request, "pending"); }
        } catch (HelpDeliveryUnconfirmed) {
            return new DeliveryReceipt(request, "pending");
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
    private readonly Uri endpoint;
    // The signer supplies this URI via build configuration. There is no environment/page override.
    internal PinnedHelpTransport(Uri endpoint)
    {
        if (endpoint == null || !endpoint.IsAbsoluteUri || endpoint.Scheme != Uri.UriSchemeHttps ||
            endpoint.Port != 443 || endpoint.UserInfo.Length != 0 || endpoint.Query.Length != 0 || endpoint.Fragment.Length != 0 ||
            endpoint.AbsolutePath.Trim('/') == "" || endpoint.IsLoopback) throw new InvalidDataException("HELP_CONFIG");
        this.endpoint = endpoint;
    }
    public Task<byte[]> SendAsync(string id, byte[] envelope, CancellationToken token) { return Request(endpoint, envelope, token); }
    public Task<byte[]> LookupAsync(string id, CancellationToken token)
    {
        if (!HelpEnvelope.IsId(id)) throw new InvalidDataException("HELP_LOOKUP");
        return Request(new Uri(endpoint.AbsoluteUri.TrimEnd('/') + "/" + id), null, token);
    }
    private static async Task<byte[]> Request(Uri uri, byte[] envelope, CancellationToken cancellation)
    {
        var request = (HttpWebRequest)WebRequest.Create(uri);
        request.AllowAutoRedirect = false;
        request.UseDefaultCredentials = false;
        request.Proxy = null;
        request.Accept = "application/json";
        request.Method = envelope == null ? "GET" : "POST";
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            using (timeout.Token.Register(request.Abort)) {
                if (envelope != null) {
                    request.ContentType = "application/json";
                    request.ContentLength = envelope.Length;
                    using (Stream output = await request.GetRequestStreamAsync().ConfigureAwait(false))
                        await output.WriteAsync(envelope, 0, envelope.Length, timeout.Token).ConfigureAwait(false);
                }
                try {
                    using (var response = (HttpWebResponse)await request.GetResponseAsync().ConfigureAwait(false))
                    using (Stream input = response.GetResponseStream())
                    using (var buffer = new MemoryStream()) {
                        if (!SetupFacts.Is(response.ContentType.Split(';')[0].Trim(), "application/json") ||
                            response.ContentLength > 4096) throw new InvalidDataException("HELP_RECEIPT");
                        byte[] block = new byte[1024];
                        int count;
                        while ((count = await input.ReadAsync(block, 0, block.Length, timeout.Token).ConfigureAwait(false)) != 0) {
                            if (buffer.Length + count > 4096) throw new InvalidDataException("HELP_RECEIPT");
                            buffer.Write(block, 0, count);
                        }
                        return buffer.ToArray();
                    }
                } catch (WebException exception) {
                    timeout.Token.ThrowIfCancellationRequested();
                    using (var response = exception.Response as HttpWebResponse) {
                        if (envelope == null && response != null && response.StatusCode == HttpStatusCode.NotFound) return null;
                        if (envelope != null && (response == null || (int)response.StatusCode >= 500) &&
                            exception.Status != WebExceptionStatus.NameResolutionFailure && exception.Status != WebExceptionStatus.ConnectFailure &&
                            exception.Status != WebExceptionStatus.TrustFailure && exception.Status != WebExceptionStatus.SecureChannelFailure)
                            throw new HelpDeliveryUnconfirmed();
                    }
                    throw;
                }
            }
        }
    }
}

