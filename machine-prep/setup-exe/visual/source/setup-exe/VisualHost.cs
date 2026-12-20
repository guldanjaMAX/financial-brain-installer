using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using LogEvent = SetupLaunchLog.Event;

public sealed class VisualHost : Form
{
    private const string Origin = "https://setup.invalid/";
    private readonly string root, renderOutput;
    private readonly string build = Assembly.GetEntryAssembly().GetName().Version.ToString();
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private HostOwnership ownership = new HostOwnership();
    private readonly SetupHelp help = SetupHelp.ForBuild();
    private readonly CancellationTokenSource closed = new CancellationTokenSource();
    private Dictionary<string, string[]> syncFolders;
    private readonly bool fixtureOnly;
    private readonly SetupLaunchLog launchLog;
    private readonly SetupStopJournal stopJournal;
    private WebView2 web;
    private Control startupPanel;
    private SetupBroker broker;
    private ProviderSurface providers;
    private EngineSession engine;
    private EngineOutputTail engineOutput;
    private Task engineCycle;
    private ClaudePreparation claudePreparation;
    private RuntimePreparation runtimePreparation;
    private bool runtimePreparationAttempted;
    private string claudePreparationState = "running";
    private bool claudePreparationViewReady;
    private bool engineStarting, retrying;
    private System.Windows.Forms.Timer recoveryRetry;
    private Stopwatch recoveryWait;
    private TaskCompletionSource<bool> recoveryReleased = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
    private System.Windows.Forms.Timer startup, poll;
    private Dictionary<string,object> flow, catalogue, contract, renderedStatus, renderedHeartbeat;
    private SetupOnboarding onboarding;
    private bool draftSourceWarning;
    private SetupPrework prework;
    private FolderSelection selected, dailyFolder;
    private bool finishSkippedFolder;
    private string dailyFolderOperation;
    private PromptRequest visiblePrompt;
    private readonly AnthropicClipboardKey anthropicClipboard = new AnthropicClipboardKey(
        () => Clipboard.ContainsText() ? Clipboard.GetText() : null, () => Clipboard.Clear());
    private ProviderOperation visibleOperation;
    private ProviderOperation diagnosticOperation;
    private ClaudeBrowserSignIn claudeSignIn;
    private string claudeOperation;
    private string passkeyApprovalBinding;
    private string finishOperation;
    private Uri finishAddress;
    private string bankScreenOperation;
    private bool bankSaving;
    private bool finishStatusReading;
    private bool finishClaudePending, finishGooglePending, reconnectOpening;
    private bool finishedClaudeActive, finishedClaudeRetry;
    private int finishedRetrySequence;
    private string catalogHash;
    private bool recovering, helpInProgress, claudeCheckFailed, claudeStatusFailed;
    private bool finishChecksActive, finishClosePending;
    private bool retryApproved;
    private Dictionary<string, object> retryDraft;
    private int fallbackExit = 1;
    private long offset;
    private readonly List<byte> buffered = new List<byte>();
    private int sequence, engineStartAttempts;
    private int openingGeneration, openingAttempts;
    private const int textFallbackAttempts = 0;
    private HashSet<string> completedSeen = new HashSet<string>(StringComparer.Ordinal);
    private TaskCompletionSource<string> rendered;
    private string renderId, renderStep;
    private int renderSequence;
    private static string RenderError;
#if SETUP_TEST
    private Dictionary<string, object> testAnswerPreview;
    private System.Windows.Forms.Timer testDeadline;
#endif
    private string specificStopReason, recoveryReason, helpReplyAddress;
    private SetupStop attemptStop, providerStop;
    private HelpEnvelope copyableHelp;

    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError=true)]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);

    private VisualHost(string root, string renderOutput = null, SetupLaunchLog launchLog = null)
    {
        this.root = root; this.renderOutput = renderOutput; fixtureOnly = renderOutput != null;
        this.launchLog = launchLog;
        if (!fixtureOnly)
            stopJournal = new SetupStopJournal(Environment.GetEnvironmentVariable("LOCALAPPDATA"), Assembly.GetEntryAssembly().ManifestModule.ModuleVersionId);
        Text = "Financial Brain Setup";
        try { Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        MaximumSize = new Size(4096, 4096);
        // Bounds are physical pixels in this DPI-aware process. Apply the display
        // scale explicitly once, after Windows has assigned the window its DPI.
        AutoScaleMode = AutoScaleMode.None;
        StartPosition = FormStartPosition.CenterScreen;
        if (fixtureOnly) { FormBorderStyle = FormBorderStyle.None; StartPosition = FormStartPosition.Manual; Location = Point.Empty; }
        Activated += delegate {
            if (fixtureOnly || recovering || WindowState == FormWindowState.Minimized) return;
            if (finishOperation != null) Send(new {type="finish-live-focus",operation=finishOperation});
            if (finishOperation != null) SendDesktopStatus();
            var found = anthropicClipboard.Focus();
            if (found.HasValue && visiblePrompt != null && visiblePrompt.Key == "model.choice")
                Send(new {type="anthropic-clipboard", request=visiblePrompt.Frame["request"], found=found.Value});
        };
        Deactivate += delegate { anthropicClipboard.Blur(); };
        FormClosed += delegate { anthropicClipboard.Dispose(); };
        FormClosing += async delegate(object sender, FormClosingEventArgs args) {
            if (finishClosePending) { args.Cancel = true; return; }
            if (CanClosePausedSetup()) return;
            if (finishOperation != null && visiblePrompt == null && visibleOperation == null &&
                (finishChecksActive || !finishedClaudeActive) && ownership.Active) {
                args.Cancel = true;
                RequestFinishCheckStop();
                finishClosePending = true;
                try { if (engineCycle != null) await engineCycle; }
                finally { finishClosePending = false; }
                if (!IsDisposed && !recovering && ownership.AllowClose()) Close();
                return;
            }
            if (!finishedClaudeActive && ownership.AllowClose()) return;
            args.Cancel = true;
            Recover("active-close");
        };
    }

    internal static int InitialExtent(int available, int preferred, int minimum, double scale)
    {
        int floor = Math.Min(available, (int)Math.Round(minimum * scale));
        return Math.Max(floor, Math.Min((int)Math.Floor(available * .9), (int)Math.Round(preferred * scale)));
    }

    protected override void OnLoad(EventArgs args)
    {
        base.OnLoad(args);
        // CaptureFixtures owns its exact CSS viewports, including 390px.
        if (fixtureOnly) return;
        var work = Screen.FromHandle(Handle).WorkingArea;
        double scale = GetDpiForWindow(Handle) / 96d;
        int width = InitialExtent(work.Width, 1120, 380, scale);
        int height = InitialExtent(work.Height, 800, 460, scale);
        MinimumSize = new Size(Math.Min(work.Width, (int)Math.Round(380 * scale)),
            Math.Min(work.Height, (int)Math.Round(460 * scale)));
        Bounds = new Rectangle(work.X + (work.Width - width) / 2,
            work.Y + (work.Height - height) / 2, width, height);
    }

    private bool CanClosePausedSetup()
    {
        return recovering && !finishedClaudeActive && RecoveryProcessesExited();
    }

    private Dictionary<string,string> ownerGrant;
    private readonly string pageAccount = Guid.NewGuid().ToString("N");

    public static int Run(string root, string powershell, Action claimWindow, bool preview,
        Dictionary<string,string> grant = null)
    {
        if (preview && grant != null) return 2;
        using (var log = new SetupLaunchLog(preview)) {
            log.Add(LogEvent.LauncherOpened);
            bool available;
            try { available = !String.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()); }
            catch (WebView2RuntimeNotFoundException) { available = false; }
            catch (Exception) {
                log.Add(LogEvent.SdkLoadFailed);
                return NativeRecovery.ShowInitial("sdk-load-failed", log.Tail());
            }
            if (!available) {
                log.Add(LogEvent.RuntimeMissing);
                return NativeRecovery.ShowInitial("runtime-missing", log.Tail());
            }
            using (var host = new VisualHost(root, launchLog: log)) {
                host.ownerGrant = grant;
                host.ShowOpening();
                claimWindow();
                host.Shown += async delegate {
                    host.BeginClaudePreparation();
                    var interrupted = host.stopJournal.Previous();
                    if (interrupted == null) await host.Open();
                    else {
                        host.attemptStop = interrupted;
                        host.Recover("setup-interrupted");
                    }
                };
                Application.Run(host);
                host.stopJournal.Clear();
                return host.fallbackExit;
            }
        }
    }

#if SETUP_TEST
    public static int RunTest(string root, string powershell, Action claimWindow, string once, string result)
    {
        TestSetup.JourneyFactory=(setup,output)=>new TestOwnerJourney(setup,output);
        try { TestSetup.Active = TestSetup.Load(once, result); }
        catch { TestSetup.FailLoad(result); return 2; }
        try {
            int status=Run(root, powershell, claimWindow, false);
            if (!TestSetup.Active.Completed) TestSetup.Active.Complete(false, "", "host-exited-before-card");
            return status;
        } catch { TestSetup.Active.Complete(false, "", "host-exception"); return 2; }
    }
#endif

    public static int Render(string root, string powershell, string output)
    {
        try {
            CoreWebView2Environment.GetAvailableBrowserVersionString();
            if (Directory.Exists(output) || File.Exists(output)) return 2;
            using (var host = new VisualHost(root, output)) {
                host.Shown += async delegate { await host.Open(); };
                Application.Run(host);
                if (host.fallbackExit != 0) Console.Error.WriteLine("RENDER_FAILED " + (RenderError ?? "unknown"));
                return host.fallbackExit;
            }
        } catch { return 2; }
    }

    private void BeginClaudePreparation()
    {
        if (fixtureOnly || claudePreparation != null) return;
        claudePreparation = ClaudePreparation.Start(root, closed.Token, state => Dispatch(() => {
            claudePreparationState = state;
            SendClaudePreparation();
        }));
    }

    private void SendClaudePreparation()
    {
        if (claudePreparationViewReady && claudePreparation != null && onboarding != null)
            Send(new { type = "claude-preparation", run = onboarding.Run, state = claudePreparationState });
    }

    private async Task Open()
    {
        claudePreparationViewReady = false;
        int generation = ++openingGeneration;
        openingAttempts++;
        Log(LogEvent.WindowOpened);
        if (startup != null) startup.Dispose();
        startup = new System.Windows.Forms.Timer { Interval = 120000 }; // cold first launch (Defender scan + first WebView2 profile) can exceed 15 s
        startup.Tick += async delegate { await WindowLost(generation, LogEvent.StartupTimeout); };
        startup.Start();
        try {
            flow = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(root, "ui", "flow.json")));
            if (!fixtureOnly) {
                string path = Path.Combine(root, "contracts", "setup-catalog-v2.json");
                byte[] bytes = File.ReadAllBytes(path);
                using (var sha = SHA256.Create()) catalogHash = ControlJson.Hex(sha.ComputeHash(bytes));
                catalogue = ControlJson.Parse(ControlJson.Utf8.GetString(bytes));
                contract = ControlJson.Parse(File.ReadAllText(Path.Combine(root, "contracts", "setup-control-v2.json"), ControlJson.Utf8));
                var previousOnboarding = onboarding;
                onboarding = new SetupOnboarding(build, catalogHash);
                // Both probes run off the UI thread, concurrently with WebView startup.
                trustFetch = Task.Run(() => SetupEvidence.Fetch());
                publisherCheck = Task.Run(() => SetupEvidence.Publisher(Application.ExecutablePath));
                var draftSource = previousOnboarding ?? onboarding;
                retryDraft = draftSource.RetryDraft();
                draftSourceWarning = draftSource.RetryWarning;
                selected = draftSource.RetryFolder;
                prework = new SetupPrework(onboarding.Run, SetupPrework.CheckHelloAsync, SetupPrework.OpenOfficialPage);
                ControlJson.Require(ControlJson.Enum(catalogue["protocol"], "setup-control/2") && ControlJson.Integer(catalogue["schema"], 2, 2), "CONTROL_CATALOGUE");
                syncFolders = await Task.Run(() => SyncFolders.Find());
                if (!CurrentView(generation)) return;
            }
            web = new WebView2 { Dock = DockStyle.Fill };
            Controls.Add(web);
            if (startupPanel != null) startupPanel.BringToFront();
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "webview-profile-" + generation));
            if (!CurrentView(generation)) return;
            await web.EnsureCoreWebView2Async(environment);
            if (!CurrentView(generation)) return;
            // Production uses normal CSS pixels. Frameless render fixtures name
            // physical dimensions and must expose those exact CSS viewports at any DPI.
            web.ZoomFactor = fixtureOnly ? 96d / GetDpiForWindow(Handle) : 1d;
            CoreWebView2 core = web.CoreWebView2;
            LockDown(core, true);
            core.NewWindowRequested += async delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) {
                e.Handled = true;
                if (!fixtureOnly && e.IsUserInitiated && core.Source == Origin + "index.html" && IsAnswerHelpLink(e.Uri))
                    await OpenHelpBrowser(e.Uri);
            };
            core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) { if (e.Uri != Origin + "index.html") e.Cancel = true; };
            core.FrameNavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) { e.Cancel = true; };
#if SETUP_TEST
            core.ProcessFailed += delegate { if (CurrentView(generation) && TestSetup.Active != null) TestSetup.Active.EngineDiagnostics.NoteProcessFailed(); };
