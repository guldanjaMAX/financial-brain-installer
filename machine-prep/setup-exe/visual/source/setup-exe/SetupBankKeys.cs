using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Bank values are transient WebView -> native memory -> stdin only. Never
// terminal, shell, argv, environment, status files, launch logs or help notes.
public static class SetupBankKeys
{
    internal static readonly string[] Outcomes = { "saved", "invalid", "invalid-keys", "unavailable", "provider-conflict",
        "environment-conflict", "deploy-failed", "deploy-uncertain", "save-failed", "interrupted" };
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
        bool registered = false;
        if (feed.ContainsKey("registered_redirect_uris")) {
            var redirects = feed["registered_redirect_uris"] as System.Collections.IEnumerable;
            if (redirects == null) throw new InvalidDataException("BANK_REDIRECTS");
            foreach (object redirect in redirects) if (Object.Equals(redirect, new Uri(address, "/app/connect/bank").AbsoluteUri)) registered = true;
        }
        return new Dictionary<string, object> { {"environment", environment},
            {"environmentLocked", feed.ContainsKey("enabled") && Object.Equals(feed["enabled"], true)}, {"registered", registered} };
    }
    // Same protected installed-runtime runner as bank setup, in a read-only mode.
    internal static Dictionary<string,object> ReadFinishStatus(string root, string hostname, CancellationToken cancellation)
    {
        var pending = new Dictionary<string,object>{{"passkey",null},{"files",null},{"watch",null},{"bank",null}};
        Process child = null;
        try {
            string manifest = Path.Combine(InstallDirectory,"brain.manifest.json"), brain = Path.Combine(InstallDirectory,"package","brain.mjs");
            string runner = Path.Combine(root,"bank-key-runner.mjs");
            PlainFile(manifest); PlainFile(brain); PlainFile(runner); PlainFile(Path.Combine(root,"bank-daily.mjs"));
            var start = new ProcessStartInfo(FindNode(),Quote(runner)+" "+Quote(brain)+" "+Quote(manifest)+" "+Quote(hostname)+" --finish-status");
            start.WorkingDirectory = InstallDirectory;
            start.UseShellExecute = false; start.CreateNoWindow = true;
            start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
            start.StandardOutputEncoding = new UTF8Encoding(false,true);
            start.EnvironmentVariables.Clear();
            foreach (var pair in EngineSession.NarrowEnvironment()) start.EnvironmentVariables[pair.Key] = pair.Value;
            start.EnvironmentVariables["BRAIN_NO_WRANGLER_LOGIN"] = "1";
            child = Process.Start(start); child.StandardInput.Close();
            var output = ReadFinishReceipt(child.StandardOutput);
            var errors = Discard(child.StandardError);
            var elapsed = Stopwatch.StartNew();
            while (!child.WaitForExit(100))
                if (cancellation.IsCancellationRequested || elapsed.Elapsed > TimeSpan.FromSeconds(20)) return pending;
            var observed = output.GetAwaiter().GetResult(); errors.GetAwaiter().GetResult();
            return child.ExitCode == 0 ? observed : pending;
        } catch { return pending; }
        finally {
            if (child != null) { try { if (!child.HasExited) child.Kill(); } catch { } child.Dispose(); }
        }
    }
    private static async Task<Dictionary<string,object>> ReadFinishReceipt(StreamReader reader)
    {
        var buffer = new char[512]; var text = new StringBuilder(); int count;
        while ((count = await reader.ReadAsync(buffer,0,buffer.Length).ConfigureAwait(false)) > 0) {
            if (text.Length + count > 512) throw new InvalidDataException();
            text.Append(buffer,0,count);
        }
        var value = ControlJson.Object(new JavaScriptSerializer().DeserializeObject(text.ToString()));
        if (value.Count != 4) throw new InvalidDataException();
        foreach (string key in new[]{"passkey","files","watch","bank"})
            if (!value.ContainsKey(key) || (value[key] != null && !(value[key] is bool))) throw new InvalidDataException();
        return value;
    }
    internal sealed class Receipt {
        internal string Outcome;
        internal Dictionary<string,object> Daily;
        internal Receipt(string outcome) { Outcome=outcome; Daily=new Dictionary<string,object>{{"state","attention"},{"nextRun",null}}; }
    }
    internal static Receipt RepairDaily(string root, string hostname, CancellationToken cancellation) {
        return Run(root,hostname,"sandbox",false,null,null,null,cancellation,true);
    }
    internal static Receipt Run(string root, string hostname, string environment, bool registered, string clientId, string secret,
        Action<string> progress, CancellationToken cancellation, bool repairDaily = false)
    {
        var json = new JavaScriptSerializer();
        Process child = null;
        try {
            string manifest = Path.Combine(InstallDirectory, "brain.manifest.json"), brain = Path.Combine(InstallDirectory, "package", "brain.mjs");
            string runner = Path.Combine(root, "bank-key-runner.mjs");
            PlainFile(manifest); PlainFile(brain); PlainFile(runner); PlainFile(Path.Combine(root,"bank-daily.mjs"));
            var start = new ProcessStartInfo(FindNode(), Quote(runner) + " " + Quote(brain) + " " + Quote(manifest) + " " + Quote(hostname) + (repairDaily ? " --repair-daily" : ""));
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
            Task<Receipt> output = ReadReceipts(child.StandardOutput, progress, () => DateTimeOffset.UtcNow);
            Task errors = Discard(child.StandardError);
            string payload = repairDaily ? "" : json.Serialize(new { clientId, secret, environment, registered });
            clientId = secret = null;
            try { child.StandardInput.Write(payload); } finally { payload = null; child.StandardInput.Close(); }
            var elapsed = Stopwatch.StartNew();
            while (!child.WaitForExit(250)) {
                if (cancellation.IsCancellationRequested || elapsed.Elapsed > TimeSpan.FromMinutes(12)) return new Receipt("interrupted");
            }
            Receipt outcome = output.GetAwaiter().GetResult(); errors.GetAwaiter().GetResult();
            return child.ExitCode == 0 ? outcome : new Receipt("interrupted");
        } catch { return new Receipt("interrupted"); }
        finally {
            clientId = secret = null;
            if (child != null) { try { if (!child.HasExited) child.Kill(); } catch { } child.Dispose(); }
        }
    }
    private static async Task<Receipt> ReadReceipts(StreamReader reader, Action<string> progress, Func<DateTimeOffset> now)
    {
        var bytes = new char[128]; var line = new StringBuilder(); int lines = 0; bool overflow = false;
        var receipt = new Receipt("interrupted"); bool completed = false;
        try {
            int count;
            while ((count = await reader.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false)) > 0) {
                for (int i = 0; i < count; i++) {
                    char c = bytes[i];
                    if (c != '\n') { if (line.Length < 256) line.Append(c); else overflow = true; continue; }
                    if (++lines > 8) overflow = true;
                    string text = line.ToString(); line.Clear();
                    if (overflow) continue;
                    if (completed) {overflow=true;continue;}
                    try {
                        var value=ControlJson.Object(new JavaScriptSerializer().DeserializeObject(text));
                        if (value.Count==1 && value.ContainsKey("stage")) {
                            string stage=value["stage"] as string;
                            if (stage!="configuring" && stage!="deploying" && stage!="saving") throw new InvalidDataException();
                            if(progress!=null)progress(stage);
                        } else {
                            if (value.Count!=2 || !value.ContainsKey("outcome") || !value.ContainsKey("daily")) throw new InvalidDataException();
                            string outcome=value["outcome"] as string;
                            if(Array.IndexOf(Outcomes,outcome)<0)throw new InvalidDataException();
                            var daily=ControlJson.Object(value["daily"]);
                            if(daily.Count!=2 || !daily.ContainsKey("state") || !daily.ContainsKey("nextRun"))throw new InvalidDataException();
                            string state=daily["state"] as string; DateTimeOffset next;
                            if(state!="on" && state!="attention" && state!="paused" && state!="absent")throw new InvalidDataException();
                            if(state=="on" ? !(daily["nextRun"] is string) ||
                                !DateTimeOffset.TryParseExact((string)daily["nextRun"],"yyyy-MM-dd'T'HH:mm:ss.fff'Z'",CultureInfo.InvariantCulture,
                                  DateTimeStyles.AssumeUniversal,out next) || next<=now() : daily["nextRun"]!=null)throw new InvalidDataException();
                            receipt=new Receipt(outcome);receipt.Daily=daily;completed=true;
                        }
                    } catch {overflow=true;}
                }
                Array.Clear(bytes, 0, bytes.Length);
            }
            return !overflow && line.Length == 0 && completed ? receipt : new Receipt("interrupted");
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
