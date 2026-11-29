using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
internal static class Program
{
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern bool SetDllDirectory(string path);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static string Hash(Stream stream) {
        using (SHA256 sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    private static string ExtractBundle() {
        Assembly assembly = Assembly.GetExecutingAssembly();
        using (Stream meta = assembly.GetManifestResourceStream("bundle.manifest.json")) {
            if (meta == null) return null; // Text-only build intentionally has no visual bundle.
            Dictionary<string, object> expected;
            using (StreamReader reader = new StreamReader(meta, Encoding.UTF8)) expected = Json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            string root = Path.Combine(Path.GetTempPath(), "FinancialBrainVisual-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            using (Stream bytes = assembly.GetManifestResourceStream("bundle.zip"))
            using (ZipArchive zip = new ZipArchive(bytes, ZipArchiveMode.Read)) {
                HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (zip.Entries.Count != expected.Count) throw new InvalidDataException("BUNDLE_COUNT");
                foreach (ZipArchiveEntry entry in zip.Entries) {
                    string name = entry.FullName;
                    if (!expected.ContainsKey(name) || !seen.Add(name) || name.Contains("..") || name.Contains("\\") || name.StartsWith("/") || name.Contains(":")) throw new InvalidDataException("BUNDLE_PATH");
                    string target = Path.GetFullPath(Path.Combine(root, name.Replace('/', Path.DirectorySeparatorChar)));
                    if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal)) throw new InvalidDataException("BUNDLE_PATH");
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    using (Stream input = entry.Open())
                    using (FileStream output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(output);
                    using (FileStream verify = File.OpenRead(target)) if (!String.Equals(Hash(verify), (string)expected[name], StringComparison.Ordinal)) throw new InvalidDataException("BUNDLE_HASH");
                }
            }
            return root;
        }
    }
    private static void ClearBridgeEnvironment() {
        foreach (string name in new string[] { "BRAIN_SETUP_SESSION", "BRAIN_SETUP_PARENT_PID" }) Environment.SetEnvironmentVariable(name, null);
    }
    [STAThread]
    private static int Main(string[] args) {
        ClearBridgeEnvironment();
        foreach (string name in new string[] { "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_USER_DATA_FOLDER", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE" }) Environment.SetEnvironmentVariable(name, null);
        bool fallbackTest = Array.IndexOf(args, "--test-text-fallback") >= 0;
        bool renderMode = fallbackTest || Array.IndexOf(args, "--render-screens") >= 0;
        string renderOutput = null;
        // Parse before any update, elevation or fallback decision. Test mode cannot install.
        if (renderMode) {
            if (args.Length != 2 || args[0] != (fallbackTest ? "--test-text-fallback" : "--render-screens") || String.IsNullOrWhiteSpace(args[1])) return 2;
            try {
                if (!Path.IsPathRooted(args[1])) return 2;
                renderOutput = Path.GetFullPath(args[1]);
                if (Directory.Exists(renderOutput) || File.Exists(renderOutput)) return 2;
            } catch { return 2; }
        }
        string root = null;
        bool enteredHost = false;
        try {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
                if (!renderMode && new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return LegacyProgram.Run();
            }
            root = ExtractBundle();
            if (root == null) { if (renderMode) return 2; return LegacyProgram.Run(); }
            string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"System32\WindowsPowerShell\v1.0\powershell.exe");
            if (!renderMode && Array.IndexOf(args, "--skip-update") < 0) {
                string result = Path.Combine(root, "update-started.txt");
                ProcessStartInfo update = new ProcessStartInfo(powershell);
                update.UseShellExecute = false; update.CreateNoWindow = true;
                update.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File \"" + Path.Combine(root, "update.ps1") + "\" -CurrentVersion " + Assembly.GetExecutingAssembly().GetName().Version + " -WorkRoot \"" + root + "\" -ResultPath \"" + result + "\"";
                using (Process process = Process.Start(update)) { if (process != null) process.WaitForExit(); }
                if (File.Exists(result) && File.ReadAllText(result) == "started") return 0;
            }
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e) {
                string name = new AssemblyName(e.Name).Name;
                if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                return Assembly.LoadFrom(Path.Combine(root, name + ".dll"));
            };
            if (!SetDllDirectory(root)) throw new InvalidOperationException("SDK_NATIVE_PATH");
            Assembly host = Assembly.LoadFrom(Path.Combine(root, "VisualHost.dll"));
            enteredHost = true;
            return (int)host.GetType("VisualHost").GetMethod(fallbackTest ? "TestTextFallback" : (renderMode ? "Render" : "Run")).Invoke(null,
                renderMode ? new object[] { root, powershell, renderOutput } : new object[] { root, powershell });
        } catch (Exception ex) {
            if (renderMode) {
                Exception inner = ex is TargetInvocationException && ex.InnerException != null ? ex.InnerException : ex;
                try { Console.Error.WriteLine("RENDER_LAUNCHER_FAILED " + inner.GetType().Name + ": " + inner.Message); } catch { }
                return 2;
            }
            // Never restart after handing ownership to the host. It could already own a live engine.
            if (enteredHost) { Console.WriteLine("Setup paused. Open SEND-TO-INSTALLER.txt with your installer. If the help note could not be saved, keep the original console open for review."); return 1; }
            Console.WriteLine("Opening the original setup console.");
            ClearBridgeEnvironment();
            return LegacyProgram.Run();
        }
    }
}
