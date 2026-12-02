using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyVersion("0.4.36.2")]
internal static class ControlLostTest
{
    private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    private static readonly Type Host = typeof(VisualHost);
    private static int exit = 1;

    [STAThread]
    private static int Main(string[] args)
    {
        string root = args[0], mode = args[1];
#if !BASELINE
        if (mode == "diagnostics") {
            Diagnostics(root).GetAwaiter().GetResult();
            return 0;
        }
#endif
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
#if BASELINE
        object[] parameters = { root, null };
#else
        using (var log = new SetupLaunchLog(false)) {
        object[] parameters = { root, null, log };
#endif
        using (var window = (VisualHost)Host.GetConstructors(Private).Single().Invoke(parameters)) {
            var intake = new FixtureIntake();
            Host.GetField("help", Private).SetValue(window, new SetupHelp(intake));
            var panel = NativeRecovery.AttachPanel(window, "help-requested", new SetupHelp(null), "0.4.36.2", false, true);
            Host.GetField("startupPanel", Private).SetValue(window, panel);
            window.Shown += async delegate {
                try {
                    var open = (Task)Host.GetMethod("Open", Private).Invoke(window, null);
#if !BASELINE
                    if (mode == "window") {
                        var lose = Host.GetMethod("WindowLost", Private);
                        var first = (Task)lose.Invoke(window, new object[] {
                            Get<int>(window, "openingGeneration"), SetupLaunchLog.Event.WindowLost });
                        Check(Get<int>(window, "openingAttempts") == 2, "view startup retries once before opening a helper");
                        await (Task)lose.Invoke(window, new object[] {
                            Get<int>(window, "openingGeneration"), SetupLaunchLog.Event.StartupTimeout });
                        await Task.WhenAll(open, first);
                        Check(Get<int>(window, "engineStartAttempts") == 0 && Find(window, "RecoveryRetry").Enabled,
                            "two view startup faults leave the native retry available");
                        Capture(window, Path.Combine(root, "recovery.png"));
                        ((Button)Find(window, "RecoveryRetry")).PerformClick();
                        await Wait(() => Get<Control>(window, "startupPanel") == null, "window-reopens");
                        Check(Get<int>(window, "engineStartAttempts") == 0, "fresh window retry still requires owner review");
                        exit = 0;
                        return;
                    }
#endif
                    await open;
                    await Wait(() => Get<Control>(window, "startupPanel") == null, "webview-ready");
                    var run = Approve(window);
#if BASELINE
                    await Wait(() => Get<bool>(window, "recovering"), "shipped-recovery");
                    All(window).OfType<TextBox>().First().Text = "fixture@example.com";
                    All(window).OfType<Button>().Single(button => button.Text == "Send help note").PerformClick();
                    await Wait(() => intake.Note != null, "shipped-note-available");
                    Check(intake.Note.Stage == "launcher" && intake.Note.ReasonCode == "control-lost" &&
                        intake.Note.CheckpointClass == "unknown",
                        "Windows pipe disconnect emits the incident signature");
                    await run;
#else
                    if (mode == "exit" || mode == "timeout") {
                        await run;
                        Check(Attempts(root) == 2 && Get<int>(window, "fallbackExit") == 0 && Find(window, "RecoveryRetry") == null,
                            mode + " automatically recovers on exactly one new handoff");
                    } else {
                        await Wait(() => Find(window, "RecoveryRetry") != null, "retry-panel");
                        if (mode == "pipe") {
                            Check(!Find(window, "RecoveryRetry").Enabled && Attempts(root) == 1,
                                "a granted helper keeps retry disabled until it drains");
                            Capture(window, Path.Combine(root, "waiting-for-helper.png"));
                        }
                        await run;
                        Check(Attempts(root) == (mode == "retry" ? 2 : 1) && Find(window, "RecoveryRetry").Enabled,
                            mode + " exposes retry only after the helper stopped");
                        Check(Find(window, "RecoveryInstruction").Text == "Setup paused. Try again, or review a help note with the team.", "plain recovery message");
                        Check(!Find(window, "RecoverySend").Visible, "contact fields are hidden until help is opened");
                        Capture(window, Path.Combine(root, "recovery.png"));
                        var link = (LinkLabel)Find(window, "RecoveryViewNote");
                        typeof(LinkLabel).GetMethod("OnLinkClicked", Private).Invoke(link,
                            new object[] { new LinkLabelLinkClickedEventArgs(link.Links[0]) });
                        string note = Find(window, "RecoveryNote").Text;
                        Check(note.Contains("Step launcher. Reason control-lost. Saved progress safe-continuation.") &&
                            note.Contains("Launcher and broker log") && note.Contains("EngineExited") &&
                            !note.Contains(root) && !note.Contains("unknown"), "read checkpoint and copy only fixed diagnostics");
                        if (mode == "pipe") {
                            Check(note.Contains("Engine exit code 35") &&
                                note.Contains("Engine error start.ps1:654 WINDOWS_REQUIRED") &&
                                note.Split(new[] { "[engine output redacted]" }, StringSplitOptions.None).Length == 20 &&
                                !note.Contains("T-UNSHAREABLE") && !note.Contains("DOWNLOAD_HASH"),
                                "help shows the final stderr line and 19 sanitized stdout lines after the process drains");
                            ((TextBox)Find(window, "RecoveryReplyAddress")).Text = "fixture@example.com";
                            ((Button)Find(window, "RecoverySend")).PerformClick();
                            await Wait(() => intake.EngineExit != null, "engine-note-sent-to-fixture");
                            Check(Convert.ToInt32(intake.EngineExit["code"]) == 35 &&
                                ((System.Collections.IList)intake.EngineExit["output"]).Count == 20 &&
                                !intake.Payload.Contains("T-UNSHAREABLE"), "local intake receives only sanitized engine output");
                        }
                        Capture(window, Path.Combine(root, "help-note.png"));
                        ((Button)Find(window, "RecoveryRetry")).PerformClick();
                        if (mode == "pipe") {
                            await Wait(() => Get<Control>(window, "startupPanel") == null &&
                                Get<SetupOnboarding>(window, "onboarding").CanPickFolder == false, "reopened fresh page");
                            await Approve(window);
                        }
                        await Wait(() => Get<int>(window, "fallbackExit") == 0, "retry-verified");
                        Check(File.Exists(Path.Combine(root, "resumed.txt")) && Attempts(root) == (mode == "retry" ? 3 : 2),
                            "Try again uses the saved run and starts a single helper");
                    }
#endif
                    exit = 0;
                } catch (Exception error) {
                    Console.WriteLine("FAIL " + error.GetBaseException().Message);
                } finally {
                    window.Close();
                }
            };
            Application.Run(window);
        }
#if !BASELINE
        }
#endif
        return exit;
    }