#endif
            core.ProcessFailed += async delegate { await WindowLost(generation, LogEvent.WindowLost); };
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += delegate(object s, CoreWebView2WebResourceRequestedEventArgs e) {
                Uri uri;
                if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out uri) || uri.GetLeftPart(UriPartial.Authority) != Origin.TrimEnd('/'))
                    e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "");
            };
            core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs args) {
                if (CurrentView(generation)) Message(sender, args);
            };
            core.NavigationCompleted += async delegate(object sender, CoreWebView2NavigationCompletedEventArgs args) {
                if (!CurrentView(generation)) return;
                try {
                    if (args.IsSuccess && core.Source == Origin + "index.html") {
#if SETUP_TEST
                        // Robot channel: before the boot frame, so the first paint already reports its screen id.
                        // A channel failure never stops Setup; the robot then uses its text fallback.
                        if (!fixtureOnly) {
                            try {
                                if (TestChannel.Active == null) TestChannel.Active = TestChannel.Open();
                                if (TestChannel.Active != null) {
                                    await core.ExecuteScriptAsync(File.ReadAllText(Path.Combine(root, "setup-test-channel.js")));
                                    TestChannel.Active.Attach(script => core.ExecuteScriptAsync(script));
                                }
                            } catch { }
                            if (!CurrentView(generation)) return;
                        }
#endif
#if SETUP_TEST
                        if (TestSetup.Active != null) {
                            if(TestSetup.Active.Continuation)
                                await core.ExecuteScriptAsync(File.ReadAllText(Path.Combine(root,"setup-test-journey.js")));
                            await core.ExecuteScriptAsync(File.ReadAllText(Path.Combine(root, "setup-test-driver.js")));
                            await core.ExecuteScriptAsync("SetupTestDriver.start(" + json.Serialize(new {
                                accountId=TestSetup.Active.AccountId, slug=TestSetup.Active.Slug, continuation=TestSetup.Active.Continuation, keepGoing=TestSetup.Active.KeepGoing }) + ");");
                            // Measured fleet preparation alone is 33-43 min to the Cloudflare step (results.tsv,
                            // onewin18e-18o); creation, first files (up to 15 min), connection and the card follow.
                            testDeadline = new System.Windows.Forms.Timer { Interval = 100 * 60 * 1000 };
                            if(TestSetup.Active.Continuation)testDeadline.Interval=200*60*1000;
                            testDeadline.Tick += delegate { TestSetup.Active.Complete(false, "", TestSetup.Active.Continuation ? "deadline-200-minutes" : "deadline-100-minutes"); testDeadline.Stop(); };
                            testDeadline.Start();
                        }
#endif
                        Send(fixtureOnly ? (object)new { type = "boot", flow = flow, preview = true } :
                            onboarding.Boot(flow, catalogue, contract));
                        if (!fixtureOnly) Send(new {type="local-clients", run=onboarding.Run, codexInstalled=CodexInstalled()});
                        if (!fixtureOnly) SendSavedProgress();
                        if (!fixtureOnly) SendTrust(generation);
                        if (!fixtureOnly && retryDraft != null) {
                            Send(new { type = "retry-draft", run = onboarding.Run, choices = retryDraft,
                                selectedFolder = selected == null ? null : ControlJson.Obj("selectionId", selected.Id, "label", selected.Label) });
                            retryDraft = null;
                        }
                        if (!fixtureOnly && draftSourceWarning)
                            Send(new { type = "saved-choices-warning", run = onboarding.Run });
                        if (!fixtureOnly && syncFolders.Count != 0)
                            Send(new { type = "folder-services", run = onboarding.Run, services = new List<string>(syncFolders.Keys).ToArray() });
                        return;
                    }
                } catch { }
                await WindowLost(generation, LogEvent.SdkLoadFailed);
            };
            core.SetVirtualHostNameToFolderMapping("setup.invalid", Path.Combine(root, "ui"), CoreWebView2HostResourceAccessKind.DenyCors);
            core.Navigate(Origin + "index.html");
            return;
        } catch { }
        await WindowLost(generation, LogEvent.SdkLoadFailed);
    }

    private bool CurrentView(int generation)
    {
        return generation == openingGeneration && !recovering && !IsDisposed;
    }

    private async Task WindowLost(int generation, LogEvent reason)
    {
        if (generation == openingGeneration && recovering && retryApproved) {
            retryApproved = false;
            if (web != null) { web.Dispose(); web = null; }
        }
        if (!CurrentView(generation)) return;
#if SETUP_TEST
        if (TestSetup.Active != null) TestSetup.Active.EngineDiagnostics.NoteWindowLost();
#endif
        Log(reason);
        if (!fixtureOnly && startup.Enabled && openingAttempts == 1) {
            Log(LogEvent.WindowRetry);
            ++openingGeneration;
            if (web != null) { web.Dispose(); web = null; }
            await Open();
            return;
        }
        if (!fixtureOnly) {
            string check = reason == LogEvent.StartupTimeout ? "startup-timeout" :
                reason == LogEvent.SdkLoadFailed ? "sdk-load-failed" : "webview-process";
            attemptStop = SetupStop.ForRecovery(check, engineOutput == null ? null : engineOutput.Stage);
        }
        Recover("control-lost");
    }

    private void ShowOpening()
    {
        startupPanel = NativeRecovery.AttachPanel(this, "help-requested", help, build, false, true,
            checkpoint: NativeSetupProgress.Read(Environment.GetEnvironmentVariable("LOCALAPPDATA")),
            launcherLog: launchLog == null ? null : launchLog.Tail());
    }

    private void Log(LogEvent code)
    {
        if (launchLog != null) launchLog.Add(code);
    }

    private string helpBrowserLink;
    private Uri helpBrowserUri;
    private async Task OpenHelpBrowser(string address)
    {
        if (!IsAnswerHelpLink(address)) return;
        string kind=address == "https://www.anthropic.com/pricing" ? "pricing" :
            address.EndsWith("/billing",StringComparison.Ordinal) ? "billing" :
            address.EndsWith("/spend-limits",StringComparison.Ordinal) ? "spend" :
            address == "https://dash.cloudflare.com/" ? "dashboard" : "model";
        string link=Guid.NewGuid().ToString("N");
        Uri target=new Uri(address);
        helpBrowserLink=link; helpBrowserUri=target;
        Send(new {type="help-browser",run=onboarding.Run,linkId=link,kind,status="opening"});
        bool opened=await OpenDirectBrowser("help:"+address,target);
        if (!IsDisposed && !recovering && helpBrowserLink == link)
            Send(new {type="help-browser",run=onboarding.Run,linkId=link,kind,status=opened ? "dispatched" : "failed"});
    }
    private void CopyHelpBrowserLink(Dictionary<string,object> message)
    {
        ControlJson.Fields(message,"type","linkId");
        ControlJson.Require(ControlJson.Id(message["linkId"]),"CONTROL_PROVIDER");
        bool copied=false;
        if (Object.Equals(message["linkId"],helpBrowserLink) && helpBrowserUri != null && IsAnswerHelpLink(helpBrowserUri.AbsoluteUri))
            try { Clipboard.SetText(helpBrowserUri.AbsoluteUri); copied=true; }
            catch (System.Runtime.InteropServices.ExternalException) { }
        Send(new {type="help-browser-copy-result",linkId=message["linkId"],outcome=copied ? "done" : "failed"});
    }

    // Presentation-only local capability check: inspect executable locations, never
    // run a client or enter a credential helper.
    private Task<string> trustFetch, publisherCheck;

    private async void SendTrust(int generation)
    {
        try {
            string run = onboarding.Run;
            var fetch = trustFetch;
            var check = publisherCheck;
            Send(new { type = "trust-status", run, document = File.ReadAllText(Path.Combine(root, "ui", "trust-status.json")) });
            var first = await Task.WhenAny(fetch, check);
            foreach (var task in new[] { first, first == check ? fetch : check }) {
                string result = await task;
                if (!CurrentView(generation)) return;
                if (task == check) Send(new { type = "setup-signature", run, status = result });
                else if (result != null) Send(new { type = "trust-status", run, document = result });
            }
        } catch (Exception) {
            // Optional evidence cannot block Setup or confer a successful signature check.
        }
    }

    private void SendDesktopStatus()
    {
        Send(new { type = "claude-desktop", run = onboarding.Run, installed = SetupEvidence.DesktopInstalled() });
    }

    private static bool CodexInstalled()
    {
        try {
            foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)) {
                string folder=directory.Trim().Trim('"');
                if (folder.Length != 0 && (File.Exists(Path.Combine(folder,"codex.exe")) || File.Exists(Path.Combine(folder,"codex.cmd")))) return true;
            }
            string local=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return File.Exists(Path.Combine(local, "Programs", "Codex", "Codex.exe")) ||
                File.Exists(Path.Combine(local, "Microsoft", "WindowsApps", "codex.exe")) ||
                File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm", "codex.cmd"));
        } catch { return false; }
    }
    private readonly Dictionary<string, BrowserDispatch> directBrowsers = new Dictionary<string, BrowserDispatch>();
    private Task<bool> OpenDirectBrowser(string kind, Uri target)
    {
        BrowserDispatch launcher;
        if (!directBrowsers.TryGetValue(kind, out launcher)) {
            launcher = new BrowserDispatch(uri => {
                using (var browser=Process.Start(new ProcessStartInfo(uri.AbsoluteUri) {UseShellExecute=true})) { }
                return true;
            });
            directBrowsers.Add(kind,launcher);
        }
        return launcher.OpenAsync(target);
    }
    private async void QueueFinishedBrowser(string kind, string operation, Uri target, string resultType)
    {
#if SETUP_TEST
        if(TestSetup.Active!=null&&TestSetup.Active.Continuation&&kind=="bank"&&TestSetup.Active.Journey.Owns(target)) {
            Send(new {type=resultType,operation,outcome="done"});return;
        }
#endif
        bool opened=await OpenDirectBrowser(kind,target);
        if (!IsDisposed && !recovering && operation == finishOperation)
            Send(new {type=resultType,operation,outcome=opened ? "done" : "failed"});
    }
    private void CopyBrowserLink(Dictionary<string, object> message)
    {
        ControlJson.Fields(message,"type","kind","request","operation");
        string kind=message["kind"] as string;
        Uri target=null;
        if (kind == "model" && visiblePrompt != null && visiblePrompt.Key == "model.choice" &&
            Object.Equals(message["request"],visiblePrompt.Frame["request"]) && message["operation"] == null)
            target=new Uri("https://platform.claude.com/settings/keys");
        else if (kind == "plan" && visiblePrompt != null && visiblePrompt.Key == "cloudflare.paid" &&
            Object.Equals(message["request"],visiblePrompt.Frame["request"]) && message["operation"] == null)
            target=broker == null ? null : broker.CloudflareUpgrade((string)message["request"]);
        else if (message["request"] == null && ControlJson.Id(message["operation"]) && CanUseFinishedAddress((string)message["operation"])) {
            if (kind == "brain") target=finishAddress;
            if (kind == "bank") target=new Uri(finishAddress,"/app/connect/bank");
            if (kind == "remote") target=new Uri(ClaudeConnectorsPage);
        }
        bool copied=false;
        if (target != null) try { Clipboard.SetText(target.AbsoluteUri); copied=true; }
        catch (System.Runtime.InteropServices.ExternalException) { }
        Send(new {type="setup-browser-copy-result",kind,request=message["request"],operation=message["operation"],outcome=copied ? "done" : "failed"});
    }

    private static bool IsAnswerHelpLink(string address)
    {
        switch (address) {
            case "https://www.anthropic.com/pricing":
            case "https://platform.claude.com/settings/billing":
            case "https://platform.claude.com/settings/keys":
            case "https://platform.claude.com/settings/spend-limits":
            case "https://dash.cloudflare.com/":
            case "https://dashboard.plaid.com/developers/keys":
            case "https://dashboard.plaid.com/developers/api":
                return true;
            default:
                return false;
        }
    }

    internal static void LockDown(CoreWebView2 core, bool messages)
    {
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsWebMessageEnabled = messages;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; };
        core.PermissionRequested += delegate(object s, CoreWebView2PermissionRequestedEventArgs e) { e.State = CoreWebView2PermissionState.Deny; };
        core.DownloadStarting += delegate(object s, CoreWebView2DownloadStartingEventArgs e) { e.Cancel = true; };
    }

    private async void Message(object sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (recovering || args.Source != Origin + "index.html") return;
        try {
            var message = ControlJson.Parse(args.WebMessageAsJson);
            string type = message["type"] as string;
#if SETUP_TEST
            if (TestSetup.Active != null && TestSetup.Active.Completed) return;
            if(TestSetup.Active!=null&&TestSetup.Active.Continuation) {
                if(type=="setup-test-bank-values") {
                    ControlJson.Fields(message,"type","operation");
                    if(Object.Equals(message["operation"],bankScreenOperation)&&!bankSaving&&
                        CanUseFinishedAddress((string)message["operation"]))
                        web.CoreWebView2.PostWebMessageAsJson(json.Serialize(TestSetup.Active.Journey.BankValues((string)message["operation"])));
                    return;
                }
                if(type=="setup-test-journey-stop") {
                    ControlJson.Fields(message,"type","reason");
                    string reason=message["reason"] as string;
                    if(!ControlJson.Enum(reason,"bank-environment-locked","bank-inputs-missing",
                        "bank-result:invalid","bank-result:invalid-keys","bank-result:unavailable",
                        "bank-result:provider-conflict","bank-result:environment-conflict",
                        "bank-result:deploy-failed","bank-result:deploy-uncertain","bank-result:save-failed",
                        "bank-result:interrupted","bank-result:unlisted"))reason="journey-ui-failed";
                    TestSetup.Active.Complete(false,"",reason);return;
                }
                if(type=="setup-test-journey-probe") {
                    if(TestSetup.Active.KeepGoing) {
                        ControlJson.Fields(message,"type","operation","firstFailure");
                        object failure=message["firstFailure"];
                        if(failure!=null&&!ControlJson.Enum(failure,"finish-checks-timeout","finish-without-answer","finish-checks-overdue"))
                            throw new InvalidDataException("TEST_FIRST_ANSWER_REASON");
                    } else ControlJson.Fields(message,"type","operation");
                    if(!Object.Equals(message["operation"],finishOperation)||!CanUseFinishedAddress(finishOperation))return;
                    if(TestSetup.Active.KeepGoing&&message["firstFailure"]!=null)
                        TestSetup.Active.FirstAnswerFailure=(string)message["firstFailure"];
                    try {
                        var receipt=await TestSetup.Active.Journey.Probe(finishAddress);receipt["finishReached"]=true;
                        TestSetup.Active.CompleteJourney(receipt);
                    }
                    catch {TestSetup.Active.Complete(false,"","journey-probe-failed");}
                    if(testDeadline!=null)testDeadline.Stop();return;
                }
            }
            if (type == "setup-test-result" && TestSetup.Active != null) {
                ControlJson.Fields(message, "type", "pass", "cardText", "reason");
                bool pass=Object.Equals(message["pass"], true);
                string card=message["cardText"] as string;
                string reason=message["reason"] as string;
                pass=pass && card!=null && card.Length<=32768 && visiblePrompt!=null && visiblePrompt.Key=="answer.check" &&
                    testAnswerPreview!=null && Object.Equals(testAnswerPreview["binding"], visiblePrompt.Frame["binding"]) &&
                    Object.Equals(testAnswerPreview["answerReceipt"], visiblePrompt.Context["answerReceipt"]) &&
                    Object.Equals(testAnswerPreview["sourceReceipt"], visiblePrompt.Context["sourceReceipt"]);
                if (pass) foreach (string field in new[] {"figurePeriod","coverage","gaps","estimates","sourceCheck"})
                    pass=pass && card.Contains((string)testAnswerPreview[field]);
                TestSetup.Active.Complete(pass, card, pass ? null : reason ?? "host-card-mismatch");
                if (testDeadline!=null) testDeadline.Stop();
                return;
            }
#endif
            if (fixtureOnly) {
                await RenderMessage(type, message);
                return;
            }
            if (type == "ui-ready") {
                ControlJson.Fields(message, "type", "uiVersion", "catalog");
                ControlJson.Require(Object.Equals(message["uiVersion"], "2") && Object.Equals(message["catalog"], catalogHash), "CONTROL_UI_PIN");
                if (!ownership.Ready()) return;
                Log(LogEvent.WindowReady);
                startup.Stop();
                if (startupPanel != null) { startupPanel.Dispose(); startupPanel = null; }
                onboarding.Open(Send);
                claudePreparationViewReady = true;
                SendClaudePreparation();
                return;
            }
            switch (type) {
                case "prework-action":
                    var preworkResult = await prework.ActAsync(message);
                    if (preworkResult != null) Send(preworkResult);
                    break;
                case "finish-open-local-claude":
                    ControlJson.Fields(message, "type", "operation");
                    string localOperation = message["operation"] as string;
                    if (!CanUseFinishedAddress(localOperation)) return;
#if SETUP_TEST
                    if (TestSetup.Active != null) return;
#endif
                    // The kit creates this current-user Start menu shortcut with its own working directory.
                    string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    if (String.IsNullOrEmpty(programs)) return;
                    string shortcut = Path.Combine(programs, "Financial Brain", "Financial Brain - open in Claude.lnk");
                    if (!File.Exists(shortcut)) return;
                    try {
                        using (Process.Start(new ProcessStartInfo(shortcut) { UseShellExecute = true })) { }
                    } catch (System.ComponentModel.Win32Exception) { return; }
                    catch (InvalidOperationException) { return; }
                    Send(new { type = "finish-local-claude-opened", operation = localOperation });
                    break;
                case "setup-open-folder":
                    ControlJson.Fields(message, "type");
                    string ownerFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "Financial Brain");
                    Directory.CreateDirectory(ownerFolder);
                    using (var folder = Process.Start(new ProcessStartInfo(ownerFolder) { UseShellExecute = true })) { }
                    break;
                case "question-unverified":
                    ControlJson.Fields(message, "type", "run");
                    ControlJson.Require(Object.Equals(message["run"], onboarding.Run), "CONTROL_RUN");
                    Recover("control-lost");
                    break;
                case "collect":
                    ControlJson.Fields(message, "type", "revision", "choices");
                    var choices = ControlJson.Object(message["choices"]);
                    SetupCatalogue.Choices(choices);
                    ControlJson.Require(ControlJson.Same(message["revision"], choices["revision"]), "CONTROL_CHOICES_REVISION");
                    onboarding.Collect(choices, selected, Send);
                    break;
                case "help-browser-copy":
                    CopyHelpBrowserLink(message);
                    break;
                case "setup-browser-open":
                    ControlJson.Fields(message,"type","kind","request");
                    if (Object.Equals(message["kind"],"model") && visiblePrompt != null && visiblePrompt.Key == "model.choice" &&
                        Object.Equals(message["request"],visiblePrompt.Frame["request"]))
                    {
                        bool keyPageOpened=await OpenDirectBrowser("model",new Uri("https://platform.claude.com/settings/keys"));
                        Send(new {type="setup-browser-result",kind="model",request=message["request"],operation=(string)null,outcome=keyPageOpened ? "done" : "failed"});
                    }
                    break;
                case "setup-browser-copy":
                    CopyBrowserLink(message);
                    break;
                case "anthropic-screen":
                    ControlJson.Fields(message, "type", "request", "shown");
                    ControlJson.Require(message["shown"] is bool, "CONTROL_KEY_SCOPE");
                    bool shown = Object.Equals(message["shown"], true);
                    bool matchesKeyScreen = visiblePrompt != null && visiblePrompt.Key == "model.choice" &&
                        Object.Equals(message["request"], visiblePrompt.Frame["request"]);
                    anthropicClipboard.Scope(shown && matchesKeyScreen ? (string)message["request"] : null);
                    break;
                case "anthropic-copy":
                    // Match the entire leased prompt before touching the clipboard.
                    message["type"] = "reply";
                    string source = message["value"] as string;
                    message["value"] = null;
                    var copiedReply = new PromptReply(message);
                    if (visiblePrompt == null || visiblePrompt.Key != "model.choice" ||
                        !MatchesPrompt(visiblePrompt, copiedReply) || !ControlJson.Enum(source, "copied", "detected") ||
                        copiedReply.Action != "submit") return;
                    message["value"] = anthropicClipboard.Take((string)message["request"], source == "detected");
                    if (message["value"] == null) {
                        Send(new {type="anthropic-key-missing", request=message["request"]});
                        return;
                    }
                    goto case "reply";
                case "reply":
                    var reply = new PromptReply(message);
                    if (reply.Action == "select" && visiblePrompt != null && visiblePrompt.Key == "folder.select" &&
                        MatchesPrompt(visiblePrompt, reply)) {
                        PickFolder((string)message["request"], Convert.ToInt64(message["revision"], CultureInfo.InvariantCulture));
                        break;
                    }
                    if (broker != null) {
                        string enteredKey = message["value"] as string;
                        bool accepted = broker.Submit(reply);
#if SETUP_TEST
                        if(accepted&&TestSetup.Active!=null&&TestSetup.Active.Continuation&&
                            Object.Equals(reply.Frame["key"],"answer.check")&&reply.Action=="matched")TestSetup.Active.FirstAnswerMatched=true;
#endif
                        if (accepted && visiblePrompt != null && visiblePrompt.Key == "model.choice") {
                            if (AnthropicClipboardKey.Valid(enteredKey)) anthropicClipboard.Remember(enteredKey);
                            anthropicClipboard.Scope(null);
                        }
                        enteredKey = null;
                        if (accepted && reply.Action == "open" && visiblePrompt != null && visiblePrompt.Key == "passkey.start")
                            passkeyApprovalBinding = (string)reply.Frame["binding"];
                    }
                    else {
                        bool approved = onboarding.Submit(reply, Send);
                        if (onboarding.Welcomed) BeginRuntimePreparation();
                        if (approved) {
                            engineCycle = StartEngine();
                            await engineCycle;
                        } else if (onboarding.Stopped) {
                            attemptStop = SetupStop.Create(reply.Frame["key"].Equals("setup.welcome") ? "welcome" : "choices", "owner-approval");
                            Recover("owner-paused");
                        }
                    }
                    break;
                case "folder-browse":
                case "folder-select":
                    string service = null;
                    string folderShortcut = null;
                    if (type == "folder-browse") {
                        // A starting node in the existing local picker, never a path or selection.
                        ControlJson.Fields(message, "type", "request", "revision", "shortcut");
                        folderShortcut = message["shortcut"] as string;
                        ControlJson.Require(folderShortcut == "Documents" || folderShortcut == "Desktop" || folderShortcut == "Downloads", "CONTROL_FOLDER");
                        if (ownership.Active) return;
                    } else if (message.ContainsKey("service")) {
                        ControlJson.Fields(message, "type", "request", "revision", "service");
                        service = message["service"] as string;
                        ControlJson.Require(service != null && syncFolders.ContainsKey(service), "CONTROL_FOLDER");
                    } else ControlJson.Fields(message, "type", "request", "revision");
                    ControlJson.Require(ControlJson.Id(message["request"]) && SetupCatalogue.Revision(message["revision"]), "CONTROL_FOLDER");
                    if (ownership.Active && (visiblePrompt == null || visiblePrompt.Key != "folder.select" ||
                        !Object.Equals(visiblePrompt.Frame["request"], message["request"]) ||
                        !ControlJson.Same(visiblePrompt.Frame["revision"], message["revision"]))) return;
                    if (!ownership.Active && (!onboarding.CanPickFolder ||
                        !ControlJson.Integer(message["revision"], onboarding.Revision, onboarding.Revision))) return;
                    PickFolder((string)message["request"], Convert.ToInt64(message["revision"], CultureInfo.InvariantCulture), service, folderShortcut);
                    break;
                case "provider-control":
                    ControlJson.Fields(message, "type", "operation", "request", "binding", "action");
                    ControlJson.Require(ControlJson.Id(message["operation"]) && ControlJson.Id(message["request"]) &&
                        ControlJson.Digest(message["binding"]) && ControlJson.Enum(message["action"], "copy-link", "reopen", "cancel"), "CONTROL_PROVIDER");
                    bool handled = providers != null && providers.Control((string)message["operation"], (string)message["request"],
                        (string)message["binding"], (string)message["action"]);
                    Send(new { type = "provider-feedback", run = onboarding.Run, operation = message["operation"],
                        request = message["request"], binding = message["binding"], action = message["action"], outcome = handled ? "done" : "failed" });
                    break;
                case "provider-open":
                    ControlJson.Fields(message, "type", "operation");
                    ControlJson.Require(ControlJson.Id(message["operation"]), "CONTROL_PROVIDER");
                    if (visibleOperation != null && Object.Equals(visibleOperation.Operation, message["operation"]))
                        OpenVisibleOperation();
                    else if (finishAddress != null && Object.Equals(finishOperation, message["operation"])) {
                        OpenFinishedBrain((string)message["operation"]);
                    }
                    break;
                case "finish-live-check":
                    ControlJson.Fields(message,"type","operation","request");
                    ControlJson.Require(ControlJson.Id(message["operation"]) && ControlJson.Id(message["request"]),"CONTROL_PROVIDER");
                    await CheckFinishStatus((string)message["operation"],(string)message["request"]);
                    break;
                case "connect-microsoft":
                    ControlJson.Fields(message, "type", "operation", "request", "clientId");
                    Guid application;
                    string mailOperation = message["operation"] as string;
                    ControlJson.Require(ControlJson.Id(mailOperation) && ControlJson.Id(message["request"]) &&
                        Guid.TryParseExact(message["clientId"] as string, "D", out application), "CONTROL_PROVIDER");
                    await ConnectMicrosoft(mailOperation, (string)message["clientId"], (string)message["request"]);
                    break;
                case "finish-open-bank":
                    ControlJson.Fields(message, "type", "operation");
                    ControlJson.Require(ControlJson.Id(message["operation"]), "CONTROL_PROVIDER");
                    ShowBankKeys((string)message["operation"]);
                    break;
                case "bank-keys-later":
                    ControlJson.Fields(message, "type", "operation");
                    if (!bankSaving && Object.Equals(bankScreenOperation, message["operation"])) EndBankEntry();
                    break;
                case "bank-keys-save":
                    await SaveBankKeys(message);
                    break;
                case "finish-copy-connector":
                    ControlJson.Fields(message, "type", "operation");
                    ControlJson.Require(ControlJson.Id(message["operation"]), "CONTROL_PROVIDER");
                    CopyFinishedConnector((string)message["operation"]);
                    break;
                case "finish-open-claude-connectors":
                    ControlJson.Fields(message, "type", "operation");
                    ControlJson.Require(ControlJson.Id(message["operation"]), "CONTROL_PROVIDER");
                    OpenClaudeConnectors((string)message["operation"]);
                    break;
                case "daily-pick":
                    ControlJson.Fields(message, "type", "operation", "request");
                    ControlJson.Require(ControlJson.Id(message["operation"]) && ControlJson.Id(message["request"]), "CONTROL_FOLDER");
                    PickDailyFolder((string)message["operation"], (string)message["request"]);
                    break;
                case "finish-open-download":
                    ControlJson.Fields(message, "type", "operation", "request");
                    ControlJson.Require(ControlJson.Id(message["operation"]) && ControlJson.Id(message["request"]), "CONTROL_PROVIDER");
                    await OpenDesktopDownload((string)message["operation"], (string)message["request"]);
                    break;
                case "finish-reconnect":
                    FolderSelection approvedFolder = null;
                    if (message.ContainsKey("selectionId")) {
                        ControlJson.Fields(message, "type", "operation", "provider", "selectionId");
                        if (!Object.Equals(message["provider"], "daily") || !CanPickDaily(message["operation"] as string) ||
                            dailyFolder == null || dailyFolderOperation != finishOperation || !Object.Equals(message["selectionId"], dailyFolder.Id)) return;
                        approvedFolder = dailyFolder;
                        dailyFolder = null;
                    } else ControlJson.Fields(message, "type", "operation", "provider");
                    ControlJson.Require(ControlJson.Id(message["operation"]) &&
                        ControlJson.Enum(message["provider"], "claude", "google", "daily"), "CONTROL_PROVIDER");
                    await ReopenConnection((string)message["operation"], (string)message["provider"], approvedFolder);
                    break;
                case "cloudflare-upgrade":
                    ControlJson.Fields(message, "type", "request");
                    ControlJson.Require(ControlJson.Id(message["request"]), "CONTROL_PROVIDER");
                    var upgrade = broker == null ? null : broker.CloudflareUpgrade((string)message["request"]);
                    if (upgrade != null) {
                        if (!await OpenDirectBrowser("plan", upgrade)) {
                            Send(new { type = "cloudflare-upgrade-unavailable", request = message["request"] });
                        }
                    }
                    break;
                case "claude-action":
                    ControlJson.Fields(message, "type", "operation", "actionId", "action");
                    ControlJson.Require(ControlJson.Id(message["operation"]) && ControlJson.Id(message["actionId"]) &&
                        ControlJson.Enum(message["action"], "closed", "retry"), "CONTROL_PROVIDER");
                    if (claudeSignIn != null && Object.Equals(claudeOperation, message["operation"]))
                        claudeSignIn.Act((string)message["actionId"], (string)message["action"]);
                    break;
                case "help-send":
                    ControlJson.Fields(message, "type", "requestId", "replyTo", "noteVersion");
                    ControlJson.Require(ControlJson.Id(message["requestId"]) && message["replyTo"] is string &&
                        ControlJson.Integer(message["noteVersion"], 1, 1), "CONTROL_HELP");
                    if (helpInProgress) return;
                    helpInProgress = true;
                    try {
                        string helpStage = claudeCheckFailed ? "doctor" : claudeStatusFailed ? "claude" :
                            ownership.Active ? "prepare" : "welcome";
                        string helpReason = claudeCheckFailed ? "claude-checkup-failed" : claudeStatusFailed ?
                            "claude-sign-in-failed" : "help-requested";
                        bool drained = engine != null && engine.HasDrained;
                        var note = new HelpEnvelope((string)message["requestId"], (string)message["replyTo"], build,
                            helpStage, helpReason, NativeSetupProgress.Read(Environment.GetEnvironmentVariable("LOCALAPPDATA")),
                            1, launchLog == null ? null : launchLog.Tail(),
                            drained ? (int?)engine.ExitCode : null, drained ? engineOutput.Tail() : null,
                            (engineOutput == null ? null : engineOutput.Stop ?? engineOutput.Pending) ?? providerStop ??
                                SetupStop.ForRecovery(helpReason),
                            stopJournal.Failed);
                        if (HelpEnvelope.ValidReply(note.ReplyTo)) helpReplyAddress = note.ReplyTo;
                        var receipt = await NativeHelpAction.SendAsync(help, note, closed.Token);
                        bool copyable = receipt.State != "delivered" && HelpEnvelope.ValidReply(note.ReplyTo);
                        copyableHelp = copyable ? note : null;
                        Send(new { type = "help-result", requestId = receipt.RequestId,
                            state = receipt.State == "not-sent" || receipt.State == "cancelled" ? "failed" : receipt.State,
                            receiptId = receipt.ReceiptId, note = copyable ? note.OwnerSummary : null });
                    } finally { helpInProgress = false; }
                    break;
                case "help-copy":
                    ControlJson.Fields(message, "type", "requestId");
                    ControlJson.Require(ControlJson.Id(message["requestId"]), "CONTROL_HELP");
                    if (copyableHelp != null && Object.Equals(copyableHelp.RequestId, message["requestId"])) {
                        bool copied = true;
                        try { Clipboard.SetText(copyableHelp.CopyText); }
                        catch (System.Runtime.InteropServices.ExternalException) { copied = false; }
                        Send(new { type = "help-copy-result", requestId = copyableHelp.RequestId, copied });
                    }
                    break;
                default: throw new InvalidDataException("CONTROL_PAGE_TYPE");
            }
        } catch {
            if (onboarding != null && onboarding.ChoiceSaveFailed) {
                attemptStop = SetupStop.ForRecovery("progress-io", "choices");
                Recover("control-lost");
            } else Recover("malformed-message");
        }
    }

    private static bool MatchesPrompt(PromptRequest prompt, PromptReply reply)
    {
        foreach (string field in new[] { "run", "lease", "seq", "request", "key", "revision", "binding" })
            if (!ControlJson.Same(prompt.Frame[field], reply.Frame[field])) return false;
        return reply.Frame["value"] == null;
    }

    private async Task RenderMessage(string type, Dictionary<string, object> message)
    {
        if (type == "ready" && ownership.Ready()) {
            startup.Stop();
            try { await CaptureFixtures(); fallbackExit = 0; }
            catch { fallbackExit = 2; RenderError = "fixture " + renderStep; }
            Close();
        } else if (type == "rendered" && rendered != null &&
            Convert.ToString(message["id"]) == renderId && Convert.ToInt32(message["seq"]) == renderSequence &&
            Convert.ToString(message["step"]) == renderStep) rendered.TrySetResult(renderStep);
    }

    private bool CanReconnect(string operation, string provider)
    {
        return !IsDisposed && !recovering && !finishedClaudeActive && !bankSaving && operation == finishOperation &&
            (provider == "passkey" || provider == "daily" || (provider == "claude" ? finishClaudePending : finishGooglePending));
    }

    private void OpenFinishedAddress()
    {
        QueueFinishedBrowser("brain", finishOperation, finishAddress, "brain-open-result");
    }

    private Task<bool> OpenFinishedAddressAsync()
    {
        return OpenDirectBrowser("brain", finishAddress);
    }

    private void OpenFinishedBrain(string operation)
    {
        if (operation != finishOperation) return;
        if (finishAddress != null && !reconnectOpening && CanReconnect(operation, "passkey") && visiblePrompt == null && visibleOperation == null)
            OpenFinishedAddress();
        else Send(new {type="brain-open-result", operation, outcome="failed"});
    }

    private async Task CheckFinishStatus(string operation, string request)
    {
        if (finishStatusReading || operation != finishOperation || finishAddress == null || IsDisposed || recovering) return;
        finishStatusReading = true;
        var address = finishAddress;
        try {
            var status = !fixtureOnly && CanUseFinishedAddress(operation) ?
                await Task.Run(() => SetupBankKeys.ReadFinishStatus(root,address.IdnHost,closed.Token)) :
                new Dictionary<string,object>{{"passkey",null},{"files",null},{"watch",null},{"bank",null},{"dailyCompleted",null}};
            if (!IsDisposed && !recovering && operation == finishOperation && address == finishAddress)
                Send(new {type="finish-live-status",operation,request,passkey=status["passkey"],files=status["files"],watch=status["watch"],bank=status["bank"],dailyCompleted=status["dailyCompleted"]});
        } finally { finishStatusReading = false; }
    }

    // Founder 12-02 item 16: the Brain's existing bank page (Access > Banks), opened
    // directly in the browser like Open my Brain. Same bound address; only the path differs.
    private void OpenFinishedBank(string operation)
    {
        if (operation != finishOperation) return;
        if (CanUseFinishedAddress(operation)) {
            Send(new {type="bank-browser-opening",operation});
            QueueFinishedBrowser("bank", operation, new Uri(finishAddress, "/app/connect/bank"), "bank-open-result");
        }
        else Send(new {type="bank-open-result", operation, outcome="failed"});
    }

    // Founder 12-02 item 19 (18s): Claude on the phone and the web. The Brain is already a remote
    // connector at <brain>/mcp. The link is built here from the same bound HTTPS finish address
    // (never from the page), so the clipboard holds exactly https://<brain>/mcp. Same guards as
    // OpenFinishedBank. Claude's page is a fixed constant (Claude Help Center, 12-02).
    private const string ClaudeConnectorsPage = "https://claude.ai/new#settings/plugins/yours";

    private bool CanUseFinishedAddress(string operation)
    {
        return operation == finishOperation && finishAddress != null && !reconnectOpening &&
            CanReconnect(operation, "passkey") && visiblePrompt == null && visibleOperation == null;
    }

    private void CopyFinishedConnector(string operation)
    {
        if (operation != finishOperation) return;
        bool copied = false;
        try {
            if (CanUseFinishedAddress(operation) && finishAddress.Scheme == Uri.UriSchemeHttps) {
                var connector = new Uri(finishAddress, "/mcp");
                if (connector.Scheme == Uri.UriSchemeHttps && connector.IdnHost == finishAddress.IdnHost) {
                    Clipboard.SetText(connector.AbsoluteUri);
                    copied = true;
                }
            }
        } catch (System.Runtime.InteropServices.ExternalException) { }
        catch (InvalidOperationException) { }
        catch (UriFormatException) { }
        Send(new { type = "connector-copy-result", operation, outcome = copied ? "done" : "failed" });
    }

    private void OpenClaudeConnectors(string operation)
    {
        if (operation != finishOperation) return;
        if (CanUseFinishedAddress(operation))
            QueueFinishedBrowser("remote", operation, new Uri(ClaudeConnectorsPage), "claude-connectors-open-result");
        else Send(new {type="claude-connectors-open-result", operation, outcome="failed"});
    }

    // Only open the public page in the default browser. No address, file
    // name or command comes from the WebView. Installation stays with Windows.
    private async Task OpenDesktopDownload(string operation, string request)
    {
        if (operation != finishOperation) return;
        bool opened = CanUseFinishedAddress(operation) && bankScreenOperation == null &&
            await OpenDirectBrowser("desktop-download", new Uri("https://claude.com/download"));
        if (!IsDisposed && !recovering && operation == finishOperation)
            Send(new { type = "desktop-download-result", operation, request, outcome = opened ? "done" : "failed" });
    }

    private bool CanPickDaily(string operation)
    {
        return finishSkippedFolder && CanUseFinishedAddress(operation) && bankScreenOperation == null &&
            onboarding.Choices != null && Object.Equals(ControlJson.Object(onboarding.Choices["folderSelection"])["mode"], "skip");
    }

    private void PickDailyFolder(string operation, string request)
    {
        if (!CanPickDaily(operation) || web == null || !web.Visible) return;
        var previous = dailyFolderOperation == operation ? dailyFolder : null;
        dailyFolder = null; // Back retires the previous selection before another pick.
        web.Visible = false;
        var picker = new NativeFolderPanel(selection => {
            if (recovering || web == null) return;
            web.Visible = true;
            if (!CanPickDaily(operation)) selection = null;
            dailyFolder = selection;
            dailyFolderOperation = operation;
            Send(new {type="daily-folder-result",operation,request,
                selectionId=selection == null ? null : selection.Id,label=selection == null ? null : selection.Label});
        }, 1, null, null);
        Controls.Add(picker);
        picker.BringToFront();
        if (previous == null) picker.OpenRoot(); else picker.Reopen(previous);
    }

    private async Task ReopenConnection(string operation, string provider, FolderSelection approvedFolder = null)
    {
        if (reconnectOpening || !CanReconnect(operation, provider)) return;
        reconnectOpening = true;
        try {
            RequestFinishCheckStop();
            if (engineCycle != null) await engineCycle;
            if (!CanReconnect(operation, provider)) return;
            if (provider == "daily") {
                if (finishAddress == null || visiblePrompt != null || visibleOperation != null) {
                    Send(new {type="finish-reconnect-unavailable",operation,provider});return;
                }
                // Direct installed-scheduler repair also works after a verified
                // journey. It never reruns bank custody or dispatches reopen.
                var dailyReceipt = await Task.Run(() => SetupBankKeys.RepairDaily(root, finishAddress.IdnHost, closed.Token, approvedFolder));
                if (!IsDisposed && !closed.IsCancellationRequested)
                    Send(new {type="daily-repair-result",operation,daily=dailyReceipt.Daily});
                return;
            }
            if (((provider != "claude" && provider != "google" && provider != "passkey" && provider != "daily") || !finishedClaudeRetry) && (broker == null || !broker.Completed || fallbackExit != 0)) {
                Send(new { type = "finish-reconnect-unavailable", operation, provider });
                return;
            }
            engineCycle = StartEngine(provider, operation);
        } finally { reconnectOpening = false; }
    }

    private bool RequestFinishCheckStop()
    {
        // Stop only this display checker. No setup approval or success proof is
        // carried by this local signal, and an active answer review stays owned.
        if (!finishChecksActive || finishOperation == null || visiblePrompt != null || visibleOperation != null) return false;
        try {
            File.WriteAllText(Path.Combine(root, "finish-checks-stop.txt"), finishOperation, new UTF8Encoding(false));
            finishChecksActive = false;
            return true;
        } catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private async Task ConnectMicrosoft(string operation, string applicationId, string request)
    {
        var result = new SetupBankKeys.Receipt("unavailable");
        if (CanUseFinishedAddress(operation) && finishGooglePending && !bankSaving && bankScreenOperation == null) {
            string host = finishAddress.IdnHost;
            bankSaving = true;
            try {
                result = await Task.Run(() => SetupBankKeys.Run(root, host, null, false, null, null, null,
                    closed.Token, microsoftId: applicationId));
            } finally { bankSaving = false; }
        }
        if (!IsDisposed && operation == finishOperation)
            Send(new { type="microsoft-result", operation, request, outcome=result.Outcome=="saved" ? "saved" : "unavailable",
                daily=result.Daily });
    }

    private void ShowBankKeys(string operation)
    {
        if (!CanUseFinishedAddress(operation) || bankSaving) return;
        try {
            var config = SetupBankKeys.ReadConfiguration(finishAddress.IdnHost);
            // Allow background loading while the owner types. The answer review
            // can use the window again after the bank form releases it.
            File.WriteAllText(Path.Combine(root, "finish-bank-entry.txt"), operation, new UTF8Encoding(false));

#if SETUP_TEST
            bankScreenOperation = operation;
            Send(new { type = "bank-keys-ready", operation, environment = config["environment"], sandboxHarness = true,
                environmentLocked = config["environmentLocked"], registered = config["registered"] });
#else
            bankScreenOperation = null;
            bool production = Object.Equals(config["environment"], "production");
            if (!production && (bool)config["environmentLocked"]) {
                EndBankEntry();
                Send(new { type = "bank-keys-result", operation, outcome = "environment-conflict" });
                return;
            }
            bankScreenOperation = operation;
            Send(new { type = "bank-keys-ready", operation, environment = "production",
                environmentLocked = config["environmentLocked"], newFeed = !production, registered = production && (bool)config["registered"] });
#endif
        } catch { Send(new { type = "bank-keys-result", operation, outcome = "unavailable" }); }
    }

    private void EndBankEntry()
    {
        bankScreenOperation = null;
        try { File.Delete(Path.Combine(root, "finish-bank-entry.txt")); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private async Task SaveBankKeys(Dictionary<string, object> message)
    {
        string clientId = null, secret = null;
        bool ownsSave = false;
        try {
            ControlJson.Fields(message, "type", "operation", "environment", "registered", "clientId", "secret");
            string operation = message["operation"] as string;
            if (bankSaving || operation != bankScreenOperation || !CanUseFinishedAddress(operation)) return;
            clientId = message["clientId"] as string; secret = message["secret"] as string;
            message["clientId"] = message["secret"] = null;
            string environment = message["environment"] as string;
            if (clientId == null || secret == null || clientId.Length > 512 || secret.Length > 512 ||
#if SETUP_TEST
                environment != "sandbox" ||
#else
                environment != "production" ||
#endif
                !Object.Equals(message["registered"], true)) {
                Send(new { type = "bank-keys-result", operation, outcome = "invalid" }); return;
            }
            // Clear only a copied bank value, never unrelated clipboard content.
            try { if (Clipboard.ContainsText()) { string copied = Clipboard.GetText();
                if (copied.Trim() == clientId.Trim() || copied.Trim() == secret.Trim()) Clipboard.Clear(); } }
            catch (System.Runtime.InteropServices.ExternalException) { }
            bankSaving = true; ownsSave = true;
            Send(new { type = "bank-keys-progress", operation, stage = "configuring" });
            if (!finishChecksActive && engineCycle != null) await engineCycle;
            if (IsDisposed || recovering || closed.IsCancellationRequested) return;
            string idValue = clientId, secretValue = secret;
            clientId = secret = null;
            SetupBankKeys.Receipt receipt;
            try {
                receipt = await Task.Run(() => SetupBankKeys.Run(root, finishAddress.IdnHost, environment, true, idValue, secretValue,
                    stage => { if (!IsDisposed && !closed.IsCancellationRequested) BeginInvoke(new Action(() =>
                        Send(new { type = "bank-keys-progress", operation, stage }))); }, closed.Token));
            } finally { idValue = secretValue = null; }
            if (IsDisposed || closed.IsCancellationRequested) return;
            string outcome=receipt.Outcome;
            Send(new { type = "bank-keys-result", operation, outcome, daily=receipt.Daily });
            bankSaving = false;
            if (outcome == "saved") {
                // Let the green saved receipt render before browser handoff.
                await Task.Delay(350);
                if (!IsDisposed && !closed.IsCancellationRequested) OpenFinishedBank(operation);
                EndBankEntry();
            }
        } finally { clientId = secret = null; message["clientId"] = message["secret"] = null; if (ownsSave) bankSaving = false; }
    }

    private void BeginRuntimePreparation()
    {
        if (fixtureOnly || runtimePreparation != null || runtimePreparationAttempted) return;
        runtimePreparationAttempted = true;
        runtimePreparation = RuntimePreparation.Start(root, closed.Token);
    }

    private async Task StartEngine(string reconnect = null, string reconnectOperation = null)
    {
        string script = Path.Combine(root, "setup.ps1");
        var environment = onboarding.EngineEnvironment();
        if (runtimePreparation != null && await runtimePreparation.Started) {
            environment["BRAIN_SETUP_RUNTIME_JOIN"] = runtimePreparation.JoinName;
        }
        if (claudePreparation != null && await claudePreparation.Started) {
            environment["BRAIN_SETUP_CLAUDE_PREPARE"] = claudePreparation.ResultPath;
            environment["BRAIN_SETUP_CLAUDE_JOIN"] = claudePreparation.JoinName;
        }
        if (IsDisposed || closed.IsCancellationRequested || recovering) return;
        bool preflight = File.Exists(script) && File.Exists(Path.Combine(root, "setup-control.ps1")) &&
            File.Exists(Path.Combine(root, "contracts", "setup-control-v2.json")) && File.Exists(EngineSession.SystemPowerShell) &&
            File.Exists(Path.Combine(root, "VisualHost.dll"));
        if (!preflight) {
            if (reconnect == "claude" || reconnect == "google" || reconnect == "passkey" || reconnect == "daily") Send(new { type = "finish-reconnect-unavailable", operation = reconnectOperation, provider = reconnect });
            else Recover("preflight-failed");
            return;
        }
        bool started = reconnect == null ? ownership.TryStart(onboarding.Approved, preflight) : ownership.TryRestart();
        if (!started) return;
        // All finished actions preserve the original Finish capability on failure.
        finishedClaudeActive = reconnect == "claude" || reconnect == "google" || reconnect == "passkey" || reconnect == "daily";
        if (!finishedClaudeActive) stopJournal.Stage("prepare");
        string failure = "engine-start-failed";
        int nextSequence = finishedClaudeRetry ? finishedRetrySequence : onboarding.NextSequence;
        var awake = SetupAwake.ForCurrentThread();
        try {
            if (reconnect != null) {
                nextSequence = finishedClaudeRetry ? finishedRetrySequence : broker.NextPromptSequence;
                ClearEngine();
                environment.Add("BRAIN_SETUP_RECONNECT_HOST", finishAddress.IdnHost);
                finishedClaudeRetry = false;
                if (reconnect != "claude" && reconnect != "google" && reconnect != "passkey" && reconnect != "daily") {
                    finishOperation = null;
                    finishAddress = null;
                    finishClaudePending = finishGooglePending = false;
                }
                claudeCheckFailed = claudeStatusFailed = false;
                specificStopReason = null;
                environment.Add("BRAIN_SETUP_RECONNECT", reconnect);
                if (reconnect == "passkey")
                    Send(new { type = "finish-reconnect-started", operation = reconnectOperation, provider = reconnect, openApproved = true });
                else Send(new { type = "finish-reconnect-started", operation = reconnectOperation, provider = reconnect });
            }
            for (int attempt = 1; attempt <= 2; attempt++) {
                failure = await RunEngineAttempt(script, new Dictionary<string, string>(environment), nextSequence);
                if (IsDisposed || recovering || failure != "control-lost" || attempt == 2 ||
                    reconnect == "claude" || reconnect == "google" || reconnect == "passkey" || reconnect == "daily" || (broker != null && broker.HandoffStarted)) break;
                Log(LogEvent.HandoffRetry);
                ClearEngine();
            }
        } catch {
            Log(LogEvent.EngineStartFailed);
            failure = "engine-start-failed";
        } finally { ownership.Exited(); awake.Dispose(); }
        if (reconnect == "passkey" && failure == null && !recovering && !IsDisposed) {
            try {
                // The helper checked enrollment AND test sign-in before its verified exit.
                if (await OpenFinishedAddressAsync())
                    Send(new { type = "finish-reconnect-complete", operation = reconnectOperation, provider = reconnect });
                else failure = "browser-open-failed";
            } catch (System.ComponentModel.Win32Exception) { failure = "browser-open-failed"; }
        }
        var engineStop = engineOutput == null ? null : engineOutput.Stop;
        bool stoppedUpdate = engineStop != null && SetupFacts.Is(engineStop.Check, "update-incomplete", "update-shell-release");
        if (failure != null && !stoppedUpdate &&
            SetupFacts.Is(reconnect, "claude", "google", "passkey", "daily")) {
            // The helper has drained. Keep the original finished Brain capability,
            // including a retry sequence that cannot replay a consumed approval.
            finishedRetrySequence = broker == null ? nextSequence : broker.NextPromptSequence;
            finishedClaudeRetry = true;
            ClearEngine();
            fallbackExit = 0;
            finishedClaudeActive = false;
            stopJournal.Clear();
            Send(new { type = "finish-reconnect-unavailable", operation = reconnectOperation, provider = reconnect });
            return;
        }
        finishedClaudeActive = false;
        if (!IsDisposed && (recovering || failure != null)) {
            retryApproved = !recovering && reconnect == null && failure == "control-lost" &&
                (broker == null || !broker.HandoffStarted);
            Recover(failure ?? "engine-exited", true);
        } else if (failure == null) stopJournal.Clear();
    }

    private async Task<string> RunEngineAttempt(string script, Dictionary<string, string> environment, int nextSequence)
    {
        bool finishedAction = finishedClaudeActive;
        engineStartAttempts++;
        Log(LogEvent.EngineStart);
        try {
            var storage = SetupStorage.Check("prepare", Path.GetTempPath(), Environment.GetEnvironmentVariable("LOCALAPPDATA"), Application.ExecutablePath);
            if (storage != null) { attemptStop = storage; return "progress-io"; }
            environment.Add("BRAIN_SETUP_EXE", Application.ExecutablePath);
            var providerWindow = new WebViewProviderWindow(this, root, Dispatch);
            providers = new ProviderSurface(providerWindow, () => DateTimeOffset.UtcNow);
            var surface = providers;
            providerWindow.BrowserState = (operation, status) => {
                var active = diagnosticOperation;
                if (recovering || providers != surface || active == null || active.Operation != operation) return;
                Send(new { type = "browser-launch", run = onboarding.Run, operation = active.Operation,
                    request = active.Frame["request"], binding = active.Binding, status = status });
            };
            providerWindow.Cancel = surface.Cancel;
            surface.Opening += request => Dispatch(() => {
                if (recovering || providers != surface) return;
                string view = surface.CurrentView(request);
                if (view == null) return;
                visibleOperation = request;
                diagnosticOperation = request;
                providerStop = null;
                if (!finishedAction) stopJournal.Stage(request.Provider == "brain" ? "passkey" : request.Provider);
                Send(new { type = "operations", run = onboarding.Run, allowedOperations = new[] {
                    new { operation = request.Operation, view = view, provider = request.Provider, mode = request.Mode }
                } });
                if (view == "passkey") {
                    if (passkeyApprovalBinding != request.Binding) {
                        Log(LogEvent.ProviderBindingLost);
                        Recover("control-lost");
                        return;
                    }
                    passkeyApprovalBinding = null;
                    OpenVisibleOperation();
                } else {
                    Send(new { type = "view", run = onboarding.Run, key = view + "-open", workTick = EnvironmentTick() });
                    if (view == "claude") Send(request.Frame);
                }
            });
            string reconnectMode;
            bool passkeyOnly = environment.TryGetValue("BRAIN_SETUP_RECONNECT", out reconnectMode) && reconnectMode == "passkey";
            broker = new SetupBroker(onboarding.Run, build, catalogHash, () => EnvironmentTick(), providers, nextSequence,
                File.Exists(Path.Combine(root, "install-update-base.json")), passkeyOnly);
            if (!finishedAction) broker.OwnerGrant = ownerGrant;
            if (finishedAction) broker.BindFinishedBrain(finishAddress);
            var currentBroker = broker;
            broker.OperationAllowed = providers.CanOpen;
            broker.PromptAllowed = AllowPrompt;
            broker.Paused += reason => Dispatch(() => {
                if (broker != currentBroker || recovering) return;
                Log(reason == "startup-timeout" ? LogEvent.ControlTimeout : LogEvent.ControlLost);
                if (reason == "startup-timeout")
                    attemptStop = SetupStop.ForRecovery("control-timeout", engineOutput == null ? null : engineOutput.Stage);
                if (!currentBroker.HandoffStarted) StopUnleasedHelper();
                else Recover(reason == "startup-timeout" ? "control-lost" : reason);
            });
            broker.Prompt += prompt => Dispatch(() => {
                if (broker != currentBroker || recovering) return;
                anthropicClipboard.Scope(null);
                visiblePrompt = prompt;
                Send(prompt.Frame);
            });
            broker.ControlChanged += frame => Dispatch(() => {
                if (broker != currentBroker || recovering) return;
                if (ControlJson.Enum(frame["type"], "hello-ack")) Log(LogEvent.ControlGranted);
                if (ControlJson.Enum(frame["type"], "consumed")) { visiblePrompt = null; anthropicClipboard.Scope(null); }
                if (ControlJson.Enum(frame["type"], "operation-result")) {
                    visibleOperation = null;
                    object operation, result;
                    if (diagnosticOperation != null && frame.TryGetValue("operation", out operation) &&
                        Object.Equals(operation, diagnosticOperation.Operation) && frame.TryGetValue("result", out result)) {
                        string check = ControlJson.Enum(result, "cancelled") ? "provider-cancelled" :
                            ControlJson.Enum(result, "expired") ? "provider-expired" :
                            ControlJson.Enum(result, "failed") ? "provider-failed" : null;
                        string provider = diagnosticOperation.Provider;
                        providerStop = check == null ? null : SetupStop.ForRecovery(check, provider == "brain" ? "passkey" : provider);
                        diagnosticOperation = null;
                    }
                }
                if (ControlJson.Enum(frame["type"], "status")) {
                    if (ControlJson.Enum(frame["operation"], "doctor")) claudeCheckFailed = ControlJson.Enum(frame["state"], "failed");
                    if (ControlJson.Enum(frame["operation"], "claude")) claudeStatusFailed = ControlJson.Enum(frame["state"], "failed");
                }
                if (ControlJson.Enum(frame["type"], "finish-ready", "installation-finish")) {
                    finishAddress = new Uri("https://" + (string)frame["hostname"] + "/");
                    if (finishOperation != (string)frame["operation"]) dailyFolder = null;
                    finishOperation = (string)frame["operation"];
                    finishSkippedFolder = frame.ContainsKey("files") && Object.Equals(frame["files"], "skipped");
                    SendDesktopStatus();
                    object google;
                    object checks;
                    finishChecksActive = frame.TryGetValue("checks", out checks) && ControlJson.Enum(checks, "checking", "background");
                    finishClaudePending = ControlJson.Enum(frame["type"], "installation-finish") &&
                        ControlJson.Enum(frame["connection"], "loading");
                    finishGooglePending = frame.TryGetValue("google", out google) && ControlJson.Enum(google, "pending");
                }
                Send(frame);
            });
            claudeSignIn = new ClaudeBrowserSignIn();
            var signIn = claudeSignIn;
            claudeOperation = Guid.NewGuid().ToString("N");
            string claudeBinding = ControlJson.Binding(ControlJson.Obj("run", onboarding.Run, "operation", claudeOperation));
            providers.Register(new ProviderCapability(claudeOperation, "claude", claudeBinding, "browser",
                new Uri("https://claude.ai/"), null, DateTimeOffset.UtcNow.AddMinutes(50), async (operation, cancellation) => {
                    var result = await signIn.Run(operation, (step, actionId) => Dispatch(() => {
                        if (broker == currentBroker && !recovering) {
                            providerStop = step == "timeout" ? SetupStop.Create("claude", "claude-auth-timeout") :
                                step == "failed" ? SetupStop.Create("claude", "claude-auth") :
                                step == "closed" ? SetupStop.Create("claude", "provider-cancelled") : null;
                            Send(new {
                                type = "claude-attempt", run = onboarding.Run, operation = operation.Operation, actionId = actionId, step = step
                            });
                        }
                    }), cancellation).ConfigureAwait(false);
                    if (result.Result == "verified") Dispatch(() => {
                        if (broker == currentBroker && !recovering) SetupForeground.ForWindow(this).AfterVerified();
                    });
                    return result;
                }, opensOwnBrowser: true));
            broker.Start();
            Log(LogEvent.ControlListening);
            environment.Add("BRAIN_SETUP_SESSION", root);
#if EMBEDDED_OWNER_KIT
            environment.Add("BRAIN_SETUP_REQUIRE_EMBEDDED_OWNER", "1");
#endif
            environment.Add("BRAIN_SETUP_OPTIONAL_LINKS", "1");
            environment.Add("BRAIN_SETUP_PARENT_PID", Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
            environment.Add("BRAIN_SETUP_CONTROL_PIPE", broker.PipeName);
            environment.Add("BRAIN_SETUP_PROVIDER_PIPE", broker.NavigationPipeName);
            environment.Add("BRAIN_SETUP_CLAUDE_OPERATION", claudeOperation);
            environment.Add("BRAIN_SETUP_CLAUDE_BINDING", claudeBinding);
            EngineOutputTail output = null;
            output = new EngineOutputTail(line => {
                // Optional timing display cannot interrupt the engine or authorize a setup action.
                try {
                    var receipt = SetupCreationTiming.Parse(line);
                    if (receipt != null) Dispatch(() => {
                        if (engineOutput == output && !recovering)
                            Send(new { type = "creation-timing", run = onboarding.Run, receipt });
                    });
                } catch { }
            }, stage => Dispatch(() => { if (engineOutput == output && !finishedAction) stopJournal.Stage(stage); }));
            engineOutput = output;
            engineStarting = true;
            try {
                engine = await Task.Run(() => EngineSession.Start(new EngineLaunch {
                ScriptPath = script, WorkingDirectory = root, Environment = environment, RegisterKit = currentBroker.RegisterKit,
#if SETUP_TEST
                TestDiagnostics = TestSetup.Active == null ? null : TestSetup.Active.EngineDiagnostics,
#endif
                Pause = () => currentBroker.Pause("control-lost"),
                // Clean exit may race the broker reading the final verified status;
                // its pipe EOF releases the lease after buffered frames are read.
                ProcessExited = code => { if (code != 0 && !currentBroker.Completed) currentBroker.Pause("engine-exited"); },
                CaptureTerminal = output.Append,
                TerminalLost = () => {
                    Log(LogEvent.TerminalLost);
                    currentBroker.Pause("control-lost");
                }
                }));
            } finally { engineStarting = false; }
            Log(LogEvent.EngineStarted);
            StopUnleasedHelper();
            if (recovering) engine.RequestPause();
            else {
                poll = new System.Windows.Forms.Timer { Interval = 150 };
                poll.Tick += delegate { PollEvents(); };
                poll.Start();
            }
            await Task.WhenAny(engine.DisposeAfterDrain(), recoveryReleased.Task);
            // Recovery releases only after every owned process has a verified exit.
            // Do not read a tail still owned by the terminal drain thread.
            if (!engine.HasDrained) {
                fallbackExit = engine.ExitCode;
                Log(LogEvent.EngineExited);
                return "engine-exited";
            }
            await engine.DisposeAfterDrain();
            Log(LogEvent.EngineExited);
            if (IsDisposed) return null;
            // Drain the final fixed stage event even if recovery already owns the window.
            PollEvents();
            fallbackExit = engine.ExitCode;
            if (!currentBroker.HandoffStarted) {
                if (attemptStop == null && fallbackExit != 0)
                    attemptStop = SetupStop.ForRecovery("engine-exited", engineOutput.Stage, fallbackExit);
                return "control-lost";
            }
            if (fallbackExit != 0 || !currentBroker.Completed) {
                string paused = currentBroker.PauseReason;
                if (paused == "startup-timeout") return "control-lost";
                return paused ?? (sequence == 0 ? "control-lost" : "engine-exited");
            }
            PollEvents();
            if (poll != null) poll.Stop();
            return null;
        } catch {
            Log(LogEvent.EngineStartFailed);
            attemptStop = SetupStop.ForRecovery("engine-start-failed", engineOutput == null ? null : engineOutput.Stage);
            if (broker != null) broker.Pause("engine-start-failed");
        }
        if (engine != null && !engine.HasExited) {
            StopUnleasedHelper();
            Recover("engine-start-failed");
            await Task.WhenAny(engine.DisposeAfterDrain(), recoveryReleased.Task);
        }
        return broker != null && broker.HandoffStarted ? "engine-start-failed" : "control-lost";
    }

    private void StopUnleasedHelper()
    {
        // Pause closes the grant gate. A helper that could have received a lease must drain normally.
        if (engine != null && broker.PauseReason != null && !broker.HandoffStarted) engine.StopAttachedProcess();
    }

    private void ClearEngine()
    {
        if (poll != null) { poll.Dispose(); poll = null; }
        var oldBroker = broker;
        broker = null;
        if (oldBroker != null) oldBroker.Dispose();
        engine = null;
        engineOutput = null;
        recoveryReleased = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        attemptStop = providerStop = null;
        providers = null;
        string events = Path.Combine(root, "events.jsonl");
        if (File.Exists(events)) File.Move(events, events + "." + Guid.NewGuid().ToString("N"));
        offset = 0;
        sequence = 0;
        buffered.Clear();
        completedSeen.Clear();
        renderedStatus = renderedHeartbeat = null;
        visiblePrompt = null;
        anthropicClipboard.Scope(null);
        visibleOperation = null;
        diagnosticOperation = null;
        passkeyApprovalBinding = null;
    }

    private static long EnvironmentTick() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

    private void OpenVisibleOperation()
    {
        var request = visibleOperation;
        if (request == null || !providers.Authorize(request.Operation)) return;
        visibleOperation = null;
        if (request.Provider != "claude") Send(request.Frame);
    }

    private bool AllowPrompt(PromptRequest prompt)
    {
        // Doctor states require the reviewed vendor adapter. Welcome approval was bound before launch.
        if (prompt.Key == "doctor.action" || prompt.Key == "setup.welcome") return false;
        if (prompt.Key == "claude.checkup") {
            var latest = broker.LatestStatus();
            return latest != null && ControlJson.Enum(latest["operation"], "claude", "doctor") &&
                ControlJson.Enum(latest["state"], "failed");
        }
        return prompt.Key != "choices.review" || onboarding.AllowsRevisedReview(prompt);
    }

    private void PickFolder(string request, long revision, string service = null, string shortcut = null)
    {
        if (recovering || web == null || !web.Visible) return;
#if SETUP_TEST
        if(TestSetup.Active!=null&&TestSetup.Active.Continuation) {
            // Arrives only after the ordinary UI's folder request passed its revision checks.
            selected=(FolderSelection)TestSetup.Active.Journey.SelectFolder(revision);
            Send(new {type="folder-result",run=onboarding.Run,request,revision,
                selectionId=selected.Id,label=selected.Label,outcome="selected"});return;
        }
#endif
        var roots = service == null ? null : SyncFolders.PickerRoots(service, syncFolders[service]);
        web.Visible = false;
        var picker = new NativeFolderPanel(selection => {
            if (recovering || web == null) return;
            if (selection != null) selected = selection;
            web.Visible = true;
            Send(new { type = "folder-result", run = onboarding.Run, request = request, revision = revision,
                selectionId = selection == null ? null : selection.Id, label = selection == null ? null : selection.Label,
                outcome = selection == null ? "cancelled" : "selected" });
        }, revision, roots, service);
        Controls.Add(picker);
        picker.BringToFront();
        picker.OpenRoot(shortcut);
    }

    private bool RecoveryProcessesExited()
    {
        return !engineStarting && (engine == null || engine.HasOwnedProcessesExited) && SetupClaudeProcess.AuthProcessesExited;
    }

    private bool RecoveryOwnedProcessFound()
    {
        return engineStarting || (engine != null && engine.HasLiveOwnedProcesses) || !SetupClaudeProcess.AuthProcessesExited;
    }

    private void StartRecoveryRetryWatch()
    {
        if (recoveryRetry != null) recoveryRetry.Dispose();
        recoveryWait = Stopwatch.StartNew();
        recoveryRetry = new System.Windows.Forms.Timer { Interval = 150 };
        recoveryRetry.Tick += delegate { RefreshRecoveryRetry(); };
        recoveryRetry.Start();
        RefreshRecoveryRetry();
    }

    private void RefreshRecoveryRetry()
    {
        if (IsDisposed || !recovering || retrying) return;
        bool gone = RecoveryProcessesExited();
        if (gone) recoveryReleased.TrySetResult(true);
        NativeRecovery.UpdateRetry(this, gone, recoveryWait.ElapsedMilliseconds, RecoveryOwnedProcessFound());
        if (gone) recoveryRetry.Stop();
    }

    private void Recover(string reason, bool refresh = false)
    {
        if (IsDisposed) return;
#if SETUP_TEST
        if (TestSetup.Active != null) TestSetup.Active.CompleteRecovery(reason);
#endif
        if (finishedClaudeActive) {
            // Stop only this optional action. Its exit is handled by StartEngine;
            // never journal a finished installation as an interrupted creation.
            if (providers != null) providers.Cancel();
            if (broker != null && broker.PauseReason == null) broker.Pause(reason);
            if (engine != null && !engine.HasExited) {
                engine.RequestPause();
                StopUnleasedHelper();
            }
            return;
        }
        if (fixtureOnly) { fallbackExit = 2; RenderError = reason; Close(); return; }
        if (recovering) {
            if (refresh && !ownership.Active && engine != null && engine.HasDrained && !NativeRecovery.IsHelpOpen(this)) ShowRecovery();
            else if (refresh && recoveryWait != null) RefreshRecoveryRetry();
            return;
        }
        recovering = true;
#if SETUP_TEST
        // Robot channel: only a real recovery (the native window replaces the page) is reported.
        if (TestChannel.Active != null) TestChannel.Active.Recovery(TestSetup.Code(reason));
#endif
        if (!retryApproved) ++openingGeneration;
        ownership.Recover();
        if (startup != null) startup.Stop();
        if (poll != null) poll.Stop();
        if (providers != null) providers.Cancel();
        if (broker != null) broker.Pause(reason);
        if (engine != null && !engine.HasExited) {
            engine.RequestPause();
            StopUnleasedHelper();
        }
        if (reason == "control-lost" || reason == "engine-exited") {
            if (claudeCheckFailed) reason = "claude-checkup-failed";
            else if (claudeStatusFailed && engineOutput != null && engineOutput.Stage == "claude") reason = "claude-sign-in-failed";
        }
        recoveryReason = reason;
        ShowRecovery();
        StartRecoveryRetryWatch();
        if (!retryApproved) web = null;
    }

    private void ShowRecovery()
    {
        Log(LogEvent.RecoveryShown);
        string checkpoint = NativeSetupProgress.Read(Environment.GetEnvironmentVariable("LOCALAPPDATA"));
        bool drained = engine != null && engine.HasDrained;
        string[] tail = drained ? engineOutput.Tail() : null;
        int? exit = drained ? (int?)engine.ExitCode : null;
        string stage = engineOutput == null ? null : engineOutput.Stage;
        var stop = engineOutput == null ? null : engineOutput.Stop;
        if (stop == null && recoveryReason != "active-close") {
            if (broker != null && broker.InvalidReceipt)
                stop = SetupStop.ForRecovery("progress-invalid", stage, exit);
            stop = stop ?? attemptStop ?? (engineOutput == null ? null : engineOutput.Pending);
            if (stop == null && providerStop != null && (stage == null || stage == providerStop.Step)) stop = providerStop;
            if (stop == null && checkpoint == "incomplete-remote-write" && stage == "create")
                stop = SetupStop.Create("create", "creation-readback", exit);
        }
        if (stop == null || SetupFacts.Is(stop.Check, "engine-exit", "engine-launch", "check-unavailable", "broker-lease")) {
            try {
                stop = SetupStorage.Check(stage ?? "launcher", Path.GetTempPath(), Environment.GetEnvironmentVariable("LOCALAPPDATA"),
                    Application.ExecutablePath, write: _ => { }) ?? stop;
            } catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            catch (System.ComponentModel.Win32Exception) { }
        }
        stop = stop ?? SetupStop.ForRecovery(specificStopReason ?? recoveryReason, stage, exit);
        stopJournal.Stop(stop);
        Action retry = stop.Check == "update-shell-release" ? null : (Action)RetrySetup;
        var recovery = (RecoveryPagePanel)NativeRecovery.AttachPanel(this, recoveryReason, help, build, ownership.Active, false, specificStopReason,
            helpReplyAddress, checkpoint, launchLog == null ? null : launchLog.Tail(),
            retry,
            retryApproved ? web : null, exit, tail, stop, stopJournal.Failed);
        recovery.SetVerified(completedSeen);
        if (recoveryWait != null && !retrying) RefreshRecoveryRetry();
    }

    private void SendSavedProgress()
    {
        Send(new { type = "saved-progress", run = onboarding.Run,
            completed = NativeSetupProgress.CompletedSteps(Environment.GetEnvironmentVariable("LOCALAPPDATA")) });
    }

    private async void RetrySetup()
    {
        if (IsDisposed || !recovering || retrying) return;
        if (!RecoveryProcessesExited()) { NativeRecovery.RetryWaiting(this); RefreshRecoveryRetry(); return; }
        retrying = true;
        NativeRecovery.RetryStarting(this);
        recoveryReleased.TrySetResult(true);
        if (engineCycle != null) await engineCycle;
        if (IsDisposed) return;
        if (recoveryRetry != null) { recoveryRetry.Dispose(); recoveryRetry = null; }
        recoveryWait = null;
        Log(LogEvent.RetrySelected);
        bool approved = retryApproved && web != null;
        if (approved) {
            try { onboarding.EngineEnvironment(); }
            catch (InvalidDataException) { approved = false; }
            catch (IOException) { approved = false; }
            catch (UnauthorizedAccessException) { approved = false; }
        }
        try { ClearEngine(); }
        catch (IOException) { retrying = false; attemptStop = SetupStop.ForRecovery("progress-io"); ShowRecovery(); return; }
        catch (UnauthorizedAccessException) { retrying = false; attemptStop = SetupStop.ForRecovery("progress-io"); ShowRecovery(); return; }
        stopJournal.Clear();
        ownership = new HostOwnership();
        engineCycle = null;
        selected = null;
        finishOperation = null;
        finishAddress = null;
        finishClaudePending = finishGooglePending = reconnectOpening = false;
        claudeCheckFailed = claudeStatusFailed = false;
        recoveryReason = specificStopReason = null;
        openingAttempts = 0;
        fallbackExit = 1;
        retryApproved = false;
        recovering = false;
        retrying = false;
        if (approved) {
            for (int i = Controls.Count - 1; i >= 0; i--)
                if (Controls[i] != web) Controls[i].Dispose();
            web.Show();
            SendSavedProgress();
            ownership.Ready();
            engineCycle = StartEngine();
            await engineCycle;
            return;
        }
        ShowOpening();
        await Open();
    }

    private void Dispatch(Action action)
    {
        if (!IsDisposed && IsHandleCreated) {
            try { BeginInvoke((MethodInvoker)(() => {
                if (IsDisposed) return;
                try { action(); } catch (Exception) {
                    Log(LogEvent.UiDispatchFailed);
                    Recover("control-lost");
                }
            })); }
            catch (InvalidOperationException) { }
        }
    }

    // Only owner-facing host names are checked here. The WebView's private
    // origin stays internal and must never replace a real passkey address.
    private static bool ReservedAddress(string host)
    {
        if (String.IsNullOrEmpty(host)) return false;
        foreach (string suffix in new[] { "invalid", "test", "localhost", "example", "example.com", "example.net", "example.org" })
            if (String.Equals(host, suffix, StringComparison.OrdinalIgnoreCase) ||
                host.EndsWith("." + suffix, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private void Send(object message)
    {
        if (!recovering && web != null && web.CoreWebView2 != null) {
            var keyStatus = message as Dictionary<string, object>;
            if (!fixtureOnly && keyStatus != null) {
                object context, host;
                var question = keyStatus.TryGetValue("context", out context) ? context as Dictionary<string, object> : null;
                if ((keyStatus.TryGetValue("hostname", out host) || question != null && question.TryGetValue("hostname", out host)) &&
                    ReservedAddress(host as string)) { Recover("control-lost"); return; }
            }
            if (keyStatus != null && keyStatus.ContainsKey("operation") && keyStatus.ContainsKey("state") &&
                Object.Equals(keyStatus["operation"], "model") &&
                (Object.Equals(keyStatus["state"], "verified") || Object.Equals(keyStatus["state"], "waiting") &&
                 keyStatus.ContainsKey("reason") && Object.Equals(keyStatus["reason"], "awaiting-provider"))) anthropicClipboard.Saved();
            string encoded = json.Serialize(message);
            if (ownerGrant != null) {
                // Account prompts submit opaque choice ids. Preserve the displayed
                // suffix and equality checks without giving the page the launch id.
                string account = ownerGrant["accountId"];
                encoded = encoded.Replace(account, pageAccount.Substring(0, 24) + account.Substring(24));
                if (encoded.Contains(ownerGrant["token"]) || encoded.Contains(json.Serialize(ownerGrant["token"]))) {
                    Recover("control-lost");
                    return;
                }
            }
#if SETUP_TEST
            if (TestSetup.Active != null) {
                if (TestSetup.Active.ContainsSecret(encoded)) { TestSetup.Active.Complete(false, "", "secret-in-page-frame"); return; }
                var testFrame=json.Deserialize<Dictionary<string, object>>(encoded);
                if (Object.Equals(testFrame["type"], "answer-preview")) testAnswerPreview=testFrame;
                if(TestSetup.Active.KeepGoing) {
                    if(ControlJson.Enum(testFrame["type"],"answer-preview","installation-finish"))TestSetup.Active.FirstAnswerObserved=true;
                    if(ControlJson.Enum(testFrame["type"],"bank-keys-ready","bank-keys-result"))TestSetup.Active.BankAttempted=true;
                }
                if(TestSetup.Active.KeepGoing&&Object.Equals(testFrame["type"],"bank-keys-result")&&
                    Object.Equals(testFrame["operation"],finishOperation))TestSetup.Active.BankOutcome=testFrame["outcome"] as string;
                object testEvent;
                if (Object.Equals(testFrame["type"], "event") && testFrame.TryGetValue("event", out testEvent) &&
                    testEvent is Dictionary<string, object> && ((Dictionary<string, object>)testEvent).ContainsKey("step"))
                    TestSetup.Active.NoteStep(((Dictionary<string, object>)testEvent)["step"] as string);
            }
#endif
            web.CoreWebView2.PostWebMessageAsJson(encoded);
            if (prework != null) {
                var offer = prework.Observe(json.Deserialize<Dictionary<string, object>>(encoded));
                if (offer != null) web.CoreWebView2.PostWebMessageAsJson(json.Serialize(offer));
            }
        }
    }

    private void PollEvents()
    {
        if (!broker.HandoffStarted) return;
        try {
            var status = broker.LatestStatus();
            if (status != null && status != renderedStatus) {
                renderedStatus = status;
                if (!ControlJson.Enum(status["operation"], "claude", "doctor")) Send(status);
            }
            var heartbeat = broker.LatestHeartbeat();
            if (heartbeat != null && heartbeat != renderedHeartbeat) {
                renderedHeartbeat = heartbeat;
                Send(heartbeat);
            }
            string path = Path.Combine(root, "events.jsonl");
            if (!File.Exists(path)) return;
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
                if (stream.Length > 1048576 || stream.Length < offset) throw new InvalidDataException("EVENT_LIMIT");
                stream.Position = offset;
                for (int count = 0; count < 16384; count++) {
                    int value = stream.ReadByte();
                    if (value < 0) break;
                    if (value == 10) {
                        string line = ControlJson.Utf8.GetString(buffered.ToArray()).TrimEnd('\r');
                        var progress = json.Deserialize<Dictionary<string, object>>(line);
                        ValidateEvent(progress);
                        if (Object.Equals(progress["step"], "first-check-stop")) specificStopReason = "first-files-timeout";
                        sequence++;
                        buffered.Clear();
                        Send(new { type = "event", @event = progress });
                        break;
                    }
                    if (buffered.Count >= 16384) throw new InvalidDataException("EVENT_SIZE");
                    buffered.Add((byte)value);
                }
                offset = stream.Position;
            }
        } catch (Exception error) {
            Log(LogEvent.ProgressReadFailed);
            var stage = engineOutput == null ? null : engineOutput.Stage;
            attemptStop = SetupStop.ForRecovery(error is IOException || error is UnauthorizedAccessException ?
                "progress-io" : "progress-invalid", stage);
            Recover("control-lost");
        }
    }


    private async Task CaptureFixtures() {
        Directory.CreateDirectory(renderOutput);
        List<object> receipts=new List<object>();
        foreach(Size viewport in new Size[]{new Size(1280,800),new Size(1366,768),new Size(1920,1080),new Size(390,844)}) {
            MinimumSize=new Size(0,0);
            // Frameless screenshot window: size it through Windows directly. WinForms' own setter caps a
            // window at the screen size (hosted runners are 1024x768); MaximumSize (4096) still bounds it.
            if(!SetWindowPos(Handle,IntPtr.Zero,0,0,viewport.Width,viewport.Height,0x0004|0x0010))throw new InvalidOperationException("RENDER_RESIZE");
            if(ClientSize!=viewport)ClientSize=viewport;
            foreach(KeyValuePair<string,object> entry in (Dictionary<string,object>)flow["screens"]) {
                Dictionary<string,object> screen=(Dictionary<string,object>)entry.Value;
                IList completed=(IList)screen["previewCompleted"];
                int minutes=0;
                foreach(Dictionary<string,object> step in (IEnumerable)flow["steps"])
                    if(!completed.Contains(step["id"]))minutes+=Convert.ToInt32(step["estimateMinutes"]);
                renderId=Guid.NewGuid().ToString("N");renderStep=entry.Key;renderSequence=1;
                // Each catalogue screen is an independent fixture, with its real completion snapshot.
                Send(new {type="fixture-reset"});
                rendered=new TaskCompletionSource<string>();
                Send(new {type="event",@event=new {protocol=1,seq=1,id=renderId,phase=screen["phase"],step=entry.Key,
                    minutes=minutes>0?(object)minutes:null,state=screen["state"],message=screen["message"],completed=completed,actions=screen["actions"]}});
                Task winner=await Task.WhenAny(rendered.Task,Task.Delay(15000));
                if(winner!=rendered.Task)throw new InvalidDataException("RENDER_ACK_TIMEOUT");
                // Assert the actual viewport. OS scaling and desktop bounds must not silently change it.
                string facts=await web.CoreWebView2.ExecuteScriptAsync("JSON.stringify((()=>{const primary=document.querySelector('.primary[data-action]'),title=document.querySelector('#screen-title'),p=primary?primary.getBoundingClientRect():null,h=title?title.getBoundingClientRect():null;return {width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,minFont:Math.min(...Array.from(document.querySelectorAll('main *,header *,footer *,#phases *')).filter(e=>!e.children.length&&e.textContent.trim()&&e.getBoundingClientRect().width>0&&getComputedStyle(e).display!=='none').map(e=>parseFloat(getComputedStyle(e).fontSize))),actions:Array.from(document.querySelectorAll('[data-action]')).every(e=>e.getBoundingClientRect().height>=48),primaryBottom:p?p.bottom:null,primaryInViewport:innerHeight<768||!p||(p.top>=0&&p.bottom<=innerHeight),headlineInViewport:!!h&&h.top>=0&&h.bottom<=innerHeight};})())");
                Dictionary<string,object> metrics=json.Deserialize<Dictionary<string,object>>(json.Deserialize<string>(facts));
                if(Convert.ToInt32(metrics["width"])!=viewport.Width || Convert.ToInt32(metrics["height"])!=viewport.Height ||
                   Convert.ToBoolean(metrics["overflow"]) || Convert.ToDouble(metrics["minFont"])<16 || !Convert.ToBoolean(metrics["actions"]) ||
                   !Convert.ToBoolean(metrics["primaryInViewport"]) || !Convert.ToBoolean(metrics["headlineInViewport"]))
                    throw new InvalidDataException("RENDER_LAYOUT_INVALID");
                string filename=entry.Key+"-"+viewport.Width+"x"+viewport.Height+".png";
                using(FileStream stream=new FileStream(Path.Combine(renderOutput,filename),FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    await web.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,stream);
                receipts.Add(new {filename=filename,step=entry.Key,width=viewport.Width,height=viewport.Height,metrics=metrics});
            }
        }
        File.WriteAllText(Path.Combine(renderOutput,"render-receipt.json"),json.Serialize(new {schema=1,mode="webview2-capture-preview",version=flow["version"],engineStartAttempts=engineStartAttempts,textFallbackAttempts=textFallbackAttempts,count=receipts.Count,screens=receipts}),new UTF8Encoding(false));
    }
    private string Copy(string key) { return (string)((Dictionary<string,object>)flow["copy"])[key]; }
    private void ValidateEvent(Dictionary<string,object> ev) {
        if(ev.Count!=10)throw new InvalidDataException("EVENT_FIELDS");
        foreach(string key in new string[]{"protocol","seq","id","phase","step","minutes","state","message","completed","actions"})if(!ev.ContainsKey(key))throw new InvalidDataException("EVENT_FIELDS");
        if(Convert.ToInt32(ev["protocol"])!=1 || Convert.ToInt32(ev["seq"])!=sequence+1)throw new InvalidDataException("EVENT_SEQUENCE");
        string step=Convert.ToString(ev["step"]);
        Dictionary<string,object> screens=(Dictionary<string,object>)flow["screens"];
        if(!screens.ContainsKey(step))throw new InvalidDataException("EVENT_SCREEN");
        Dictionary<string,object> screen=(Dictionary<string,object>)screens[step];
        if(Convert.ToString(screen["support"])!="engine")throw new InvalidDataException("EVENT_UNPROVEN");
        foreach(string key in new string[]{"phase","state","message","actions"})
            if(json.Serialize(ev[key])!=json.Serialize(screen[key]))throw new InvalidDataException("EVENT_SCHEMA");
        object minutes=ev["minutes"];
        if(minutes!=null && (!(minutes is int) || (int)minutes<1 || (int)minutes>240))throw new InvalidDataException("EVENT_MINUTES");
        string id=Convert.ToString(ev["id"]);Guid parsed;if(!Guid.TryParseExact(id,"N",out parsed))throw new InvalidDataException("EVENT_ID");
        IEnumerable completed=(IEnumerable)ev["completed"];HashSet<string> seen=new HashSet<string>(StringComparer.Ordinal);
        foreach(object value in completed) {
            string name=Convert.ToString(value);bool known=false;
            foreach(Dictionary<string,object> item in (IEnumerable)flow["steps"])if(Convert.ToString(item["id"])==name)known=true;
            if(!known || !((IList)screen["allowedCompleted"]).Contains(name) || !seen.Add(name))throw new InvalidDataException("EVENT_COMPLETED");
        }
        if(!completedSeen.IsSubsetOf(seen))throw new InvalidDataException("EVENT_COMPLETED_REGRESSION");
        if(screen.ContainsKey("requiresAllCompleted") && (bool)screen["requiresAllCompleted"] && seen.Count!=((IList)flow["steps"]).Count)
            throw new InvalidDataException("EVENT_DONE_INCOMPLETE");
        completedSeen=seen;
    }
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct MinMaxInfo { public Point reserved, maxSize, maxPosition, minTrackSize, maxTrackSize; }
    protected override void WndProc(ref System.Windows.Forms.Message message) {
        base.WndProc(ref message);
        if(fixtureOnly && message.Msg==0x0024 && message.LParam!=IntPtr.Zero) {
            MinMaxInfo bounds=(MinMaxInfo)System.Runtime.InteropServices.Marshal.PtrToStructure(message.LParam,typeof(MinMaxInfo));
            bounds.maxTrackSize=new Point(4096,4096);bounds.maxSize=new Point(4096,4096);
            System.Runtime.InteropServices.Marshal.StructureToPtr(bounds,message.LParam,false);
        }
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            closed.Cancel();
            if (startup != null) startup.Dispose();
            if (poll != null) poll.Dispose();
            if (recoveryRetry != null) recoveryRetry.Dispose();
            if (broker != null) broker.Dispose();
            if (engine != null && !engine.HasExited) engine.RequestPause();
        }
        base.Dispose(disposing);
    }
}

internal sealed class NativeFolderPanel : FlowLayoutPanel
{
    private readonly TreeView tree = new TreeView();
    private readonly Label status;
    private readonly Action<FolderSelection> complete;
    private readonly long revision;
    private readonly string[] serviceRoots;
    private TreeNode explicitRoot;

    internal NativeFolderPanel(Action<FolderSelection> complete, long revision, string[] serviceRoots, string service)
    {
        this.complete = complete; this.revision = revision;
        this.serviceRoots = serviceRoots;
        Dock = DockStyle.Fill; FlowDirection = FlowDirection.TopDown; AutoScroll = true; WrapContents = false;
        Padding = new Padding(24); BackColor = SystemColors.Window; ForeColor = SystemColors.WindowText;
        NativeRecovery.AddLabel(this, "Your turn", 16, true);
        NativeRecovery.AddLabel(this, "Choose one folder", 26, true);
        NativeRecovery.AddLabel(this, serviceRoots == null ?
            "Choose a folder inside Documents, or browse this PC. Setup will include its subfolders when you confirm." :
            "Choose " + ServiceName(service) + " or a folder inside it. Setup will include its subfolders when you confirm.", 16, false);
        if (service == "onedrive" && serviceRoots == null)
            NativeRecovery.AddLabel(this, "OneDrive is not signed in here. Choose a folder on this computer.", 16, false);
        tree.AccessibleName = "Folders";
        tree.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14);
        tree.HideSelection = false;
        tree.BeforeExpand += Expand;
        // Focus can highlight the first node without an owner choice.
        tree.AfterSelect += (s, e) => {
            explicitRoot = e.Action == TreeViewAction.ByKeyboard && e.Node.Parent == null ? e.Node : null;
        };
        tree.NodeMouseClick += (s, e) => {
            if (e.Button == MouseButtons.Left && e.Node.Bounds.Contains(e.Location))
                explicitRoot = e.Node.Parent == null ? e.Node : null;
        };
        tree.KeyDown += (s, e) => {
            if (e.KeyCode == Keys.Space || e.KeyCode == Keys.Enter) explicitRoot = tree.SelectedNode;
        };
        if (serviceRoots == null) {
            foreach (var drive in DriveInfo.GetDrives()) {
                if (drive.DriveType == DriveType.Fixed || drive.DriveType == DriveType.Removable)
                    tree.Nodes.Add(Node(drive.Name, drive.Name));
            }
        } else {
            for (int index = 0; index < serviceRoots.Length; index++) {
                string label = ServiceName(service);
                if (serviceRoots.Length > 1) label += " folder " + (index + 1);
                tree.Nodes.Add(Node(label, serviceRoots[index]));
            }
        }
        SizeChanged += delegate { tree.Size = new Size(Math.Max(230, ClientSize.Width - 72), Math.Max(140, ClientSize.Height - 330)); };
        tree.Size = new Size(290, 180);
        Controls.Add(tree);
        var actions = new FlowLayoutPanel { AutoSize = true };
        var select = NativeRecovery.Button("Use this folder");
        var cancel = NativeRecovery.Button("Back to Setup");
        select.Font = cancel.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 12);
        select.Padding = cancel.Padding = new Padding(9, 4, 9, 4);
        if (!SystemInformation.HighContrast) {
            select.FlatStyle = cancel.FlatStyle = FlatStyle.Flat;
            select.BackColor = cancel.ForeColor = Color.FromArgb(37,99,235);
            select.ForeColor = cancel.BackColor = Color.White;
        }
        select.Click += SelectFolder;
        cancel.Click += delegate { Finish(null); };
        actions.Controls.Add(select); actions.Controls.Add(cancel); Controls.Add(actions);
        status = NativeRecovery.AddLabel(this, "", 14, false);
    }

    internal void OpenRoot(string shortcut = null)
    {
        if (serviceRoots != null && tree.Nodes.Count == 1) tree.Nodes[0].Expand();
        if (serviceRoots == null) {
            // Shortcuts only. SelectFolder still validates every choice and returns an opaque selection.
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (!String.IsNullOrEmpty(profile)) AddShortcut("Downloads", Path.Combine(profile, "Downloads"));
            AddShortcut("Desktop", Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
            string path = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
            if (!String.IsNullOrEmpty(path) && FolderSelection.IsDirectoryPath(path)) {
                var documents = Node("Documents", path);
                tree.Nodes.Insert(0, documents);
                if (shortcut == null || shortcut == "Documents") {
                    tree.SelectedNode = documents;
                    documents.Expand();
                    return;
                }
            }
            if (shortcut == null) return;
            foreach (TreeNode root in tree.Nodes) {
                if (root.Text != shortcut) continue;
                tree.SelectedNode = root;
                root.Expand();
                root.EnsureVisible();
                return;
            }
            status.Text = shortcut + " is unavailable here. Browse this PC to choose another folder.";
        }
    }

    private void AddShortcut(string label, string path)
    {
        if (String.IsNullOrEmpty(path)) return;
        // Only add shortcuts on drives the local picker already offers.
        foreach (TreeNode root in tree.Nodes) {
            if (String.Equals(root.Tag as string, Path.GetPathRoot(path), StringComparison.OrdinalIgnoreCase)) {
                if (FolderSelection.IsDirectoryPath(path)) tree.Nodes.Insert(0, Node(label, path));
                return;
            }
        }
    }

    internal void Reopen(FolderSelection previous)
    {
        // The full path is shown only in the native picker.
        var current = Node(previous.Path, previous.Path);
        tree.Nodes.Insert(0, current);
        tree.SelectedNode = current;
    }

    private static string ServiceName(string service)
    {
        switch (service) {
            case "google-drive": return "Google Drive";
            case "dropbox": return "Dropbox";
            case "onedrive": return "OneDrive";
            case "box": return "Box";
            default: throw new InvalidDataException("CONTROL_FOLDER");
        }
    }

    private static TreeNode Node(string name, string path)
    {
        var node = new TreeNode(name) { Tag = path };
        node.Nodes.Add(new TreeNode());
        return node;
    }
    private async void Expand(object sender, TreeViewCancelEventArgs args)
    {
        TreeNode node = args.Node;
        if (node.Nodes.Count != 1 || node.Nodes[0].Tag != null) return;
        node.Nodes.Clear();
        var loading = new TreeNode("Opening folders") { Tag = false };
        node.Nodes.Add(loading);
        try {
            var entries = await Task.Run(() => {
                var children = new List<DirectoryInfo>();
                if (!FolderSelection.IsDirectoryPath((string)node.Tag)) throw new IOException("FOLDER_UNAVAILABLE");
                foreach (var child in new DirectoryInfo((string)node.Tag).EnumerateDirectories()) {
                    if (children.Count == 256) throw new IOException("FOLDER_LIST_LIMIT");
                    if ((child.Attributes & FileAttributes.ReparsePoint) == 0 || FolderSelection.IsDirectoryPath(child.FullName))
                        children.Add(child);
                }
                return children;
            });
            if (IsDisposed) return;
            node.Nodes.Clear();
            foreach (var child in entries) node.Nodes.Add(Node(child.Name, child.FullName));
        } catch {
            if (!IsDisposed) {
                node.Nodes.Clear();
                status.Text = "This folder could not be opened here. Choose another folder.";
            }
        }
    }
    private async void SelectFolder(object sender, EventArgs args)
    {
        var selected = tree.SelectedNode;
        if (selected == null || !(selected.Tag is string)) { status.Text = "Choose a folder first."; return; }
        bool rootPick = serviceRoots != null && selected.Parent == null;
        if (rootPick && selected != explicitRoot) { status.Text = "Select the folder name first."; return; }
        string path = (string)selected.Tag;
        Enabled = false;
        try {
            var folder = await Task.Run(() => {
                if (serviceRoots != null) path = rootPick ? SyncFolders.SelectRoot(path, serviceRoots) :
                    SyncFolders.SelectChild(path, serviceRoots);
                return FolderSelection.Select(path, revision);
            });
            if (!IsDisposed) Finish(folder);
        } catch {
            if (!IsDisposed) {
                Enabled = true;
                status.Text = "We couldn't read that folder. Choose another one you can open.";
            }
        }
    }
    private void Finish(FolderSelection selection)
    {
        complete(selection);
        Dispose();
    }
}

internal sealed class WebViewProviderWindow : IProviderWindow, IProviderControls
{
    private readonly Form host;
    private readonly string root;
    private readonly Action<Action> dispatch;
    private Panel surface;
    private SetupForeground foreground;
    private Uri browserUri;
    private readonly Func<Uri, bool> browserLauncher;
    private readonly BrowserDispatch browserDispatch;
    private ProviderCapability browserCapability;
    internal Action<string, string> BrowserState;
    internal Action Cancel;

    internal WebViewProviderWindow(Form host, string root, Action<Action> dispatch, Func<Uri, bool> browserLauncher = null) {
        this.host = host; this.root = root; this.dispatch = dispatch;
        this.browserLauncher = browserLauncher;
        browserDispatch = new BrowserDispatch(OpenBrowser);
    }
    public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken cancellation)
    {
        var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        dispatch(async () => {
            try {
                cancellation.ThrowIfCancellationRequested();
                foreground = SetupForeground.ForWindow(host);
#if SETUP_TEST
                if(TestSetup.Active!=null&&TestSetup.Active.Continuation&&capability.View=="passkey"&&
                    uri!=null&&Allowed(uri.AbsoluteUri,capability)) {
                    await TestSetup.Active.Journey.OpenEnrollment(host,root,uri);
                    done.TrySetResult(true);return;
                }
#endif
                browserUri = capability.Mode == "browser" ? uri : null;
                browserCapability = capability;
                if (capability.Mode == "browser" && capability.View == "cloudflare" && uri == null) {
                    // Wrangler opens its browser after this acknowledgement; the trusted
                    // WebView already owns the Cloudflare wait page and cancellation controls.
                    done.TrySetResult(true);
                    return;
                }
                if (capability.Mode == "browser" && uri != null) {
                    // Keep the trusted WebView waiting screen and its live status visible.
                    // If launching fails, Copy link and Open browser again remain available.
                    var opening = OpenBrowserAsync();
                    // The validated link is ready. Do not make product verification
                    // wait for ShellExecute or a new browser's first-run window.
                    done.TrySetResult(true);
                    if (await opening) {
                        done.TrySetResult(true);
                        return;
                    }
                }
                cancellation.ThrowIfCancellationRequested();
                if (browserCapability != capability) { done.TrySetCanceled(); return; }
                if (capability.Mode == "browser" && uri != null) {
                    // The trusted page now owns the live Copy link fallback.
                    // Keep native recovery for hosts without that page receiver.
                    if (BrowserState != null) return;
                    var browserPage = RecoveryPage.For("browser-dispatch-failed");
                    if (capability.Provider == "google") browserPage.Saved += " If Google blocks access, cancel sign-in and ask your Workspace administrator to review the app.";
                    if (capability.View == "plan") browserPage.Saved += " Selected account: " + capability.AccountLabel + ". Check the same account and the paid plan plan in your browser; a website plan is separate.";
                    var recovery = new RecoveryPagePanel(browserPage);
                    surface = recovery;
                    recovery.Primary.Name = "ProviderReopen";
                    recovery.Secondary.Name = "ProviderCopyLink";
                    recovery.Primary.Click += delegate {
                        recovery.Instruction.Text = Control("reopen") ?
                            "Finish this step in your browser, then return to Setup. Opening the browser does not verify sign-in." :
                            "Setup could not open your browser. Copy the sign-in link and paste it into a browser on this PC.";
                        recovery.PerformLayout();
                    };
                    recovery.Secondary.LinkClicked += delegate {
                        recovery.Instruction.Text = Control("copy-link") ?
                            "Link copied. Paste it into a browser on this PC. Keep Setup open." :
                            "Setup could not copy the link. Try opening the sign-in page again.";
                        recovery.PerformLayout();
                    };
                    // Retain the existing cancellation action as a quiet top-right affordance.
                    var cancel = new LinkLabel { Text = "Cancel sign-in", Name = "ProviderCancel", AutoSize = true,
                        Anchor = AnchorStyles.Top | AnchorStyles.Right, LinkColor = RecoveryPagePanel.Muted };
                    cancel.LinkClicked += delegate { if (Cancel != null) Cancel(); };
                    recovery.Controls.Add(cancel);
                    recovery.Layout += delegate { cancel.Location = new Point(recovery.ClientSize.Width - cancel.Width - 24, 110); };
                    host.Controls.Add(surface);
                    surface.BringToFront();
                } else {
                    surface = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 3, ColumnCount = 1 };
                    var providerPanel = (TableLayoutPanel)surface;
                    providerPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
                    providerPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
                    providerPanel.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
                    var title = new Label { Text = uri == null ?
                        "Finish signing in and choose Allow in Cloudflare. Setup will check which accounts are available. If you closed the browser, cancel sign-in to try again." :
                        "Complete this provider step here. Setup will check the result.", AutoSize = true, Padding = new Padding(8) };
                    title.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 16);
                    surface.SizeChanged += delegate { title.MaximumSize = new Size(Math.Max(160, surface.ClientSize.Width - 32), 0); };
                    title.MaximumSize = new Size(Math.Max(160, host.ClientSize.Width - 32), 0);
                    var cancel = NativeRecovery.Button(uri == null ? "Cancel sign-in" : "Cancel and return to Setup");
                    cancel.Click += delegate { if (Cancel != null) Cancel(); };
                    if (capability.Provider == "google") title.Text += " If Google says access is blocked or administrator approval is needed, choose Cancel and return to Setup. Your Workspace administrator can review the app with your installer.";
                    if (capability.View == "plan") title.Text += " Selected account: " + capability.AccountLabel + ". Check that the browser shows this same account and the paid plan for it; a website plan is separate.";
                    providerPanel.Controls.Add(title, 0, 0); providerPanel.Controls.Add(cancel, 0, 1);
                    host.Controls.Add(surface); surface.BringToFront();
                    if (uri == null) { done.TrySetResult(true); return; }
                    var view = new WebView2 { Dock = DockStyle.Fill };
                    providerPanel.Controls.Add(view, 0, 2);
                    var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "provider-profile", Guid.NewGuid().ToString("N")));
                    cancellation.ThrowIfCancellationRequested();
                    var options = environment.CreateCoreWebView2ControllerOptions();
                    options.IsInPrivateModeEnabled = true;
                    await view.EnsureCoreWebView2Async(environment, options);
                    cancellation.ThrowIfCancellationRequested();
                    var core = view.CoreWebView2;
                    VisualHost.LockDown(core, false);
                    core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs args) {
                        if (!Allowed(args.Uri, capability)) args.Cancel = true;
                    };
                    core.FrameNavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs args) {
                        if (!Allowed(args.Uri, capability)) args.Cancel = true;
                    };
#if SETUP_TEST
                    core.ProcessFailed += delegate { if (TestSetup.Active != null) TestSetup.Active.EngineDiagnostics.NoteProcessFailed(); };
#endif
                    core.ProcessFailed += delegate { if (Cancel != null) Cancel(); };
                    core.Navigate(uri.AbsoluteUri);
                }
                done.TrySetResult(true);
            } catch (Exception) { done.TrySetException(new IOException("PROVIDER_OPEN_FAILED")); }
        });
        return AwaitOpen(done, cancellation);
    }
    private async Task<bool> OpenBrowserAsync()
    {
        Uri target = browserUri;
        var capability = browserCapability;
        if (target == null || capability == null) return false;
        if (browserDispatch.IsPending) return false;
        if (BrowserState != null) BrowserState(capability.Operation, "opening");
        bool opened = await browserDispatch.OpenAsync(target);
        if (browserCapability == capability && browserUri == target && BrowserState != null)
            BrowserState(capability.Operation, opened ? "dispatched" : "failed");
        return opened;
    }
    private async void ReopenBrowser()
    {
        try { await OpenBrowserAsync(); } catch { /* Original manual fallback remains available. */ }
    }
    private bool OpenBrowser(Uri target)
    {
        try {
            if (target == null) return false;
            if (browserLauncher != null) return browserLauncher(target);
            using (var browser = Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true })) { }
            return true;
        } catch { return false; }
    }
    public bool Control(string action)
    {
        if (browserUri == null) return false;
        if (action == "reopen") {
            if (browserDispatch.IsPending) return false;
            ReopenBrowser();
            return true;
        }
        if (action == "copy-link") {
            try { Clipboard.SetText(browserUri.AbsoluteUri); return true; }
            catch { return false; }
        }
        return false;
    }
    private static async Task AwaitOpen(TaskCompletionSource<bool> done, CancellationToken cancellation)
    {
        using (cancellation.Register(() => done.TrySetCanceled())) await done.Task.ConfigureAwait(false);
    }
    private static bool Allowed(string value, ProviderCapability capability)
    {
        Uri uri;
        return Uri.TryCreate(value, UriKind.Absolute, out uri) && ProviderSurface.ValidHttps(uri) &&
            capability.NavigationOrigins.Contains(uri.GetLeftPart(UriPartial.Authority));
    }
    public void Finish(bool verified)
    {
        dispatch(() => {
            if (surface != null) surface.Dispose();
            surface = null;
            browserUri = null;
            browserCapability = null;
            if (verified && foreground != null) foreground.AfterVerified();
            foreground = null;
        });
    }
}


