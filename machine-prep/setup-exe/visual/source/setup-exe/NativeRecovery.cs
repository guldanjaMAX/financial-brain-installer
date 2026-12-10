using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

// Thread-scoped request, released after the engine drains. Never changes the user's power settings.
internal sealed class SetupAwake : IDisposable
{
    private readonly Func<uint, uint> set;
    private readonly uint previous;
    private bool held;
    internal SetupAwake(Func<uint, uint> set)
    {
        this.set = set;
        previous = set(0x80000001u); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED; the display may turn off.
        held = previous != 0;
    }
    internal static SetupAwake ForCurrentThread() { return new SetupAwake(SetThreadExecutionState); }
    public void Dispose()
    {
        if (!held) return;
        held = false;
        set(previous);
    }
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint flags);
}

internal sealed class HostOwnership
{
    private readonly object gate = new object();
    private bool ready, started, recovering, active;
    internal bool Ready()
    {
        lock (gate) {
            if (ready || recovering) return false;
            ready = true;
            return true;
        }
    }
    internal bool TryStart(bool reviewed, bool preflight)
    {
        lock (gate) {
            if (!ready || started || recovering || !reviewed || !preflight) return false;
            active = started = true;
            return true;
        }
    }
    internal bool TryRestart()
    {
        lock (gate) {
            if (!started || active || recovering) return false;
            return active = true;
        }
    }
    internal bool Active { get { lock (gate) return active; } }
    internal bool Recover()
    {
        lock (gate) {
            if (recovering) return false;
            recovering = true;
            return true;
        }
    }
    internal bool AllowClose()
    {
        lock (gate) {
            if (!active) return true;
            recovering = true;
            return false;
        }
    }
    internal void Exited() { lock (gate) active = false; }
}

internal sealed class NativeHelpAction
{
    private readonly SetupHelp sender;
    private readonly string build, stage, reason, checkpoint;
    private readonly string[] launcherLog;
    private readonly int? engineExitCode;
    private readonly string[] engineOutput;
    private readonly SetupStop stop;
    private readonly bool noteStorageFailed;
    private HelpEnvelope last;
    internal string CopyText { get { return last == null ? "" : last.CopyText; } }
    internal NativeHelpAction(SetupHelp sender, string build, string stage, string reason, string checkpoint,
        string[] launcherLog = null, int? engineExitCode = null, string[] engineOutput = null,
        SetupStop stop = null, bool noteStorageFailed = false)
    {
        this.sender = sender; this.build = build; this.stage = stage; this.reason = reason; this.checkpoint = checkpoint;
        this.launcherLog = launcherLog;
        this.engineExitCode = engineExitCode;
        this.engineOutput = engineOutput;
        this.stop = stop; this.noteStorageFailed = noteStorageFailed;
    }
    internal string Draft()
    {
        if (last == null)
            last = new HelpEnvelope(Guid.NewGuid().ToString("N"), "", build, stage, reason, checkpoint, 1,
                launcherLog, engineExitCode, engineOutput, stop, noteStorageFailed);
        return last.CopyText;
    }
    internal Task<DeliveryReceipt> SendAsync(string replyTo, CancellationToken cancellation)
    {
        if (cancellation.IsCancellationRequested) return Task.FromResult(new DeliveryReceipt(null, "cancelled"));
        replyTo = (replyTo ?? "").Trim();
        if (last == null || last.ReplyTo != replyTo)
            last = new HelpEnvelope(last != null && last.ReplyTo == "" ? last.RequestId : Guid.NewGuid().ToString("N"),
                replyTo, build, stage, reason, checkpoint, 1, launcherLog, engineExitCode, engineOutput, stop, noteStorageFailed);
        return sender.SendAsync(last, cancellation);
    }
    internal static Task<DeliveryReceipt> SendAsync(SetupHelp sender, HelpEnvelope note, CancellationToken cancellation)
    {
        return sender.SendAsync(note, cancellation);
    }
}

// Display only. The kit still verifies all packages, state and identity before resuming.
internal static class NativeSetupProgress
{
    private const string Completed = "This stage returned exit zero; live acceptance is separate.";
    internal static string Read(string local)
    {
        if (String.IsNullOrEmpty(local)) return "incompatible";
        try {
            string client = Path.Combine(local, "FinancialBrainClient");
            if (!Present(client, true)) return "fresh";
            string run = Path.Combine(client, "0436");
            if (!Present(run, true)) return "fresh";
            bool prepared = Marker(run, "START-READY.txt", "Preparation completed; this is not setup or release acceptance.");
            bool owned = Marker(run, "SETUP-OWNED.txt", "Financial Brain Setup 0.4.36");
            if (!prepared && !owned) return "incompatible";
            bool created = Marker(run, "CREATE-DONE.txt", Completed);
            if (!created && Present(Path.Combine(run, "CREATE-STARTED.json"), false)) return "incomplete-remote-write";
            bool stageTwo = Marker(run, "NUMBER-2-DONE.txt", Completed);
            bool google = Marker(run, "GOOGLE-CONNECTED.txt", Completed);
            bool claude = Marker(run, "CLAUDE-CONNECTED.txt", Completed);
            if ((!prepared && (created || stageTwo)) || (!stageTwo && (google || claude))) return "incompatible";
            return stageTwo && google && claude ? "finished" : "safe-continuation";
        } catch (InvalidDataException) { return "incompatible"; }
        catch (IOException) { return "incompatible"; }
        catch (UnauthorizedAccessException) { return "incompatible"; }
        catch (System.Security.SecurityException) { return "incompatible"; }
    }

    // Display only. Missing smoke, connections and answer proof stay unfinished;
    // the engine independently revalidates all prerequisites before any action.
    internal static string[] CompletedSteps(string local)
    {
        try {
            string checkpoint = Read(local);
            if (checkpoint != "safe-continuation" && checkpoint != "finished") return new string[0];
            string run = Path.Combine(local, "FinancialBrainClient", "0436");
            var completed = new System.Collections.Generic.List<string>();
            if (!Marker(run, "START-READY.txt", "Preparation completed; this is not setup or release acceptance."))
                return new string[0];
            completed.Add("tools"); completed.Add("kit");
            if (Marker(run, "CREATE-DONE.txt", Completed) && Marker(run, "NUMBER-2-DONE.txt", Completed)) {
                if (Marker(run, "SMOKE-DONE.txt", Completed)) completed.Add("create");
                if (Marker(run, "GOOGLE-CONNECTED.txt", Completed)) completed.Add("google");
                if (Marker(run, "CLAUDE-CONNECTED.txt", Completed)) completed.Add("claude");
            }
            return completed.ToArray();
        } catch (InvalidDataException) { return new string[0]; }
        catch (IOException) { return new string[0]; }
        catch (UnauthorizedAccessException) { return new string[0]; }
        catch (System.Security.SecurityException) { return new string[0]; }
    }

