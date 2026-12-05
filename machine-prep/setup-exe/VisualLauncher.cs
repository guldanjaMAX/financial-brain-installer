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
                if (args.Length == 0 || instance == null) {
                    SetupInstanceControl.StopEarlier();
                    if (instance == null) instance = SetupLaunchLock.TryAcquire(waitMilliseconds: 5000);
                }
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
            // Preserve the normal finished flow when its current kit is available.
            if (!test && FinishedSetupRerun.Offer(Environment.GetEnvironmentVariable("LOCALAPPDATA"), root)) return 0;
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
                var stop = storage == null ? null : storage.Stop;
                if (stop == null) {
                    try {
                        stop = SetupStorage.CheckSpace("launcher", Path.GetTempPath(),
                            Environment.GetEnvironmentVariable("LOCALAPPDATA"), Application.ExecutablePath);
                    } catch (Exception error) {
                        if (!SetupStorage.IsPathProbeFailure(error)) throw;
                    }
                }
                return NativeRecovery.ShowInitial(startupFailure, log.Tail(), stop);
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
// Missing-kit cold reruns need no product command, network check or checkpoint migration.
// Completion markers select this screen only; they never authorize opening a Brain.
internal static class FinishedSetupRerun
{
    private static void CheckPath(string path)
    {
        if (String.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) throw new InvalidDataException("FINISHED_PATH");
        for (string part = Path.GetFullPath(path); part != null; part = Path.GetDirectoryName(part)) {
            try {
                if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("FINISHED_PATH");
            } catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { }
        }
    }
    internal static bool HasFinished(string local)
    {
        CheckPath(local);
        string run = Path.Combine(local, "FinancialBrainClient", "0436");
        CheckPath(run);
        string context = Path.Combine(run, "SETUP-FINISHED.json");
        CheckPath(context);
        // Recognize both old marker-only installs and the newer context file.
        // Do not parse or trust an old context's identity/hostname to launch anything.
        return NativeSetupProgress.Read(local) == "finished" || File.Exists(context) || Directory.Exists(context);
    }
    internal static bool KitMissing(string local, string digest)
    {
        return KitMissing(local, Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), digest);
    }
    internal static bool KitMissing(string local, string documents, string digest)
    {
        if (String.IsNullOrEmpty(local) || !System.Text.RegularExpressions.Regex.IsMatch(digest, @"\A[a-f0-9]{64}\z"))
            throw new InvalidDataException("FINISHED_KIT_PIN");
        string kit = Path.Combine(local, "FinancialBrain", "kit-" + digest);
        CheckPath(kit);
        if (Directory.Exists(kit))
            return !File.Exists(Path.Combine(kit, "steps.ps1")) || !File.Exists(Path.Combine(kit, "start.ps1"));
        // Previous Setup versions wrote this exact pinned kit under Documents.
        // Keep existing owners on their Finish route; the loader still verifies its bytes.
        if (String.IsNullOrEmpty(documents)) return true;
        kit = Path.Combine(documents, "Financial Brain", "kit-" + digest);
        CheckPath(kit);
        return !File.Exists(Path.Combine(kit, "steps.ps1")) || !File.Exists(Path.Combine(kit, "start.ps1"));
    }
    internal static bool Offer(string local, string verifiedRoot)
    {
        return Offer(local, () => {
            // ExtractBundle has checked this source against the embedded manifest.
            // Read the current bundle pin, never an arbitrary cached kit or saved URL.
            string engine = File.ReadAllText(Path.Combine(verifiedRoot, "engine", "setup.ps1"));
            var pins = System.Text.RegularExpressions.Regex.Matches(engine, @"(?m)^\$script:BundleSha256 = '([a-f0-9]{64})'\r?$");
            if (pins.Count != 1) throw new InvalidDataException("FINISHED_KIT_PIN");
            return KitMissing(local, pins[0].Groups[1].Value);
        }, ConfirmNewBrain, () => Archive(local), () => {
            MessageBox.Show("Setup could not start again. Your earlier records were kept. Close Setup and use a new Windows user, or ask your installer to review the saved setup.",
                "Financial Brain Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
        });
    }
    // True means stop startup. Close and every archive failure leave the engine stopped.
    internal static bool Offer(string local, Func<bool> kitMissing, Func<bool> startNew, Action archive, Action failed)
    {
        try {
            if (!HasFinished(local) || !kitMissing()) return false;
            if (!startNew()) return true;
            archive();
            return false;
        } catch {
            try { failed(); } catch { }
            return true;
        }
    }
    private static bool ConfirmNewBrain()
    {
        using (var window = new Form())
        using (var text = new Label())
        using (var start = new Button())
        using (var close = new Button()) {
            window.Text = "Financial Brain Setup";
            window.StartPosition = FormStartPosition.CenterScreen;
            window.ClientSize = new System.Drawing.Size(560, 240);
            window.AutoScaleMode = AutoScaleMode.Font;
            window.FormBorderStyle = FormBorderStyle.FixedDialog;
            window.MaximizeBox = window.MinimizeBox = false;
            text.Text = "Setup found your completed setup, but its local setup files are missing.\r\n\r\nYou can keep using your existing Brain, or start setup for a new Brain. Starting again keeps your earlier setup records in a backup folder.";
            text.SetBounds(24, 24, 512, 144);
            start.Text = "Start a new Brain"; start.SetBounds(214, 184, 166, 36); start.DialogResult = DialogResult.OK;
            close.Text = "Close"; close.SetBounds(392, 184, 144, 36); close.DialogResult = DialogResult.Cancel;
            window.Controls.AddRange(new Control[] { text, start, close });
            window.AcceptButton = close; window.CancelButton = close;
            return window.ShowDialog() == DialogResult.OK;
        }
    }
    internal static void Archive(string local)
    {
        Archive(local, Directory.Move, File.Move);
    }
    internal static void Archive(string local, Action<string, string> moveDirectory, Action<string, string> moveFile)
    {
        CheckPath(local);
        string run = Path.Combine(local, "FinancialBrainClient", "0436");
        string draft = Path.Combine(local, "FinancialBrainSetup", "onboarding-choices-v1.json");
        CheckPath(run); CheckPath(draft);
        if (!Directory.Exists(run) || Directory.Exists(draft)) throw new InvalidDataException("FINISHED_PATH");
        string suffix = ".saved-" + Guid.NewGuid().ToString("N");
        bool movedDraft = false;
        try {
            if (File.Exists(draft)) { moveFile(draft, draft + suffix); movedDraft = true; }
            moveDirectory(run, run + suffix);
        } catch {
            // If rollback also fails, retain both copies for installer review.
            // Offer still prevents the engine from starting after either failure.
            if (movedDraft) moveFile(draft + suffix, draft);
            throw;
        }
    }
}