    private static Task Approve(VisualHost window)
    {
        var onboarding = Get<SetupOnboarding>(window, "onboarding");
        var pending = typeof(SetupOnboarding).GetField("pending", Private);
        onboarding.Submit(Reply((PromptRequest)pending.GetValue(onboarding)), _ => {});
        var choices = ControlJson.Obj("schema", 2, "revision", 1, "displayName", "Fixture owner",
            "slug", "fixture-short", "ocr", false, "answerModel", "built-in", "folderSelection", ControlJson.Obj("mode", "skip"));
        onboarding.Collect(choices, null, _ => {});
        if (!onboarding.Submit(Reply((PromptRequest)pending.GetValue(onboarding)), _ => {}))
            throw new InvalidOperationException("fixture-review");
        return (Task)Host.GetMethod("StartEngine", Private).Invoke(window, new object[] { null, null });
    }

    private static PromptReply Reply(PromptRequest request)
    {
        var reply = new Dictionary<string, object>(request.Frame);
        reply.Remove("context");
        reply["type"] = "reply";
        reply["action"] = "approve";
        reply["value"] = true;
        return new PromptReply(reply);
    }

    private static T Get<T>(VisualHost window, string name) { return (T)Host.GetField(name, Private).GetValue(window); }
    private static Control Find(Form window, string name) { return window.Controls.Find(name, true).SingleOrDefault(); }
    private static IEnumerable<Control> All(Control parent)
    {
        return parent.Controls.Cast<Control>().SelectMany(child => new[] { child }.Concat(All(child)));
    }
    private static int Attempts(string root) { return Int32.Parse(File.ReadAllText(Path.Combine(root, "attempts.txt"))); }

    private static async Task Wait(Func<bool> test, string name)
    {
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        while (!test()) {
            if (elapsed.ElapsedMilliseconds > 18000) throw new InvalidOperationException(name);
            await Task.Delay(30);
        }
    }

    private static void Check(bool value, string name)
    {
        if (!value) throw new InvalidOperationException(name);
        Console.WriteLine("PASS " + name);
    }

    private static void Capture(Form window, string path)
    {
        var panel = window.Controls.OfType<FlowLayoutPanel>().Single();
        using (var bitmap = new Bitmap(panel.Width, panel.Height)) {
            panel.DrawToBitmap(bitmap, new Rectangle(Point.Empty, panel.Size));
            bitmap.Save(path, ImageFormat.Png);
        }
    }