    private static bool Present(string path, bool directory)
    {
        FileAttributes attributes;
        try { attributes = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        if ((attributes & FileAttributes.ReparsePoint) != 0 || ((attributes & FileAttributes.Directory) != 0) != directory)
            throw new InvalidDataException("SETUP_CHECKPOINT_PATH");
        return true;
    }

    private static bool Marker(string root, string name, string expected)
    {
        string path = Path.Combine(root, name);
        if (!Present(path, false)) return false;
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var reader = new StreamReader(stream)) {
            if (stream.Length > 256 || reader.ReadToEnd() != expected)
                throw new InvalidDataException("SETUP_CHECKPOINT_MARKER");
        }
        return true;
    }

    internal static string Summary(string checkpoint)
    {
        switch (checkpoint) {
            case "fresh": return "No setup progress has been saved yet.";
            case "safe-continuation": return "Setup found saved progress and will check it before continuing.";
            case "finished": return "Setup found saved completion records and will check them before continuing.";
            case "incomplete-remote-write": return "Setup found an unfinished creation step and will check it before continuing.";
            default: return "Setup could not verify the saved files.";
        }
    }
}

// Presentation only: no engine dispatch, network probing, saved-state mutation or consent decision.
internal sealed class RecoveryPage
{
    internal string Key, Eyebrow, Headline, Body, Saved, Primary, Link, ItRequest;
    internal int Phase;
    internal bool Waiting;
    internal static RecoveryPage For(string reason, SetupStop stop = null, string checkpoint = "unknown", bool storageFailed = false)
    {
        string check = stop == null ? "" : stop.Check;
        var page = new RecoveryPage { Key = "unexpected", Eyebrow = "PAUSED", Phase = 1,
            Headline = "Something didn't go as planned", Body = "Setup paused. Try again, or review a help note with the team.",
            Primary = "Try again", Link = "Send help note to the team" };
        // Only typed checks/reasons select a page. Never classify raw terminal output or a path.
        if (stop != null && stop.IsStorageStop) {
            page.Key = stop.Check; page.Phase = 0; page.Eyebrow = stop.IsFolderBlocked ? "WINDOWS FOLDER PROTECTION" : check == "npm-cache-blocked" ? "YOUR IT TEAM CAN HELP" : "A LITTLE MORE SPACE";
            page.Headline = stop.StorageHeadline; page.Body = stop.StorageAdvice;
            page.ItRequest = stop.StorageItRequest; page.Link = "Get help";
        } else if (stop != null && stop.IsToolBlocked) {
            page.Key = "tool-blocked"; page.Phase = 0; page.Eyebrow = "YOUR IT TEAM CAN HELP";
            page.Headline = "Windows blocked " + stop.ToolName;
            page.Body = "Windows denied Setup permission to start this required tool. " + stop.ToolFacts +
                " Choose Copy request for IT and send it to your IT team. Choose Try again after IT restores permission.";
            page.ItRequest = stop.ItRequest; page.Link = "Get help";
        } else if (check == "powershell-policy") {
            page.Key = check; page.Phase = 0; page.Eyebrow = "YOUR IT TEAM CAN HELP";
            page.Headline = "PowerShell execution policy blocked Setup";
            page.Body = "Windows PowerShell could not run a required Setup script. Ask IT to review the execution policy for this PC. Choose Try again after IT makes a change.";
            page.ItRequest = "Please review the Windows PowerShell execution policy for Financial Brain Setup. " +
                "Tool: Windows PowerShell. Publisher: Microsoft. Path: " + SetupStop.PowerShellPath +
                ". Please provide an approved way to run the required Setup scripts.";
            page.Link = "Get help";
        } else if (SetupFacts.Is(check, "cloudflare-port-in-use", "cloudflare-port-unavailable")) {
            page.Key = check; page.Eyebrow = "CLOUDFLARE SIGN-IN";
            page.Headline = check == "cloudflare-port-in-use" ? "Port 8976 is already in use" : "Setup could not open port 8976";
            page.Body = "Cloudflare sign-in needs this port on your PC. " +
                (stop.CallbackOwner == null ? "" : "Port 8976 is in use by " + stop.CallbackOwner + ". ") +
                (check == "cloudflare-port-in-use" ? "Close the app using it or ask IT for help, then choose Try again." :
                    "Ask IT to check access to the port, then choose Try again.");
            page.Link = "Get help";
        } else if (check == "kit-folder") {
            page.Key = "kit-folder"; page.Phase = 0; page.Eyebrow = "SETUP FILES";
            page.Headline = "Setup could not prepare its local files";
            page.Body = "Ask your installer to check the local app-data folder and verified setup package, then choose Try again. Your Documents files were kept.";
            page.Link = "Get help";
        } else if (reason == "proxy-auth" || check == "proxy-auth") {
            page.Key = "proxy-auth"; page.Phase = 0; page.Eyebrow = "YOUR OFFICE NETWORK";
            page.Headline = "Your proxy asks for sign-in";
            page.Body = "The network proxy requires sign-in (HTTP 407). Node, npm and Claude cannot use Windows integrated proxy sign-in (NTLM/Kerberos). " +
                "Ask IT for an approved route without that requirement. Reopen Setup after IT changes the route. Do not share a password with Setup.";
            page.ItRequest = "Financial Brain Setup needs an approved proxy route for Node, npm and Claude without interactive proxy sign-in (HTTP 407). " +
                "Please review the Windows proxy configuration for this PC.";
            page.Link = "Get help";
        } else if (reason == "proxy-settings" || reason == "proxy-auto" ||
            check == "proxy-settings" || check == "proxy-auto") {
            page.Key = "proxy"; page.Phase = 0; page.Eyebrow = "YOUR OFFICE NETWORK";
            page.Headline = "Your network needs an IT check";
            page.Body = reason == "proxy-auto" || check == "proxy-auto" ?
                "Windows uses automatic proxy routing (PAC or WPAD). Setup cannot pass those rules safely to Node. Ask IT for explicit HTTP and HTTPS proxy addresses and an explicit host bypass list. Close and reopen Setup after the change." :
                "Ask IT to check the Windows HTTP and HTTPS proxy addresses and host bypass list, and the reviewed Node 24 runtime. Setup cannot export <local>, CIDR or complex wildcard bypass rules safely. Close and reopen Setup after IT makes a change.";
            page.Primary = "Try again"; page.Link = "Get help";
        } else if (reason == "owner-paused") {
            page.Key = "owner-paused"; page.Eyebrow = "PAUSED";
            page.Headline = "Setup is paused";
            page.Body = "You paused Setup. Continue when you are ready.";
            page.Primary = "Continue setup"; page.Link = "Get help";
        } else if (reason == "tools-timeout" || check == "tools-timeout") {
            page.Key = "tools"; page.Phase = 0; page.Eyebrow = "TAKING A LITTLE LONGER";
            page.Headline = "This step is taking longer than usual";
            page.Body = "Checking setup tools took longer than 10 minutes per attempt. Try again to check saved progress.";
            page.Link = "Get help";
        } else if (reason == "installed-brain" || check == "installed-brain" ||
            reason == "installed-manifest-missing" || reason == "installed-manifest-unsafe" || reason == "previous-brain" ||
            check == "installed-manifest-missing" || check == "installed-manifest-unsafe") {
            page.Key = "older"; page.Phase = 0; page.Eyebrow = "ONE QUICK THING";
            page.Headline = "We found an older setup on this computer";
            page.Body = NativeRecovery.Instruction("installed-brain");
            // The typed stop means the guard blocked. A successful first-install
            // set-aside logs once and continues; it does not reach this page.
            page.Primary = "Try again"; page.Link = "Get help";
        } else if (reason == "browser-dispatch-failed" || check == "browser-dispatch") {
            page.Key = "browser"; page.Eyebrow = "YOUR TURN"; page.Headline = "Your browser didn't open";
            page.Body = "Setup tried to open the sign-in page in your browser, but it didn't appear.";
            page.Primary = "Open sign-in page"; page.Link = "Copy sign-in link";
        } else if (reason == "network" || reason == "offline" || check == "network") {
            page.Key = "network"; page.Phase = 2; page.Eyebrow = "WAITING FOR YOUR CONNECTION";
            page.Headline = "You're offline for a moment";
            page.Body = "Check your internet connection and keep Setup open.";
            page.Primary = ""; page.Link = ""; page.Waiting = true;
        } else if (reason == "setup-interrupted" || reason == "reopen" || check == "setup-interrupted") {
            page.Key = "welcome"; page.Eyebrow = "WELCOME BACK"; page.Headline = "Let's pick up where you left off";
            page.Body = "Setup was interrupted. We'll check where to continue before starting again.";
            page.Primary = "Continue setup"; page.Link = "Get help";
        }
        if (stop != null) {
            if (SetupFacts.Is(stop.Step, "welcome", "prepare", "tools")) page.Phase = 0;
            else if (SetupFacts.Is(stop.Step, "first-files", "first-answer", "finish", "sources")) page.Phase = 2;
        }
        page.Saved = NativeSetupProgress.Summary(checkpoint);
        if (page.Key == "older") page.Saved = "Get help to review the previous setup record before continuing.";
        if (page.Key == "browser") page.Saved = "Try opening the page again, or copy the sign-in link into a browser on this PC. Setup still checks sign-in before continuing.";
        if (page.Key == "network") page.Saved += " Setup will check completed steps before continuing.";
        if (storageFailed) page.Saved = "Setup could not save its recovery note. Saved progress must be checked before continuing.";
        return page;
    }
}

