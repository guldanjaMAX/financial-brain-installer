using System;
using System.Collections.Generic;
#if !TEXT_ONLY
using System.Diagnostics;
#endif
#if !TEXT_ONLY
using System.Windows.Forms;
using System.Threading;
#endif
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
            bool writing = false;
            try {
            writing = true;
            Directory.CreateDirectory(root);
            writing = false;
            using (Stream bytes = assembly.GetManifestResourceStream("bundle.zip"))
            using (ZipArchive zip = new ZipArchive(bytes, ZipArchiveMode.Read)) {
                HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (zip.Entries.Count != expected.Count) throw new InvalidDataException("BUNDLE_COUNT");
                foreach (ZipArchiveEntry entry in zip.Entries) {
                    string name = entry.FullName;
                    if (!expected.ContainsKey(name) || !seen.Add(name) || name.Contains("..") || name.Contains("\\") || name.StartsWith("/") || name.Contains(":")) throw new InvalidDataException("BUNDLE_PATH");
                    string target = Path.GetFullPath(Path.Combine(root, name.Replace('/', Path.DirectorySeparatorChar)));
                    if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal)) throw new InvalidDataException("BUNDLE_PATH");
                    writing = true;
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    using (Stream input = entry.Open())
                    using (FileStream output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(output);
                    writing = false;
                    using (FileStream verify = File.OpenRead(target)) if (!String.Equals(Hash(verify), (string)expected[name], StringComparison.Ordinal)) throw new InvalidDataException("BUNDLE_HASH");
                }
            }
            return root;
            } catch (Exception error) {
#if !TEXT_ONLY
                var stop = writing ? SetupStorage.ForWriteFailure("launcher", root, Application.ExecutablePath, error) : null;
                if (stop != null) throw new SetupStorageException(stop);
#endif
                throw;
            }
        }
    }

    private static void ClearBridgeEnvironment()
    {
        foreach (string name in new[] { "BRAIN_SETUP_SESSION", "BRAIN_SETUP_EXE", "BRAIN_SETUP_OPTIONAL_LINKS", "BRAIN_SETUP_RECONNECT",
            "BRAIN_SETUP_RECONNECT_HOST", "BRAIN_SETUP_PARENT_PID", "BRAIN_SETUP_CONTROL_PIPE",
            "BRAIN_SETUP_PROVIDER_PIPE", "BRAIN_SETUP_CONTROL_RUN", "BRAIN_SETUP_CONTROL_BUILD", "BRAIN_SETUP_CONTROL_CATALOG",
            "BRAIN_SETUP_SCOPE_DIGESTS", "BRAIN_SETUP_CHOICES", "BRAIN_SETUP_FOLDER_SELECTION",
            "BRAIN_SETUP_APPROVED_WELCOME", "BRAIN_SETUP_APPROVED_REVIEW",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_USER_DATA_FOLDER", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE", "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER", "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
            "WEBVIEW2_CHANNEL_SEARCH_KIND", "WEBVIEW2_RELEASE_CHANNELS" })
            Environment.SetEnvironmentVariable(name, null);
    }

    [STAThread]
    private static int Main(string[] args)
    {
#if !TEXT_ONLY
        bool fallbackTest = args.Length > 0 && args[0] == "--test-native-recovery";
        if (!fallbackTest) {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
        }
#endif
        for (;;) {
            int result = Run(args);
            if (result != 3) return result;
        }
    }
    private static int Run(string[] args)
    {
        ClearBridgeEnvironment();
        Environment.SetEnvironmentVariable("BRAIN_SETUP_PROXY", null);
#if TEXT_ONLY
        if (Array.IndexOf(args, "--render-screens") >= 0 || Array.IndexOf(args, "--test-native-recovery") >= 0 ||
            Array.IndexOf(args, "--test-text-fallback") >= 0) return 2;
        return LegacyProgram.Run();
#else
#if SETUP_PREVIEW
        const bool preview = true;
#else
        const bool preview = false;
#endif
#if SETUP_TEST
        // TEST executable only (build.ps1 -TestBuild). An owner build has no such switch.
        if (args.Length > 0 && args[0] == "--test-autopilot") return RunAutopilot(args);
#endif
        bool fallbackTest = args.Length > 0 && args[0] == "--test-native-recovery";
        bool renderTest = args.Length > 0 && args[0] == "--render-screens";
        bool test = fallbackTest || renderTest;
        string output = null;
        if (test) {
            if (args.Length != 2 || String.IsNullOrWhiteSpace(args[1])) return 2;
            try {
                if (!Path.IsPathRooted(args[1])) return 2;
                output = Path.GetFullPath(args[1]);
                if (Directory.Exists(output) || File.Exists(output)) return 2;
            } catch { return 2; }
        } else if (args.Length != 0 && !(args.Length == 1 && args[0] == "--skip-update")) return 2;

        bool ownsWindow = false;
        string startupFailure = "sdk-load-failed";
        SetupLaunchLock instance = null;
        try {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
                if (!test && new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                    return NativeRecovery.ShowInitial("normal-user-required");
            }
            if (!test) {
                startupFailure = "proxy-settings";
                try { BrainWindowsProxy.Initialize(); }
                catch (Exception proxyError) {
                    string code = BrainWindowsProxy.Code(proxyError);
                    return NativeRecovery.ShowInitial(code == "PROXY_AUTOMATIC" ? "proxy-auto" :
                        code == "PROXY_AUTH_REQUIRED" ? "proxy-auth" : "proxy-settings");
                }
            }
            if (fallbackTest)
                return WriteRecoveryReceipt(output);
            if (!test) {
                // The verified updater starts --skip-update before it writes the handoff receipt.
                instance = SetupLaunchLock.TryAcquire(waitMilliseconds: args.Length == 1 ? 5000 : 0);
                if (instance == null) {
                    using (var log = new SetupLaunchLog(preview)) log.Add(SetupLaunchLog.Event.DuplicateWindow);
                    MessageBox.Show("Setup is already open. Return to the other Setup window to continue.",
                        "Financial Brain Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 1;
                }
            }
            if (!test) {
                var storage = SetupStorage.Check("launcher", Path.GetTempPath(),
                    Environment.GetEnvironmentVariable("LOCALAPPDATA"), Application.ExecutablePath);
                if (storage != null) throw new SetupStorageException(storage);
            }
            startupFailure = "bundle-invalid";
            string root = ExtractBundle();
            if (root == null) throw new InvalidDataException("BUNDLE_MISSING");
            startupFailure = "sdk-load-failed";
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            if (!test && args.Length == 0) {
                string result = Path.Combine(root, "update-started.txt");
                var update = new ProcessStartInfo(powershell) {
                    UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                    Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + Path.Combine(root, "update.ps1") +
                        "\" -CurrentVersion " + Assembly.GetExecutingAssembly().GetName().Version + " -WorkRoot \"" + root +
                        "\" -ResultPath \"" + result + "\""
                };
                using (var process = Process.Start(update)) if (process != null) process.WaitForExit();
                if (File.Exists(result)) return 0;
            }
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e) {
                string name = new AssemblyName(e.Name).Name;
                if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                return Assembly.LoadFrom(Path.Combine(root, name + ".dll"));
            };
            if (!SetDllDirectory(root)) throw new InvalidOperationException("SDK_NATIVE_PATH");
            var host = Assembly.LoadFrom(Path.Combine(root, "VisualHost.dll")).GetType("VisualHost", true);
            var method = host.GetMethod(renderTest ? "Render" : "Run", BindingFlags.Public | BindingFlags.Static);
            object[] arguments = renderTest ? new object[] { root, powershell, output } :
                new object[] { root, powershell, (Action)(() => ownsWindow = true), preview };
            return (int)method.Invoke(null, arguments);
        } catch (Exception failure) {
            if (test) return 2;
            if (ownsWindow) return 1;
            using (var log = new SetupLaunchLog(preview)) {
                log.Add(SetupLaunchLog.Event.LauncherOpened);
                log.Add(SetupLaunchLog.Event.SdkLoadFailed);
                var storage = failure as SetupStorageException;
                return NativeRecovery.ShowInitial(startupFailure, log.Tail(), storage == null ? null : storage.Stop);
            }
        } finally { if (instance != null) instance.Dispose(); }
#endif
    }