    private sealed class FixtureIntake : ISetupHelpTransport
    {
        internal HelpEnvelope Note;
        internal string Payload;
        internal Dictionary<string, object> EngineExit;
        public Task<byte[]> SendAsync(string request, byte[] payload, CancellationToken cancellation)
        {
            Payload = Encoding.UTF8.GetString(payload);
            var fields = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Payload);
            Note = new HelpEnvelope(request, (string)fields["replyTo"], (string)fields["build"], (string)fields["stage"],
                (string)fields["reasonCode"], (string)fields["checkpointClass"], (int)fields["noteVersion"]);
            object engineExit;
            if (fields.TryGetValue("engineExit", out engineExit)) EngineExit = (Dictionary<string, object>)engineExit;
            return Task.FromResult((byte[])null);
        }
        public Task<byte[]> LookupAsync(string request, CancellationToken cancellation)
        {
            return Task.FromResult((byte[])null);
        }
    }

#if !BASELINE
    private static async Task Diagnostics(string root)
    {
        string local = Path.Combine(root, "fixture-local");
        string run = Path.Combine(local, "FinancialBrainClient", "0436");
        Check(NativeSetupProgress.Read(local) == "fresh", "missing run is fresh");
        Directory.CreateDirectory(run);
        string ready = Path.Combine(run, "START-READY.txt");
        File.WriteAllText(ready, "wrong fixture marker");
        Check(NativeSetupProgress.Read(local) == "incompatible", "invalid progress remains unverified");
        File.WriteAllText(ready, "Preparation completed; this is not setup or release acceptance.");
        File.WriteAllText(Path.Combine(run, "CREATE-STARTED.json"), "synthetic private fixture");
        Check(NativeSetupProgress.Read(local) == "incomplete-remote-write", "interrupted creation remains gated by the kit");

        string common = Path.Combine(root, "fixture-common");
        string shared = Path.Combine(common, "FinancialBrain", "test-logs");
        var security = new DirectorySecurity();
        security.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)(A;;0x4;;;BU)(A;OICIIO;FA;;;CO)");
        Directory.CreateDirectory(shared, security);
        string user = Path.Combine(shared, Environment.UserName);
        using (var log = new SetupLaunchLog(false, common, local)) log.Add(SetupLaunchLog.Event.EngineStart);
        Check(!Directory.Exists(user) && !Directory.Exists(Path.Combine(local, "FinancialBrainSetup")),
            "release mode writes no diagnostic files");
        string[] tail;
        using (var log = new SetupLaunchLog(true, common, local)) {
            log.Add(SetupLaunchLog.Event.LauncherOpened);
            for (int index = 1; index < 31; index++) log.Add(SetupLaunchLog.Event.ControlLost);
            log.Add((SetupLaunchLog.Event)999);
            tail = log.Tail();
        }
        string file = Directory.GetFiles(user, "launcher-*.log").Single();
        var rules = File.GetAccessControl(file).GetAccessRules(true, true, typeof(SecurityIdentifier)).OfType<FileSystemAccessRule>();
        Check(File.ReadAllLines(file).Length == 31 && rules.Any(rule => rule.IdentityReference.Value == "S-1-5-32-545" &&
            rule.IsInherited && rule.AccessControlType == AccessControlType.Allow &&
            (rule.FileSystemRights & FileSystemRights.ReadData) != 0), "preview writes a log with inherited Users read access");
        Check(tail.Length == 30 && tail.All(line => line.EndsWith(" ControlLost") && SetupLaunchLog.Valid(line)),
            "note has exactly the last 30 allowlisted lines");

        string request = new string('a', 32);
        var envelope = new HelpEnvelope(request, "fixture@example.com", "0.4.36.2", "launcher", "control-lost",
            "incomplete-remote-write", 1, new[] { "synthetic private fixture" }.Concat(tail));
        var transport = new PinnedHelpTransport((uri, bytes, token) => {
            var json = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes));
            string note = (string)json["note"];
            Check(!note.Contains("synthetic private fixture") && tail.All(line => note.Contains(line)), "transport sends only the safe diagnostic tail");
            return Task.FromResult(Encoding.UTF8.GetBytes("{\"ok\":true,\"reference_id\":\"" + envelope.Reference + "\"}"));
        });
        Check((await new SetupHelp(transport).SendAsync(envelope, CancellationToken.None)).State == "delivered",
            "fixture intake accepts the original delivery contract with the extended note");

        string scope = "FinancialBrainSetup.Fixture." + Guid.NewGuid().ToString("N");
        using (var first = SetupLaunchLock.TryAcquire(scope)) {
            Check(first != null && Task.Run(() => SetupLaunchLock.TryAcquire(scope) == null).GetAwaiter().GetResult(),
                "a contender cannot acquire the current Windows instance lock");
        }
        using (var second = SetupLaunchLock.TryAcquire(scope))
            Check(second != null, "a relaunch can acquire the released Windows instance lock");
    }
#endif
}
