// Offline Windows regression. Only synthetic child processes and native controls.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class RetryLivenessTest
{
    private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    private static int checks;
    private static string Executable { get { return Assembly.GetExecutingAssembly().Location; } }
    private static void Check(bool value, string name)
    {
        if (!value) throw new Exception(name);
        checks++; Console.WriteLine("PASS " + name);
    }
    private static void Wait(Func<bool> condition, string name)
    {
        var elapsed = Stopwatch.StartNew();
        while (!condition()) {
            if (elapsed.ElapsedMilliseconds > 20000) throw new Exception("TIMEOUT_" + name);
            Application.DoEvents(); Thread.Sleep(15);
        }
    }
    private static Process Child(string mode, string folder)
    {
        return Process.Start(new ProcessStartInfo(Executable, mode + " " + EngineSession.QuoteArgument(folder)) {
            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden
        });
    }
    private static T Get<T>(VisualHost host, string name) { return (T)typeof(VisualHost).GetField(name, Private).GetValue(host); }
    private static void Set(VisualHost host, string name, object value) { typeof(VisualHost).GetField(name, Private).SetValue(host, value); }
    private static void Invoke(VisualHost host, string name, params object[] args) { typeof(VisualHost).GetMethod(name, Private).Invoke(host, args); }
    private static void Link(LinkLabel link)
    {
        typeof(LinkLabel).GetMethod("OnLinkClicked", Private).Invoke(link,
            new object[] { new LinkLabelLinkClickedEventArgs(link.Links[0]) });
    }
    private static int Helper(string mode, string folder)
    {
        Directory.CreateDirectory(folder);
        if (mode == "parent") {
            using (var child = Child("creation", folder)) {
                while (!File.Exists(Path.Combine(folder, "creation-ready"))) Thread.Sleep(15);
                while (!File.Exists(Path.Combine(folder, "engine-stop"))) Thread.Sleep(15);
                Console.WriteLine("hold-drain");
                return 0;
            }
        }
        if (mode == "creation") {
            using (var child = Child("child", folder)) {
                while (!File.Exists(Path.Combine(folder, "child-ready"))) Thread.Sleep(15);
                File.WriteAllText(Path.Combine(folder, "creation-pid"), Process.GetCurrentProcess().Id.ToString());
                File.WriteAllText(Path.Combine(folder, "creation-ready"), "entered");
                while (!File.Exists(Path.Combine(folder, "creation-stop"))) Thread.Sleep(15);
                return 0;
            }
        }
        File.WriteAllText(Path.Combine(folder, "child-ready"), "entered");
        while (!File.Exists(Path.Combine(folder, "child-stop"))) Thread.Sleep(15);
        return 0;
    }
    private static int Auth(string verb)
    {
        string folder = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        File.AppendAllText(Path.Combine(folder, "auth-starts"), verb + "\n");
        if (verb == "status") return 1;
        File.WriteAllText(Path.Combine(folder, "auth-ready"), "entered");
        Thread.Sleep(Timeout.Infinite);
        return 0;
    }
    private static void ClosePaused(string output)
    {
        using (var host = (VisualHost)typeof(VisualHost).GetConstructors(Private).Single().Invoke(new object[] { output, null, null })) {
            var owner = Get<HostOwnership>(host, "ownership");
            Check(owner.Ready() && owner.TryStart(true, true) && owner.Recover(), "paused-close-active-ownership-reached");
            Set(host, "recovering", true);
            host.ShowInTaskbar = false; host.Show();
            host.Close(); Application.DoEvents();
            Check(host.IsDisposed, "paused-with-no-owned-work-closes-in-one-click");
        }
    }
    private static void AuthHandles()
    {
        string folder = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        object gate = typeof(SetupClaudeProcess).GetField("authGate", BindingFlags.Static | BindingFlags.NonPublic).GetValue(null);
        using (var held = new ManualResetEvent(false))
        using (var release = new ManualResetEvent(false)) {
            var holding = Task.Run(() => { lock (gate) { held.Set(); release.WaitOne(5000); } });
            Check(held.WaitOne(5000), "auth-launch-gate-reached");
            try { Check(!SetupClaudeProcess.AuthProcessesExited, "busy-auth-launch-does-not-block-ui"); }
            finally { release.Set(); holding.GetAwaiter().GetResult(); }
        }
        using (var cancel = new CancellationTokenSource()) {
            Task<string> task = SetupClaudeProcess.Authenticate(Executable, cancel.Token, 30000, 50);
            Wait(() => File.Exists(Path.Combine(folder, "auth-ready")), "auth-entered");
            Check(!SetupClaudeProcess.AuthProcessesExited, "live-native-auth-handle-blocks-restart");
            cancel.Cancel();
            Wait(() => task.IsCompleted, "auth-cancelled");
            try { task.GetAwaiter().GetResult(); } catch (OperationCanceledException) { }
            Check(SetupClaudeProcess.AuthProcessesExited, "cancelled-auth-handle-exit-releases-restart");
            string before = File.ReadAllText(Path.Combine(folder, "auth-starts"));
            var denied = SetupClaudeProcess.Authenticate(Executable, cancel.Token, 30000, 50);
            Wait(() => denied.IsCompleted, "auth-cancel-gate");
            try { denied.GetAwaiter().GetResult(); } catch (OperationCanceledException) { }
            Check(File.ReadAllText(Path.Combine(folder, "auth-starts")) == before && before.Contains("login"),
                "reached-cancelled-auth-does-not-start-a-helper");
        }
    }
    private static void Layout(string output)
    {
        foreach (int width in new[] { 390, 800, 1366 })
        foreach (float dpi in new[] { 1f, 1.25f, 1.5f })
        using (var form = new Form()) {
            form.AutoScaleMode = AutoScaleMode.None; form.ShowInTaskbar = false;
            form.ClientSize = new Size(width, 844);
            var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form, "claude-sign-in-failed", new SetupHelp(null),
                "fixture-build", true, false, retry: () => {});
            panel.RenderScale = dpi;
            form.Show(); NativeRecovery.UpdateRetry(form, false, 60000); Application.DoEvents();
            foreach (Control control in panel.Controls) {
                if (!control.Visible) continue;
                Check(control.Left >= 0 && control.Right <= panel.ClientSize.Width, "no-horizontal-overflow-" + width + "-" + dpi);
                Check(control.Font.SizeInPoints * 96f / 72f >= 15.99f, "readable-control-" + width + "-" + dpi);
            }
            Check(panel.AutoScrollMinSize.Width == 0 && panel.Primary.Enabled && panel.Secondary.Text == "Get help",
                "vertical-scroll-and-bounded-actions-" + width + "-" + dpi);
            if (width == 390) Check(panel.Secondary.Top > panel.Primary.Bottom, "narrow-actions-stack-" + dpi);
            NativeRecovery.UpdateRetry(form, false, 15000, true); Application.DoEvents();
            Check(!panel.Primary.Enabled && panel.Secondary.Visible && panel.Secondary.Text == "Get help" &&
                panel.Status.Text.Contains("Choose Get help") && panel.Status.Text.Contains("Keep this window open"),
                "15s-live-owner-has-help-without-retry-" + width + "-" + dpi);
            Check(panel.Fits() && panel.AutoScrollMinSize.Width == 0,
                "15s-help-text-fits-with-vertical-scroll-" + width + "-" + dpi);
            foreach (Control control in panel.Controls) {
                if (!control.Visible) continue;
                Check(control.Left >= 0 && control.Right <= panel.ClientSize.Width &&
                    control.Font.SizeInPoints * 96f / 72f >= 15.99f,
                    "15s-readable-no-horizontal-overflow-" + width + "-" + dpi);
            }
            using (var bitmap = new Bitmap(form.ClientSize.Width, form.ClientSize.Height)) {
                form.DrawToBitmap(bitmap, form.ClientRectangle);
                bitmap.Save(Path.Combine(output, "recovery-" + width + "-" + (int)(dpi * 100) + ".png"));
            }
        }
    }
    [STAThread] private static int Main(string[] args)
    {
        if (args[0] == "parent" || args[0] == "creation" || args[0] == "child") return Helper(args[0], args[1]);
        if (args[0] == "auth") return Auth(args[1]);
        string output = args[0], tree = Path.Combine(output, "tree"), outsider = Path.Combine(output, "outside");
        Directory.CreateDirectory(tree); Directory.CreateDirectory(outsider);
        var drainEntered = new ManualResetEvent(false);
        var drainRelease = new ManualResetEvent(false);
        EngineSession engine = null;
        Process creation = null;
        VisualHost host = null;
        var cycle = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using (var independent = Child("child", outsider)) {
            try {
                Application.EnableVisualStyles();
                AuthHandles();
                using (var noOwner = new Form()) {
                    NativeRecovery.AttachPanel(noOwner, "setup-interrupted", new SetupHelp(null), "offline", false, false,
                        null, null, "unknown", null, () => {});
                    var unknown = noOwner.Controls.OfType<RecoveryPagePanel>().Single();
                    NativeRecovery.UpdateRetry(noOwner, false, 60000, false);
                    Check(unknown.Primary.Enabled && unknown.Status.Text.Contains("Choose Get help") && unknown.Secondary.Text == "Get help",
                        "missing-owner-retains-bounded-explanatory-action");
                }
                string seen = "";
                engine = EngineSession.StartAttached(Executable, new[] { "parent", tree }, new EngineLaunch {
                    WorkingDirectory = tree, Environment = new Dictionary<string, string>(),
                    CaptureTerminal = (chars, count) => {
                        seen += new string(chars, 0, count);
                        if (seen.Contains("hold-drain")) {
                            drainEntered.Set();
                            if (!drainRelease.WaitOne(30000)) throw new Exception("DRAIN_FIXTURE_TIMEOUT");
                        }
                    }
                });
                Wait(() => File.Exists(Path.Combine(tree, "creation-ready")), "owned-creation-and-grandchild-entered");
                creation = Process.GetProcessById(Int32.Parse(File.ReadAllText(Path.Combine(tree, "creation-pid"))));
                Wait(() => File.Exists(Path.Combine(outsider, "child-ready")), "unrelated-child-entered");
                host = (VisualHost)typeof(VisualHost).GetConstructors(Private).Single().Invoke(new object[] { output, null, null });
                Set(host, "help", new SetupHelp(null));
                Set(host, "engine", engine); Set(host, "engineCycle", cycle.Task);
                var tail = new EngineOutputTail();
                var marker = "Engine stage claude\nEngine stop claude claude-auth -\n".ToCharArray();
                tail.Append(marker, marker.Length); Set(host, "engineOutput", tail);
                var ownership = Get<HostOwnership>(host, "ownership");
                Check(ownership.Ready() && ownership.TryStart(true, true), "active-host-decision-reached");
                host.ShowInTaskbar = false; host.Show();
                Invoke(host, "Recover", "claude-sign-in-failed", false);
                var panel = host.Controls.OfType<RecoveryPagePanel>().Single();
                Check(!panel.Primary.Enabled && !engine.HasExited, "live-engine-disables-retry-before-bound");
                host.Close(); Application.DoEvents();
                Check(!host.IsDisposed && engine.HasLiveOwnedProcesses, "close-still-waits-for-running-owned-work");
                NativeRecovery.UpdateRetry(host, false, 59999, engine.HasLiveOwnedProcesses);
                Check(!panel.Primary.Enabled, "59999ms-still-waits-for-exit-proof");
                Check(engine.HasLiveOwnedProcesses, "creation-tree-observer-reached");
                NativeRecovery.UpdateRetry(host, false, 60000, engine.HasLiveOwnedProcesses);
                Check(!panel.Primary.Enabled, "known-live-creation-blocks-at-60-seconds");
                // Exercise the real click guard even if a stale/unknown UI enabled it.
                Invoke(host, "RetrySetup");
                Check(!Get<bool>(host, "retrying") && Get<int>(host, "engineStartAttempts") == 0 && !panel.Primary.Enabled &&
                    panel.Status.Text.Contains("still stopping"), "live-engine-click-explains-wait-without-overlapping-launch");
                File.WriteAllText(Path.Combine(tree, "engine-stop"), "release");
                Wait(() => engine.HasExited && drainEntered.WaitOne(0), "engine-exit-with-held-output-drain");
                Check(!engine.HasDrained && !engine.HasOwnedProcessesExited, "live-owned-helper-blocks-after-engine-exit");
                NativeRecovery.UpdateRetry(host, false, 900000, engine.HasLiveOwnedProcesses);
                Check(!panel.Primary.Enabled && engine.HasLiveOwnedProcesses, "known-live-creation-blocks-after-15-minutes");
                File.WriteAllText(Path.Combine(tree, "creation-stop"), "release");
                Wait(() => creation.HasExited, "creation-child-native-exit");
                Check(engine.HasLiveOwnedProcesses && !engine.HasOwnedProcessesExited,
                    "creation-grandchild-retains-ownership-after-both-parents-exit");
                Invoke(host, "RetrySetup");
                Check(!Get<bool>(host, "retrying") && !independent.HasExited, "late-click-preserves-live-grandchild-and-unrelated-process");
                Link(panel.Secondary);
                var help = host.Controls.Find("RecoveryHelp", true).Single();
                Check(help.Visible, "help-panel-reached-before-final-helper-exit");
                File.WriteAllText(Path.Combine(tree, "child-stop"), "release");
                Wait(() => engine.HasOwnedProcessesExited, "owned-tree-empty");
                Invoke(host, "RefreshRecoveryRetry");
                Invoke(host, "Recover", "engine-exited", true);
                Check(!engine.HasDrained && help.Visible && host.Controls.Find("RecoveryHelp", true).Single() == help &&
                    !panel.Primary.Enabled, "exit-proof-preserves-help-while-terminal-drain-is-blocked");
                Link((LinkLabel)host.Controls.Find("RecoveryBack", true).Single());
                Check(panel.Primary.Enabled && panel.Secondary.Text == "Get help", "back-to-setup-enables-retry-without-drain");
                panel.Primary.PerformClick(); panel.Primary.PerformClick();
                Check(Get<bool>(host, "retrying") && Get<TaskCompletionSource<bool>>(host, "recoveryReleased").Task.IsCompleted &&
                    !panel.Primary.Enabled && Get<int>(host, "engineStartAttempts") == 0, "real-retry-releases-old-cycle-once-before-relaunch");
                Check(!independent.HasExited, "unrelated-process-is-still-alive-after-retry");
                host.Dispose(); host = null;
                cycle.TrySetResult(true); Application.DoEvents();
                drainRelease.Set();
                Wait(() => engine.HasDrained, "drain-fixture-released");
                ClosePaused(output);
                Layout(output);
                string receipt = "PASS " + checks + "/" + checks + " checks; 9 native PNGs; no browser, product CLI, credentials or endpoint.";
                File.WriteAllText(Path.Combine(output, "retry-receipt.txt"), receipt);
                Console.WriteLine(receipt); return 0;
            } catch (Exception error) {
                Console.WriteLine("FAIL " + error.GetBaseException().Message); return 1;
            } finally {
                File.WriteAllText(Path.Combine(tree, "engine-stop"), "release");
                File.WriteAllText(Path.Combine(tree, "child-stop"), "release");
                File.WriteAllText(Path.Combine(tree, "creation-stop"), "release");
                if (creation != null) creation.Dispose();
                File.WriteAllText(Path.Combine(outsider, "child-stop"), "release");
                drainRelease.Set();
                if (host != null) host.Dispose();
                cycle.TrySetResult(true); Application.DoEvents();
                independent.WaitForExit(5000);
                if (engine != null) engine.DisposeAfterDrain().Wait(5000);
            }
        }
    }
}