internal static class SetupInstanceControl
{
    [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    internal static bool ShouldStop(int pid, int currentPid, string sid, string currentSid,
        DateTime started, DateTime currentStarted, string product, string company)
    {
        return pid != currentPid && sid != null && sid == currentSid && started < currentStarted &&
            product == "Financial Brain Setup" && company == "Financial Brain LLC";
    }
    internal static void StopEarlier(IEnumerable<Process> candidates = null)
    {
        using (var current = Process.GetCurrentProcess())
        using (var identity = WindowsIdentity.GetCurrent()) {
            DateTime currentStarted = current.StartTime.ToUniversalTime();
            foreach (var process in candidates ?? Process.GetProcesses()) using (process) {
                IntPtr token = IntPtr.Zero;
                try {
                    if (process.Id == current.Id || process.StartTime.ToUniversalTime() >= currentStarted) continue;
                    // Inspect the token on the same process handle that Kill uses. Never use a name-only kill.
                    if (!OpenProcessToken(process.Handle, 8, out token)) continue;
                    string sid;
                    using (var owner = new WindowsIdentity(token)) sid = owner.User.Value;
                    if (sid != identity.User.Value) continue;
                    var version = process.MainModule.FileVersionInfo;
                    if (!ShouldStop(process.Id, current.Id, sid, identity.User.Value,
                        process.StartTime.ToUniversalTime(), currentStarted, version.ProductName, version.CompanyName)) continue;
                    process.Kill();
                    if (process.WaitForExit(5000)) Log("Earlier Financial Brain Setup closed.");
                } catch (System.ComponentModel.Win32Exception) { }
                  catch (InvalidOperationException) { }
                  catch (NotSupportedException) { }
                finally { if (token != IntPtr.Zero) CloseHandle(token); }
            }
        }
    }
    private static void Log(string line)
    {
        Console.WriteLine(line);
        try {
            string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (String.IsNullOrEmpty(local)) return;
            string directory = Path.Combine(local, "FinancialBrainSetup");
            for (string parent = directory; !String.IsNullOrEmpty(parent); parent = Path.GetDirectoryName(parent))
                if (Directory.Exists(parent) && (File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0) return;
            Directory.CreateDirectory(directory);
            string file = Path.Combine(directory, "startup.log");
            if (File.Exists(file) && (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) return;
            File.AppendAllText(file, line + Environment.NewLine);
        } catch (IOException) { }
          catch (UnauthorizedAccessException) { }
    }
}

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