#if SETUP_TEST
    // Unattended cloud-test entry. No updater (a TEST build must never replace itself
    // with an owner build), no admin token, one window per user, same bundle checks.
    private static int RunAutopilot(string[] args)
    {
        if (args.Length != 3 || String.IsNullOrWhiteSpace(args[1]) || String.IsNullOrWhiteSpace(args[2]) ||
            !Path.IsPathRooted(args[1]) || !Path.IsPathRooted(args[2])) return 2;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return 2;
        try { BrainWindowsProxy.Initialize(); } catch { return 2; }
        SetupLaunchLock instance = SetupLaunchLock.TryAcquire();
        if (instance == null) return 2;
        try {
            if (SetupStorage.Check("launcher", Path.GetTempPath(), Environment.GetEnvironmentVariable("LOCALAPPDATA"),
                Application.ExecutablePath) != null) return 2;
            string root = ExtractBundle();
            if (root == null) return 2;
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e) {
                string name = new AssemblyName(e.Name).Name;
                if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                return Assembly.LoadFrom(Path.Combine(root, name + ".dll"));
            };
            if (!SetDllDirectory(root)) return 2;
            var host = Assembly.LoadFrom(Path.Combine(root, "VisualHost.dll")).GetType("VisualHost", true);
            var method = host.GetMethod("RunTest", BindingFlags.Public | BindingFlags.Static);
            int status = (int)method.Invoke(null, new object[] { root, powershell, (Action)(() => { }),
                Path.GetFullPath(args[1]), Path.GetFullPath(args[2]) });
            return status == 3 ? 2 : status; // never loop back into Run() with a consumed one-shot file
        } catch { return 2; }
        finally { instance.Dispose(); }
    }
