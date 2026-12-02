using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

public static class SetupAnthropicKey
{
    // No terminal/ConPTY, disk redirection, environment secret or argv secret.
    // Child output is drained in bounded buffers and accepted only as a fixed receipt.
    public static string Run(string node, string runner, string brain, string manifest, string secretText, Action heartbeat)
    {
        if (!Valid(secretText)) return "invalid";
        var start = new ProcessStartInfo(node, Quote(runner) + " " + Quote(brain) + " " + Quote(manifest));
        start.UseShellExecute = false; start.CreateNoWindow = true;
        start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
        start.StandardOutputEncoding = new UTF8Encoding(false, true);
        start.EnvironmentVariables.Clear();
        foreach (var pair in EngineSession.NarrowEnvironment()) start.EnvironmentVariables[pair.Key] = pair.Value;
        try {
            using (var child = Process.Start(start)) {
                Task<string> output = Drain(child.StandardOutput, true);
                Task<string> errors = Drain(child.StandardError, false);
                child.StandardInput.Write(secretText);
                secretText = null;
                child.StandardInput.Close();
                var elapsed = Stopwatch.StartNew();
                try {
                    while (!child.WaitForExit(500)) {
                        if (elapsed.Elapsed > TimeSpan.FromMinutes(12)) throw new TimeoutException();
                        if (heartbeat != null) heartbeat();
                    }
                    string receipt = output.GetAwaiter().GetResult();
                    errors.GetAwaiter().GetResult();
                    if (child.ExitCode != 0) return "unverified";
                    if (receipt == "{\"status\":\"configured\",\"verified\":true,\"connectionRefreshRequired\":true}") return "verified";
                    if (receipt == "{\"status\":\"pending\",\"verified\":false,\"reason\":\"unverified\",\"keyStored\":true}") return "stored-pending";
                    foreach (string reason in new[] {"invalid", "unavailable", "offline", "unverified"})
                        if (receipt == "{\"status\":\"pending\",\"verified\":false,\"reason\":\"" + reason + "\"}") return reason;
                    return "unverified";
                } finally { if (!child.HasExited) { try { child.Kill(); } catch { } } }
            }
        } catch { return "unverified"; }
        finally { secretText = null; }
    }
    private static async Task<string> Drain(StreamReader reader, bool keep)
    {
        var bytes = new char[256]; var result = new StringBuilder(); bool overflow = false;
        try {
            int count;
            while ((count = await reader.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false)) > 0) {
                if (keep && !overflow && result.Length + count <= 512) result.Append(bytes, 0, count);
                else { overflow = true; result.Clear(); }
                Array.Clear(bytes, 0, bytes.Length);
            }
            return keep && !overflow ? result.ToString() : null;
        } finally { Array.Clear(bytes, 0, bytes.Length); result.Clear(); }
    }
    private static bool Valid(string text)
    {
        return text != null && text.Length >= 20 && text.Length <= 2048 &&
            Regex.IsMatch(text, @"\Ask-ant-[\x21-\x7e]+\z", RegexOptions.CultureInvariant) &&
            !text.StartsWith("sk-ant-admin", StringComparison.Ordinal) && !text.StartsWith("sk-ant-oat", StringComparison.Ordinal);
    }
    private static string Quote(string text)
    {
        if (String.IsNullOrEmpty(text) || text.IndexOfAny(new[] {'"', '\r', '\n', '\0'}) >= 0) throw new InvalidDataException("KEY_RUNNER_PATH");
        return "\"" + text + "\"";
    }
}