// All dimensions are logical pixels, including Segoe UI pixel sizes (30 px headline).
// The same panel is used with and without WebView2. Real controls retain keyboard/UIA support.
internal sealed class RecoveryPagePanel : Panel
{
    internal static readonly Color Accent = Color.FromArgb(34, 86, 216), Ink = Color.FromArgb(23, 33, 59),
        Muted = Color.FromArgb(102, 112, 133), Line = Color.FromArgb(219, 228, 240), Soft = Color.FromArgb(245, 248, 253);
    internal readonly RecoveryPage Page;
    internal readonly Label Headline, Instruction, Saved, Eyebrow, Status;
    internal readonly Button Primary, CopyItRequest;
    internal readonly TextBox ItRequest;
    internal readonly LinkLabel Secondary;
    internal float RenderScale; // Test-only override; production uses the display DPI.
    private Rectangle card;
    private float scale = 1;
    private bool layingOut;
    internal bool RetryAvailable, HelpOpen;
    private bool retryEnabled, retryInFlight, retryNeedsRestart;
    private int spinner;
    private readonly System.Windows.Forms.Timer animation;
    internal RecoveryPagePanel(RecoveryPage page)
    {
        Page = page; Dock = DockStyle.Fill; BackColor = Color.White; ForeColor = Ink; AutoScroll = true;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        AccessibleRole = AccessibleRole.Grouping;
        AccessibleName = "Financial Brain Setup recovery";
        Eyebrow = TextLabel(page.Eyebrow, "RecoveryEyebrow", Accent);
        Headline = TextLabel(page.Headline, "RecoveryHeadline", Ink);
        Instruction = TextLabel(page.Body, "RecoveryInstruction", Muted);
        Saved = TextLabel(page.Saved, "RecoverySaved", Ink);
        Status = TextLabel(page.Waiting ? "Waiting for your connection..." : "", "RecoveryStatus", Muted);
        Status.AccessibleDescription = "Recovery status";
        Primary = new RecoveryButton { Text = page.Primary, Name = "RecoveryRetry", AccessibleName = page.Primary,
            Visible = !page.Waiting, TabIndex = 0 };
        Secondary = new LinkLabel { Text = page.Link, Name = "RecoveryViewNote", AutoSize = false,
            LinkColor = Accent, ActiveLinkColor = Accent, VisitedLinkColor = Accent, LinkBehavior = LinkBehavior.HoverUnderline,
            TextAlign = ContentAlignment.MiddleLeft, Visible = !page.Waiting, TabIndex = 1 };
        NativeRecovery.AccessibleText(Secondary, AccessibleRole.Link);
        Controls.Add(Primary); Controls.Add(Secondary);
        ItRequest = new TextBox { Name = "RecoveryItRequest", AccessibleRole = AccessibleRole.Text, AccessibleName = "Request for IT", Multiline = true,
            ReadOnly = true, WordWrap = true, Text = page.ItRequest ?? "", Visible = page.ItRequest != null,
            BorderStyle = BorderStyle.FixedSingle, ScrollBars = ScrollBars.Vertical, TabIndex = 2 };
        CopyItRequest = new RecoveryButton { Name = "RecoveryCopyItRequest", AccessibleName = "Copy request for IT",
            Text = "Copy request for IT", Visible = page.ItRequest != null, TabIndex = 3 };
        CopyItRequest.Click += delegate {
            try { Clipboard.SetText(Page.ItRequest); Status.Text = "Request for IT copied."; }
            catch (ExternalException) { ItRequest.Focus(); ItRequest.SelectAll(); Status.Text = "Press Ctrl+C to copy the request for IT."; }
            PerformLayout();
        };
        Controls.Add(ItRequest); Controls.Add(CopyItRequest);
        animation = new System.Windows.Forms.Timer { Interval = 100 };
        animation.Tick += delegate { spinner = (spinner + 30) % 360; Invalidate(); };
        if (page.Waiting) animation.Start();
    }
    private Label TextLabel(string text, string name, Color color)
    {
        var label = new Label { Text = text, Name = name, ForeColor = color, BackColor = Color.Transparent,
            AutoSize = false, UseCompatibleTextRendering = false };
        NativeRecovery.AccessibleText(label, AccessibleRole.StaticText);
        Controls.Add(label); return label;
    }
    // Attaching can happen before the window opens or after a WebView failure.
    // Queue focus until handles and visibility settle; never steal focus from help.
    internal void QueuePrimaryFocus()
    {
        if (IsDisposed || Disposing) return;
        if (!IsHandleCreated) return; // OnHandleCreated queues the first attempt.
        BeginInvoke((Action)delegate {
            if (IsDisposed || !Visible || HelpOpen) return;
            if (Primary.CanSelect) Primary.Select();
            else if (Secondary.CanSelect) Secondary.Select();
        });
    }
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        QueuePrimaryFocus();
    }
    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        if (Visible) QueuePrimaryFocus();
    }
    private int U(float value) { return (int)Math.Round(value * scale); }
    internal void InitializeRetry(bool enabled)
    {
        retryEnabled = enabled;
        Primary.Enabled = enabled;
    }
    internal void SetRetryState(bool enabled, bool processesExited, long elapsedMilliseconds = 0)
    {
        bool wasAvailable = Primary.Visible && Primary.Enabled;
        retryEnabled = enabled && RetryAvailable && (!retryNeedsRestart || processesExited);
        if (retryEnabled || (!processesExited && elapsedMilliseconds >= 15000 && RetryAvailable)) {
            if (Page.Waiting) { Page.Waiting = false; animation.Stop(); }
            Primary.Text = Primary.AccessibleName = "Try again";
            Secondary.Text = "Get help";
            Primary.Visible = Secondary.Visible = true;
        }
        Primary.Enabled = retryEnabled && !retryInFlight && !HelpOpen;
        Status.Text = retryNeedsRestart && !retryInFlight
            ? (processesExited ? "Setup can check your saved progress now. Choose Try again." : "")
            : NativeRecovery.RetryStatus(processesExited, retryEnabled, retryInFlight, elapsedMilliseconds);
        if (processesExited)
            foreach (Control close in Controls.Find("RecoveryClose", true)) {
                close.Parent.Parent.Tag = true;
                close.Enabled = true;
            }
        PerformLayout(); Invalidate();
        if (!wasAvailable && Primary.Visible && Primary.Enabled) QueuePrimaryFocus();
    }
    internal void RetrySelected() { retryInFlight = true; Primary.Enabled = false; }
    internal void RetryWaiting() { retryInFlight = false; SetRetryState(false, false); }
    internal void RetryStarting() { retryInFlight = true; SetRetryState(false, true); }
    internal void RetryNeedsRestart()
    {
        retryInFlight = false;
        retryNeedsRestart = true;
        Page.Waiting = false;
        animation.Stop();
        Headline.Text = "Setup could not restart its helper";
        Instruction.Text = "Restart this PC, then open Setup again to continue with your saved choices.";
        SetRetryState(false, false, 15000);
    }
    internal void RestoreRetry() { Primary.Enabled = retryEnabled && !retryInFlight && !HelpOpen; }
    private void FontFor(Control control, float pixels, bool bold)
    {
        float size = Math.Max(16, pixels) * scale;
        if (control.Font.FontFamily.Name == "Segoe UI" && Math.Abs(control.Font.Size - size) < .05f &&
            control.Font.Unit == GraphicsUnit.Pixel && control.Font.Bold == bold) return;
        var previous = control.Font;
        control.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
        // Only dispose fonts owned by this panel, never shared system fonts.
        if (control.Tag as string == "recovery-font") previous.Dispose();
        control.Tag = "recovery-font";
    }
    private int TextAt(Label label, int x, int y, int width, float size, bool bold)
    {
        FontFor(label, size, bold);
        var measured = TextRenderer.MeasureText(label.Text, label.Font, new Size(width, Int32.MaxValue),
            TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
        label.SetBounds(x, y, width, measured.Height + U(2));
        return label.Bottom;
    }
    protected override void OnLayout(LayoutEventArgs e)
    {
        base.OnLayout(e);
        if (Secondary == null || CopyItRequest == null || layingOut) return;
        layingOut = true;
        try {
            float dpi;
            using (var graphics = CreateGraphics()) dpi = graphics.DpiX / 96f;
            scale = Math.Max(1, RenderScale > 0 ? RenderScale : dpi);
            int x = U(24), width = Math.Max(1, Math.Min(ClientSize.Width - x * 2, U(704)));
            int scroll = AutoScrollPosition.Y;
            int y = TextAt(Eyebrow, x + U(16), U(132) + scroll, width - U(16), 16, true) + U(12);
            y = TextAt(Headline, x, y, width, 30, false) + U(10);
            y = TextAt(Instruction, x, y, width, 15, false) + U(18);
            int cardWidth = Math.Min(width, U(640));
            int bottom = TextAt(Saved, x + U(54), y + U(14), cardWidth - U(70), 13.5f, false) + U(14);
            card = new Rectangle(x, y, cardWidth, Math.Max(U(60), bottom - y));
            FontFor(Primary, 15, true); FontFor(Secondary, 14, false); FontFor(Status, 12, false);
            int buttonWidth = Math.Min(width, TextRenderer.MeasureText(Primary.Text, Primary.Font).Width + U(44));
            int actionY = card.Bottom + U(22);
            bool statusShown = Page.Waiting || !String.IsNullOrEmpty(Status.Text);
            Status.Visible = statusShown;
            int statusHeight = TextRenderer.MeasureText(Status.Text, Status.Font, new Size(width - U(30), Int32.MaxValue),
                TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl).Height + U(8);
            Status.SetBounds(pageStatusX(x), actionY, width - U(30), statusHeight);
            if (statusShown) actionY += statusHeight + U(12);
            Primary.SetBounds(x, actionY, buttonWidth, U(46));
            bool stacked = ClientSize.Width < U(620);
            int linkX = stacked ? x : Primary.Right + U(18);
            int linkY = stacked ? Primary.Bottom + U(8) : actionY;
            Secondary.SetBounds(linkX, linkY, Math.Max(1, ClientSize.Width - linkX - x), U(46));
            int contentBottom = Page.Waiting ? Status.Bottom : Math.Max(Primary.Bottom, Secondary.Bottom);
            if (ItRequest.Visible) {
                FontFor(ItRequest, 16, false); FontFor(CopyItRequest, 16, true);
                ItRequest.SetBounds(x, contentBottom + U(16), width, U(112));
                CopyItRequest.SetBounds(x, ItRequest.Bottom + U(8), width, U(46));
                contentBottom = CopyItRequest.Bottom;
            }
            AutoScrollMinSize = new Size(0, contentBottom - scroll + U(24));
        } finally { layingOut = false; }
    }
    private int pageStatusX(int x) { return Page.Waiting ? x + U(28) : x; }
    internal bool Fits()
    {
        if (card.Bottom + U(14) > Primary.Top) return false;
        // Narrow windows scroll vertically instead of reducing the text size.
        var content = new Rectangle(0, AutoScrollPosition.Y, ClientSize.Width, Math.Max(ClientSize.Height, AutoScrollMinSize.Height));
        foreach (Control control in Controls) {
            if (!control.Visible) continue;
            if (!content.Contains(control.Bounds)) return false;
            var label = control as Label;
            if (label != null && !String.IsNullOrEmpty(label.Text)) {
                var need = TextRenderer.MeasureText(label.Text, label.Font, new Size(label.Width, Int32.MaxValue),
                    TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
                if (need.Height > label.Height) return false;
            }
        }
        return true;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics; g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        using (var line = new Pen(Line)) g.DrawLine(line, 0, U(64), Width, U(64));
        using (var brush = new SolidBrush(Accent)) {
            using (var mark = Round(new Rectangle(U(32), U(18), U(28), U(28)), U(8))) g.FillPath(brush, mark);
            for (int i = 0; i < 3; i++) using (var bar = new SolidBrush(Color.FromArgb(153 + i * 51, Color.White)))
                using (var shape = Round(new Rectangle(U(39 + i * 5), U(33 - i * 4), U(3), U(9 + i * 4)), U(1))) g.FillPath(bar, shape);
        }
        Draw(g, "Financial Brain", 70, 21, 16, Ink, true);
        int secure = (int)(Width / scale) - 136;
        if (ClientSize.Width >= U(620)) {
            using (var pen = new Pen(Muted, Math.Max(1, scale))) {
                g.DrawArc(pen, U(secure), U(24), U(8), U(9), 180, 180);
                g.DrawRectangle(pen, U(secure - 1), U(29), U(10), U(8));
            }
            Draw(g, "Private setup", secure + 16, 24, 16, Muted, false);
        }
        using (var brush = new SolidBrush(Accent)) g.FillEllipse(brush, U(32), U(137), U(7), U(7));
        string[] phases = { "Get ready", "Your approvals", "Finish setup" };
        for (int i = 0; i < 3; i++) {
            if (ClientSize.Width < U(620) && i != Page.Phase) continue;
            int px = 24 + (ClientSize.Width < U(620) ? 0 : i * 220);
            using (var pen = new Pen(i == Page.Phase ? Accent : Line, Math.Max(1, scale)))
                g.DrawEllipse(pen, U(px), U(80), U(28), U(28));
            Draw(g, (i + 1).ToString(), px + 9, 84, 16, i == Page.Phase ? Accent : Muted, true);
            Draw(g, phases[i], px + 36, 84, 16, i == Page.Phase ? Ink : Muted, i == Page.Phase);
        }
        using (var path = Round(card, U(14))) using (var brush = new SolidBrush(Soft)) using (var pen = new Pen(Line)) {
            g.FillPath(brush, path); g.DrawPath(pen, path);
        }
        var icon = new Rectangle(card.X + U(16), card.Y + U(15), U(26), U(26));
        using (var path = Round(icon, U(8))) using (var brush = new SolidBrush(Color.White)) using (var pen = new Pen(Line)) {
            g.FillPath(brush, path); g.DrawPath(pen, path);
        }
        using (var pen = new Pen(Accent, Math.Max(1, U(1.4f)))) {
            g.DrawEllipse(pen, icon.X + U(6), icon.Y + U(6), U(14), U(14));
            g.DrawLine(pen, icon.X + U(13), icon.Y + U(12), icon.X + U(13), icon.Y + U(17));
            g.DrawLine(pen, icon.X + U(13), icon.Y + U(9), icon.X + U(13), icon.Y + U(10));
        }
        if (Page.Waiting) {
            using (var pen = new Pen(Line, U(2))) g.DrawEllipse(pen, U(32), Status.Top + U(14), U(16), U(16));
            using (var pen = new Pen(Accent, U(2))) g.DrawArc(pen, U(32), Status.Top + U(14), U(16), U(16), spinner, 100);
        }
    }
    private void Draw(Graphics g, string text, int x, int y, float size, Color color, bool bold)
    {
        using (var font = new Font("Segoe UI", Math.Max(16, size) * scale, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel))
            TextRenderer.DrawText(g, text, font, new Point(U(x), U(y)), color, TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix);
    }
    internal static System.Drawing.Drawing2D.GraphicsPath Round(Rectangle rect, int radius)
    {
        var path = new System.Drawing.Drawing2D.GraphicsPath();
        int d = Math.Max(1, Math.Min(radius * 2, Math.Min(rect.Width, rect.Height)));
        path.AddArc(rect.Left, rect.Top, d, d, 180, 90); path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90); path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure(); return path;
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            animation.Dispose();
            foreach (Control control in Controls) if (control.Tag as string == "recovery-font") control.Font.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class RecoveryButton : Button
{
    internal RecoveryButton()
    {
        NativeRecovery.AccessibleText(this, AccessibleRole.PushButton);
        FlatStyle = FlatStyle.Flat; FlatAppearance.BorderSize = 0; BackColor = RecoveryPagePanel.Accent;
        ForeColor = Color.White; UseVisualStyleBackColor = false;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        e.Graphics.Clear(Parent == null ? Color.White : Parent.BackColor);
        using (var path = RecoveryPagePanel.Round(ClientRectangle, (int)(Height * .26)))
        using (var brush = new SolidBrush(SystemInformation.HighContrast ? SystemColors.Highlight :
            Enabled ? RecoveryPagePanel.Accent : Color.FromArgb(130, 151, 204))) e.Graphics.FillPath(brush, path);
        TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, SystemInformation.HighContrast ? SystemColors.HighlightText : Color.White,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
        if (Focused && ShowFocusCues) ControlPaint.DrawFocusRectangle(e.Graphics, Rectangle.Inflate(ClientRectangle, -5, -5), Color.White, BackColor);
    }
}

internal static class NativeRecovery
{
    private const string Title = "Financial Brain Setup";
    internal static string RetryStatus(bool processesExited, bool retryEnabled, bool retryInFlight, long elapsedMilliseconds)
    {
        return retryInFlight ? "Checking your saved setup steps…" : processesExited ? "" :
            elapsedMilliseconds >= 15000 ? "Setup is taking longer to stop. Choose Get help to review a help note with the team. Keep this window open." :
            retryEnabled ? "Setup could not confirm that its helper has stopped. Try again to check, or get help." :
            "Setup is still stopping at a safe point. Try again will be available when its helper finishes.";
    }
    internal static bool RetryEnabled(bool processesExited, long elapsedMilliseconds, bool ownedProcessFound = false)
    {
        return processesExited || (!ownedProcessFound && elapsedMilliseconds >= 60000);
    }
    internal static void UpdateRetry(Form window, bool processesExited, long elapsedMilliseconds, bool ownedProcessFound = false)
    {
        foreach (Control control in window.Controls) {
            var panel = control as RecoveryPagePanel;
            if (panel != null) panel.SetRetryState(RetryEnabled(processesExited, elapsedMilliseconds, ownedProcessFound), processesExited, elapsedMilliseconds);
        }
    }
    internal static void RetryStarting(Form window)
    {
        foreach (Control control in window.Controls) {
            var panel = control as RecoveryPagePanel;
            if (panel != null) panel.RetryStarting();
        }
    }
    internal static void RetryWaiting(Form window)
    {
        foreach (Control control in window.Controls) {
            var panel = control as RecoveryPagePanel;
            if (panel != null) panel.RetryWaiting();
        }
    }
    internal static void RetryNeedsRestart(Form window)
    {
        foreach (Control control in window.Controls) {
            var panel = control as RecoveryPagePanel;
            if (panel != null) panel.RetryNeedsRestart();
        }
    }
    internal static bool IsHelpOpen(Form window)
    {
        foreach (Control control in window.Controls) {
            var panel = control as RecoveryPagePanel;
            if (panel != null && panel.HelpOpen) return true;
        }
        return false;
    }
    internal static int ShowInitial(string reason, string[] launcherLog = null, SetupStop stop = null)
    {
        bool retryRequested = false;
        SetupStopJournal journal = null;
        if (stop != null && stop.IsStorageStop) {
            journal = new SetupStopJournal(Environment.GetEnvironmentVariable("LOCALAPPDATA"), Assembly.GetEntryAssembly().ManifestModule.ModuleVersionId);
            journal.Stop(stop);
        }
        using (var window = new Form()) {
            window.Text = Title;
            window.AutoScaleMode = AutoScaleMode.Dpi;
            window.StartPosition = FormStartPosition.CenterScreen;
            var work = Screen.PrimaryScreen.WorkingArea;
            window.Size = new Size(Math.Min(work.Width, 800), Math.Min(work.Height, 552));
            window.MinimumSize = new Size(Math.Min(work.Width, 800), Math.Min(work.Height, 552));
            window.BackColor = Color.White;
            AttachPanel(window, reason, SetupHelp.ForBuild(), Assembly.GetEntryAssembly().GetName().Version.ToString(),
                false, false, checkpoint: NativeSetupProgress.Read(Environment.GetEnvironmentVariable("LOCALAPPDATA")), launcherLog: launcherLog,
                stop: stop, noteStorageFailed: journal != null && journal.Failed,
                retry: journal == null ? (Action)null : () => { retryRequested = true; window.Close(); });
            Application.Run(window);
        }
        if (retryRequested) { journal.Clear(); return 3; }
        return 1;
    }

    internal static string Instruction(string reason)
    {
        switch (reason) {
            case "normal-user-required": return "Close Setup and open it normally from your downloads. Windows will ask for approval later if it is needed.";
            case "runtime-missing": return "Setup needs Microsoft Edge WebView2 to continue. Ask your installer to repair it with the approved installation package. Reopen Setup afterward to check again.";
            case "startup-timeout": return "The Setup page took too long to open. You can close and reopen Setup or send the help note below.";
            case "active-close": return "Setup is pausing. Keep this window open while the current operation reaches a safe stopping point.";
            case "engine-exited": return "Setup stopped. Send the note if you need help checking where to continue.";
            case "control-lost": return "Setup paused. Try again, or review a help note with the team.";
            case "installed-brain": return "Setup found a previous Brain on this computer that it can't open";
            case "tools-timeout": return "Checking setup tools took longer than 10 minutes per attempt. Try again to check saved progress.";
            case "setup-interrupted": return "Setup was interrupted. Try again to check saved progress.";
            case "claude-checkup-failed": return "Setup could not complete the Claude checkup. Get help to continue.";
            case "claude-sign-in-failed": return "Setup could not verify your Claude sign-in. Get help to continue.";
            case "first-files-timeout": return "Your first files were still being checked after 15 minutes. Setup paused. Open the help note with your installer before continuing; this does not mean your files are ready.";
            case "preflight-failed": return "Setup could not verify the files needed to start. Use the help note to get the reviewed package.";
            default: return "Setup paused. Use the help note below if you need help checking where to continue.";
        }
    }

    internal static void AttachTo(Form window, string reason)
    {
        AttachTo(window, reason, SetupHelp.ForBuild(), Assembly.GetEntryAssembly().GetName().Version.ToString(), false);
    }
    internal static void AttachTo(Form window, string reason, SetupHelp sender, string build, bool active, string detail = null, string replyTo = null)
    {
        AttachPanel(window, reason, sender, build, active, false, detail, replyTo);
    }
    internal static Control AttachPanel(Form window, string reason, SetupHelp sender, string build, bool active, bool starting,
        string detail = null, string replyTo = null, string checkpoint = "unknown", string[] launcherLog = null,
        Action retry = null, Control preserve = null, int? engineExitCode = null, string[] engineOutput = null,
        SetupStop stop = null, bool noteStorageFailed = false)
    {
        if (!SetupFacts.Reason(reason)) reason = "control-lost";
        window.SuspendLayout();
        try {
            for (int i = window.Controls.Count - 1; i >= 0; i--)
                if (window.Controls[i] != preserve) window.Controls[i].Dispose();
            if (preserve != null) preserve.Hide();
            // Parse the bounded typed stop before choosing copy. Raw output is never displayed.
            if (stop == null && engineOutput != null)
                for (int i = 0; i < engineOutput.Length && stop == null; i++) stop = SetupStop.Parse(engineOutput[i]);
            stop = stop ?? SetupStop.ForRecovery(detail ?? reason, exit: engineExitCode);
            var page = RecoveryPage.For(detail ?? reason, stop, checkpoint, noteStorageFailed);
            if (retry != null) page.Link = "Get help";
            if (SetupFacts.Is(reason, "normal-user-required", "runtime-missing", "startup-timeout", "sdk-load-failed",
                "preflight-failed", "bundle-invalid", "engine-start-failed")) page.Phase = 0;
            if (starting) {
                page.Eyebrow = "GETTING READY"; page.Headline = "Opening Setup";
                page.Body = "Setup is checking the components it needs. The setup page will open here.";
                page.Primary = ""; page.Link = "Get help"; page.Phase = 0;
            }
            // Keep actionable repair/security instructions visible; generic catch-all copy must not hide them.
            page.Body = stop != null && stop.Check == "tools-timeout" ? Instruction("tools-timeout") : page.Body;
            string instructionReason = stop != null && stop.Check == "first-files-timeout" ? "first-files-timeout" : detail ?? reason;
            if (page.Key == "unexpected" && SetupFacts.Is(instructionReason, "normal-user-required", "runtime-missing", "preflight-failed",
                "claude-checkup-failed", "claude-sign-in-failed", "first-files-timeout", "active-close"))
                page.Body = Instruction(instructionReason);
            var pageSurface = new RecoveryPagePanel(page);
            pageSurface.RetryAvailable = retry != null && !starting;
            window.Controls.Add(pageSurface);
            pageSurface.BringToFront();
            var surface = NewPanel();
            surface.Name = "RecoveryHelp";
            surface.Visible = false;
            pageSurface.Controls.Add(surface);
            var back = new LinkLabel { Text = "Back to Setup", Name = "RecoveryBack", AutoSize = true,
                LinkColor = RecoveryPagePanel.Accent, Font = new Font("Segoe UI", 12) };
            AccessibleText(back, AccessibleRole.Link);
            back.LinkClicked += delegate {
                pageSurface.Secondary.Enabled = true;
                pageSurface.HelpOpen = false;
                pageSurface.RestoreRetry();
                if (pageSurface.Primary.CanSelect) pageSurface.Primary.Select();
                else pageSurface.Secondary.Select();
                surface.Hide();
            };
            surface.Controls.Add(back);
            AddLabel(surface, "Get setup help", 22, true);
            var again = pageSurface.Primary;
            again.Name = retry == null || starting ? "RecoveryUnavailable" : "RecoveryRetry";
            pageSurface.InitializeRetry(retry != null && !active && !starting);
            again.Visible = !page.Waiting && !starting;
            again.Click += delegate { if (again.Enabled && retry != null) { pageSurface.RetrySelected(); retry(); } };
            var viewNote = pageSurface.Secondary;
            AddLabel(surface, "The note includes the Setup and Windows versions and where Setup paused.", 14, false);
            AddLabel(surface, "Where should we reply?", 14, true);
            var address = new TextBox { AccessibleRole = AccessibleRole.Text, AccessibleName = "Where should we reply?", Name = "RecoveryReplyAddress",
                Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14), BorderStyle = BorderStyle.FixedSingle,
                Width = 356, Margin = new Padding(3, 2, 3, 9), MaxLength = 254,
                Text = HelpEnvelope.ValidReply(replyTo) ? replyTo : "" };
            surface.Controls.Add(address);
            address.HandleCreated += delegate { SendMessage(address.Handle, 0x1501, IntPtr.Zero, "name@example.com"); };
            AddLabel(surface, "We'll reply within one business day.", 14, false);
            var actions = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 4, 0, 4),
                AccessibleRole = AccessibleRole.Grouping, AccessibleName = "Help note actions" };
            var send = PrimaryButton("Send help note");
            send.Name = "RecoverySend";
            var cancel = new LinkLabel { Text = "Cancel", Name = "RecoveryClose", AutoSize = true,
                Enabled = !active, Margin = new Padding(12, 12, 3, 3), Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14) };
            AccessibleText(cancel, AccessibleRole.Link);
            actions.Controls.Add(send); actions.Controls.Add(cancel);
            surface.Controls.Add(actions);
            var status = AddLabel(surface, "", 14, false);
            var destination = AddLabel(surface, "Email this note to " + HelpEnvelope.Address, 14, true);
            destination.Visible = false;
            var note = new TextBox { Name = "RecoveryNote", AccessibleRole = AccessibleRole.Text, AccessibleName = "Help note", Multiline = true, ReadOnly = true,
                ScrollBars = ScrollBars.Vertical, Width = 520, Height = retry == null ? 112 : 152, Visible = false, BackColor = SystemColors.Window,
                Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 12) };
            surface.Controls.Add(note);
            var copy = Button("Copy"); copy.Name = "RecoveryCopy"; copy.Visible = false;
            copy.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 12);
            copy.MinimumSize = new Size(96, 48);
            surface.Controls.Add(copy);
            EventHandler fit = delegate {
                address.Width = Math.Min(356, Math.Max(140, surface.ClientSize.Width - 72));
                note.Width = Math.Min(520, Math.Max(140, surface.ClientSize.Width - 72));
            };
            surface.SizeChanged += fit;
            fit(null, EventArgs.Empty);
            copy.Click += delegate {
                try { Clipboard.SetText(note.Text); status.Text = "Note copied."; }
                catch (ExternalException) { note.Focus(); note.SelectAll(); status.Text = "Press Ctrl+C to copy the note."; }
            };
            status.AccessibleName = "Help delivery status";
            string stage = reason == "claude-checkup-failed" ? "doctor" : reason == "claude-sign-in-failed" ? "claude" : "launcher";
            var handler = new NativeHelpAction(sender, build, stage, reason, checkpoint, launcherLog, engineExitCode, engineOutput,
                stop, noteStorageFailed);
            viewNote.LinkClicked += delegate {
                pageSurface.HelpOpen = true;
                note.Text = handler.Draft();
                note.Visible = copy.Visible = true;
                surface.Visible = true;
                surface.BringToFront();
                // Move focus before disabling the current recovery controls.
                address.Select();
                pageSurface.Secondary.Enabled = false;
                again.Enabled = false;
            };
            CancellationTokenSource delivery = null;
            send.Click += async delegate {
                if (delivery != null) return;
                if (!HelpEnvelope.ValidReply(address.Text.Trim())) {
                    status.Text = "Enter an email address where we can reply.";
                    address.Focus();
                    return;
                }
                var current = new CancellationTokenSource();
                delivery = current;
                send.Enabled = false; address.Enabled = false; cancel.Enabled = true;
                destination.Visible = note.Visible = copy.Visible = false;
                status.Text = "Sending help note.";
                try {
                    var receipt = await handler.SendAsync(address.Text, current.Token);
                    if (surface.IsDisposed) return;
                    status.Text = receipt.UserText;
                    bool unsent = receipt.State != "delivered";
                    destination.Visible = note.Visible = copy.Visible = unsent;
                    if (unsent) note.Text = handler.CopyText;
                    send.Text = !unsent ? "Sent" : receipt.State == "pending" || receipt.State == "accepted" ?
                        "Delivery unconfirmed" : "Send help note";
                } finally {
                    delivery = null;
                    current.Dispose();
                    if (!surface.IsDisposed) {
                        send.Enabled = address.Enabled = send.Text == "Send help note";
                        cancel.Enabled = !active || (bool)(surface.Tag ?? false);
                    }
                }
            };
            cancel.LinkClicked += delegate { if (delivery != null) delivery.Cancel(); else window.Close(); };
            surface.Disposed += delegate { if (delivery != null) delivery.Cancel(); };
            pageSurface.PerformLayout();
            pageSurface.QueuePrimaryFocus();
            return pageSurface;
        } finally { window.ResumeLayout(true); }
    }

    internal static void EngineStopped(Form window, string reason = "engine-exited")
    {
        foreach (Control control in window.Controls.Find("RecoveryClose", true)) {
            control.Parent.Parent.Tag = true;
            control.Enabled = true;
        }
        foreach (Control control in window.Controls.Find("RecoveryInstruction", true)) {
            control.Text = Instruction(reason);
            control.Parent.PerformLayout();
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr window, int message, IntPtr parameter, string text);

    internal static FlowLayoutPanel NewPanel()
    {
        return new FlowLayoutPanel { Dock = DockStyle.Fill, AutoScroll = true, FlowDirection = FlowDirection.TopDown,
            AccessibleRole = AccessibleRole.Grouping, AccessibleName = "Setup help",
            WrapContents = false, Padding = new Padding(24), BackColor = SystemColors.Window, ForeColor = SystemColors.WindowText };
    }
    internal static Label AddLabel(FlowLayoutPanel panel, string copy, float size, bool bold)
    {
        var label = new Label { AutoSize = true, Text = copy, Margin = new Padding(3, 5, 3, 9),
            Font = new Font(SystemFonts.MessageBoxFont.FontFamily, size, bold ? FontStyle.Bold : FontStyle.Regular) };
        AccessibleText(label, AccessibleRole.StaticText);
        panel.SizeChanged += delegate { label.MaximumSize = new Size(Math.Max(140, panel.ClientSize.Width - 72), 0); };
        label.MaximumSize = new Size(Math.Max(140, panel.ClientSize.Width - 72), 0);
        panel.Controls.Add(label);
        return label;
    }
    internal static Button Button(string copy)
    {
        var button = new Button { Text = copy, AutoSize = true, MinimumSize = new Size(96, 44), UseVisualStyleBackColor = true };
        AccessibleText(button, AccessibleRole.PushButton);
        return button;
    }

    // Owner-drawn and standard controls expose the same MSAA/UIA semantics.
    // Keep the name in sync when retry/help copy changes on an existing control.
    internal static void AccessibleText(Control control, AccessibleRole role)
    {
        control.AccessibleRole = role;
        control.AccessibleName = control.Text;
        control.TextChanged += delegate { control.AccessibleName = control.Text; };
    }

    private static Button PrimaryButton(string text)
    {
        var button = new RecoveryButton { Text = text, AutoSize = true };
        button.Font = new Font("Segoe UI", 12, FontStyle.Bold);
        button.MinimumSize = new Size(130, 48);
        if (!SystemInformation.HighContrast) {
            button.UseVisualStyleBackColor = false;
            button.FlatStyle = FlatStyle.Flat;
            button.BackColor = Color.FromArgb(34, 86, 216);
            button.ForeColor = Color.White;
        }
        return button;
    }
}

