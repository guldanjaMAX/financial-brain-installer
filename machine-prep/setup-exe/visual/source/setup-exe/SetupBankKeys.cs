using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Bank values are transient WebView -> native memory -> stdin only. Never
// terminal, shell, argv, environment, status files, launch logs or help notes.
public static class SetupBankKeys
{
    internal static readonly string[] Outcomes = { "saved", "invalid", "invalid-keys", "unavailable", "provider-conflict",
        "environment-conflict", "return-address-not-registered", "plaid-unreachable", "plaid-check-failed",
        "deploy-failed", "deploy-uncertain", "save-failed", "interrupted" };
    internal static string InstallDirectory {
        get { return Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), "FinancialBrainClient", "0436"); }
    }
    internal static Dictionary<string, object> ReadConfiguration(string hostname)
    {
        string manifest = Path.Combine(InstallDirectory, "brain.manifest.json");
        PlainFile(manifest);
        var value = ControlJson.Object(new JavaScriptSerializer().DeserializeObject(File.ReadAllText(manifest, Encoding.UTF8)));
        var brain = ControlJson.Object(value["brain"]);
        string domain = brain["domain"] as string;
        Uri address;
        if (String.IsNullOrEmpty(domain) || !Uri.TryCreate(domain.Contains("://") ? domain : "https://" + domain, UriKind.Absolute, out address) ||
            address.Scheme != "https" || address.IdnHost != hostname || !address.IsDefaultPort || address.UserInfo != "" ||
            address.AbsolutePath != "/" || address.Query != "" || address.Fragment != "") throw new InvalidDataException("BANK_TARGET");
        var corpora = ControlJson.Object(value["corpora"]);
        var feed = corpora.ContainsKey("bank_feed") ? ControlJson.Object(corpora["bank_feed"]) : new Dictionary<string, object>();
        if (feed.ContainsKey("provider") && !Object.Equals(feed["provider"], "plaid")) throw new InvalidDataException("BANK_PROVIDER");
        string environment = feed.ContainsKey("environment") ? feed["environment"] as string : "sandbox";
        if (environment != "sandbox" && environment != "production") throw new InvalidDataException("BANK_ENVIRONMENT");
        var returnAddress = new Uri(address, "/app/connect/bank");
        // The manifest records the owner's registration. Setup checks it with
        // Plaid again before writing this record or the provider keys.
        bool registered = false;
        if (feed.ContainsKey("registered_redirect_uris")) {
            var redirects = feed["registered_redirect_uris"] as System.Collections.IEnumerable;
            if (redirects == null) throw new InvalidDataException("BANK_REDIRECTS");
            foreach (object redirect in redirects) if (Object.Equals(redirect, returnAddress.AbsoluteUri)) registered = true;
        }
        return new Dictionary<string, object> { {"environment", environment}, {"returnAddress", returnAddress},
            {"environmentLocked", feed.ContainsKey("enabled") && Object.Equals(feed["enabled"], true)}, {"registered", registered} };
    }
    internal static string Run(string root, string hostname, string environment, bool registered, string clientId, string secret,
        Action<string> progress, CancellationToken cancellation)
    {
        var json = new JavaScriptSerializer();
        Process child = null;
        try {
            string manifest = Path.Combine(InstallDirectory, "brain.manifest.json"), brain = Path.Combine(InstallDirectory, "package", "brain.mjs");
            string runner = Path.Combine(root, "bank-key-runner.mjs");
            PlainFile(manifest); PlainFile(brain); PlainFile(runner);
            var start = new ProcessStartInfo(FindNode(), Quote(runner) + " " + Quote(brain) + " " + Quote(manifest) + " " + Quote(hostname));
            start.WorkingDirectory = InstallDirectory;
            start.UseShellExecute = false; start.CreateNoWindow = true;
            start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
            start.StandardOutputEncoding = new UTF8Encoding(false, true);
            start.EnvironmentVariables.Clear();
            foreach (var pair in EngineSession.NarrowEnvironment()) start.EnvironmentVariables[pair.Key] = pair.Value;
#if SETUP_TEST
            TestSetup.AddBankEnvironment(start.EnvironmentVariables);
#endif
            start.EnvironmentVariables["BRAIN_NO_WRANGLER_LOGIN"] = "1";
            child = Process.Start(start);
            Task<string> output = ReadReceipts(child.StandardOutput, progress);
            Task errors = Discard(child.StandardError);
            string payload = json.Serialize(new { clientId, secret, environment, registered });
            clientId = secret = null;
            try { child.StandardInput.Write(payload); } finally { payload = null; child.StandardInput.Close(); }
            var elapsed = Stopwatch.StartNew();
            while (!child.WaitForExit(250)) {
                if (cancellation.IsCancellationRequested || elapsed.Elapsed > TimeSpan.FromMinutes(12)) return "interrupted";
            }
            string outcome = output.GetAwaiter().GetResult(); errors.GetAwaiter().GetResult();
            return child.ExitCode == 0 ? outcome : "interrupted";
        } catch { return "interrupted"; }
        finally {
            clientId = secret = null;
            if (child != null) { try { if (!child.HasExited) child.Kill(); } catch { } child.Dispose(); }
        }
    }
    private static async Task<string> ReadReceipts(StreamReader reader, Action<string> progress)
    {
        var bytes = new char[128]; var line = new StringBuilder(); int lines = 0; bool overflow = false;
        string outcome = "interrupted"; bool completed = false;
        try {
            int count;
            while ((count = await reader.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false)) > 0) {
                for (int i = 0; i < count; i++) {
                    char c = bytes[i];
                    if (c != '\n') { if (line.Length < 128) line.Append(c); else overflow = true; continue; }
                    if (++lines > 8) overflow = true;
                    string text = line.ToString(); line.Clear();
                    if (overflow) continue;
                    bool known = false;
                    foreach (string stage in new[] {"checking", "configuring", "deploying", "saving"}) {
                        if (text == "{\"stage\":\"" + stage + "\"}" && !completed) { known = true; if (progress != null) progress(stage); }
                    }
                    foreach (string code in Outcomes) if (text == "{\"outcome\":\"" + code + "\"}" && !completed) { outcome = code; completed = true; known = true; }
                    if (!known) overflow = true;
                }
                Array.Clear(bytes, 0, bytes.Length);
            }
            return !overflow && line.Length == 0 ? outcome : "interrupted";
        } finally { Array.Clear(bytes, 0, bytes.Length); line.Clear(); }
    }
    private static async Task Discard(StreamReader reader)
    {
        var bytes = new char[256];
        try { while (await reader.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false) > 0) Array.Clear(bytes, 0, bytes.Length); }
        finally { Array.Clear(bytes, 0, bytes.Length); }
    }
    private static string FindNode()
    {
        string search = Environment.GetEnvironmentVariable("PATH") + ";" + Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) +
            ";" + Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User);
        foreach (string entry in search.Split(';')) {
            string folder = Environment.ExpandEnvironmentVariables(entry.Trim().Trim('"'));
            if (String.IsNullOrEmpty(folder) || folder.IndexOfAny(Path.GetInvalidPathChars()) >= 0 || !Path.IsPathRooted(folder)) continue;
            string candidate = Path.Combine(folder, "node.exe");
            if (File.Exists(candidate)) { PlainFile(candidate); return candidate; }
        }
        throw new InvalidDataException("BANK_NODE");
    }
    private static void PlainFile(string path)
    {
        if (!File.Exists(path)) throw new InvalidDataException("BANK_FILE");
        for (string current = Path.GetFullPath(path); !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("BANK_FILE");
    }
    private static string Quote(string text)
    {
        if (String.IsNullOrEmpty(text) || text.IndexOfAny(new[] {'"', '\r', '\n', '\0'}) >= 0) throw new InvalidDataException("BANK_PATH");
        return "\"" + text + "\"";
    }
}