#endif
#if !TEXT_ONLY
    private static int WriteRecoveryReceipt(string output)
    {
        var ownership = new HostOwnership();
        ownership.Recover();
        bool started = ownership.TryStart(true, true);
        bool panelConstructed;
        using (var window = new Form()) {
            NativeRecovery.AttachTo(window, "runtime-missing");
            panelConstructed = window.Controls.Find("RecoveryInstruction", true).Length == 1;
        }
        Directory.CreateDirectory(output);
        File.WriteAllText(Path.Combine(output, "fallback-receipt.json"), Json.Serialize(new {
            schema = 2, mode = "runtime-missing-native-recovery", runtimeProbeAttempts = 0, panelConstructed = panelConstructed,
            engineStartAttempts = started ? 1 : 0, textFallbackAttempts = 0
        }), new UTF8Encoding(false));
        return started || !panelConstructed ? 2 : 0;
    }
#endif
}

#if !TEXT_ONLY
internal sealed class SetupLaunchLock : IDisposable
{
    private readonly Mutex mutex;
    private SetupLaunchLock(Mutex mutex) { this.mutex = mutex; }

    internal static SetupLaunchLock TryAcquire(string application = "FinancialBrainSetup.Visual", int waitMilliseconds = 0)
    {
        string sid;
        using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
        var mutex = new Mutex(false, @"Global\" + application + "." + sid);
        try {
            bool acquired;
            try { acquired = mutex.WaitOne(waitMilliseconds); }
            catch (AbandonedMutexException) { acquired = true; }
            if (acquired) return new SetupLaunchLock(mutex);
        } catch { mutex.Dispose(); throw; }
        mutex.Dispose();
        return null;
    }

    public void Dispose()
    {
        mutex.ReleaseMutex();
        mutex.Dispose();
    }
}
#endif