// Local results never come from the site. It supplies display text only.
internal static class SetupEvidence
{
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackagesByPackageFamily(string family, ref uint count, IntPtr names, ref uint length, IntPtr buffer);

    internal static bool DesktopInstalled()
    {
        try {
            uint count = 0, length = 0;
            // Current user's registered MSIX. A sizing call returns ERROR_INSUFFICIENT_BUFFER.
            if (GetPackagesByPackageFamily("Claude_pzs8sxrjxfjjc", ref count, IntPtr.Zero, ref length, IntPtr.Zero) == 122 && count > 0)
                return true;
        } catch (EntryPointNotFoundException) { }
        return DesktopFiles(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles));
    }

    internal static bool DesktopFiles(string local, string programs)
    {
        // Never count CLI shims in PATH, .local\bin or an npm install.
        try {
            if (!String.IsNullOrEmpty(programs) && File.Exists(Path.Combine(programs, @"Claude\Claude.exe"))) return true;
            if (String.IsNullOrEmpty(local)) return false;
            if (File.Exists(Path.Combine(local, @"Programs\Claude\Claude.exe"))) return true;
            string legacy = Path.Combine(local, "AnthropicClaude");
            if (File.Exists(Path.Combine(legacy, "Claude.exe"))) return true;
            if (Directory.Exists(legacy))
                foreach (var dir in Directory.GetDirectories(legacy, "app-*"))
                    if (File.Exists(Path.Combine(dir, "Claude.exe"))) return true;
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
        return false;
    }

    internal static string Publisher(string imagePath)
    {
        // Same Authenticode status and exact publisher as the Windows release workflow.
        try {
            var info = new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
                Arguments = "-NoLogo -NoProfile -NonInteractive -Command \"" +
                    "$ErrorActionPreference='Stop'; $s=Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:FB_SETUP_IMAGE; " +
                    "if ($s.Status -eq 'NotSigned') {exit 20}; " +
                    "if ($s.Status -eq 'Valid' -and $s.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -ceq 'Financial Brain LLC') {exit 21}; exit 22\"",
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Environment.SystemDirectory
            };
            info.EnvironmentVariables["FB_SETUP_IMAGE"] = imagePath;
            info.EnvironmentVariables["PSModulePath"] = Path.Combine(Path.GetDirectoryName(info.FileName), "Modules");
            using (var process = Process.Start(info)) {
                if (!process.WaitForExit(12000)) process.Kill();
                else if (process.ExitCode == 21) return "valid";
                else if (process.ExitCode == 20) return "unsigned";
            }
        } catch (Exception) { }
        return "unverified";
    }

    internal static string Fetch()
    {
        try {
            var request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create("https://financialbrain.ai/trust-status.json");
            request.AllowAutoRedirect = false;
            request.Timeout = request.ReadWriteTimeout = 4000;
            request.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.NoCacheNoStore);
            using (var deadline = new System.Threading.Timer(_ => request.Abort(), null, 5000, Timeout.Infinite))
            using (var response = (System.Net.HttpWebResponse)request.GetResponse()) {
                if (response.StatusCode != System.Net.HttpStatusCode.OK || response.ContentLength > 16384) return null;
                using (var input = response.GetResponseStream()) {
                    byte[] bytes = new byte[16385];
                    int total = 0, n;
                    while ((n = input.Read(bytes, total, bytes.Length - total)) > 0) {
                        total += n;
                        if (total > 16384) return null;
                    }
                    return ControlJson.Utf8.GetString(bytes, 0, total);
                }
            }
        } catch (Exception) { return null; }
    }
}
