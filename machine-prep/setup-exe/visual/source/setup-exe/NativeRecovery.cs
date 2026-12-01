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

internal static class NativeRecovery
{
    private const string Title = "Financial Brain Setup";
    internal static int ShowInitial(string reason, string[] launcherLog = null)
    {
        using (var window = new Form()) {
            window.Text = Title;
            window.AutoScaleMode = AutoScaleMode.Dpi;
            window.StartPosition = FormStartPosition.CenterScreen;
            var work = Screen.PrimaryScreen.WorkingArea;
            window.Size = new Size(Math.Min(work.Width, 920), Math.Min(work.Height, 690));
            window.MinimumSize = new Size(Math.Min(work.Width, 370), Math.Min(work.Height, 440));
            AttachPanel(window, reason, SetupHelp.ForBuild(), Assembly.GetEntryAssembly().GetName().Version.ToString(),
                false, false, checkpoint: NativeSetupProgress.Read(Environment.GetEnvironmentVariable("LOCALAPPDATA")), launcherLog: launcherLog);
            Application.Run(window);
        }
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
            case "control-lost": return "Setup lost track of its helper. Try again";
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
            var surface = NewPanel();
            window.Controls.Add(surface);
            surface.BringToFront();
            if (retry == null) AddLabel(surface, starting || active ? "Setup is working" : "Your turn", 16, true);
            bool claudeIssue = reason == "claude-checkup-failed" || reason == "claude-sign-in-failed";
            if (retry == null)
                AddLabel(surface, starting ? "Opening Setup" : claudeIssue ? "Get help" : "Setup needs attention", 26, true);
            var instruction = AddLabel(surface, starting ? "Setup is checking the components it needs. The setup page will open here." :
                stop != null && stop.Check == "tools-timeout" ? Instruction("tools-timeout") : Instruction(detail ?? reason), retry == null ? 16 : 26, retry != null);
            instruction.Name = "RecoveryInstruction";
            LinkLabel viewNote = null;
            int helpStart = surface.Controls.Count;
            if (retry != null) {
                AddLabel(surface, active ? "Setup is waiting for its helper to stop safely." : NativeSetupProgress.Summary(checkpoint), 16, false);
                var again = PrimaryButton("Try again");
                again.Name = "RecoveryRetry";
                again.Enabled = !active;
                again.Click += delegate { if (again.Enabled) { again.Enabled = false; retry(); } };
                surface.Controls.Add(again);
                viewNote = new LinkLabel { Text = "View help note", Name = "RecoveryViewNote", AutoSize = true,
                    Margin = new Padding(3, 12, 3, 9), Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14) };
                surface.Controls.Add(viewNote);
                helpStart = surface.Controls.Count;
            }
            AddLabel(surface, "The note includes the Setup and Windows versions and where Setup paused.", 14, false);
            AddLabel(surface, "Where should we reply?", 14, true);
            var address = new TextBox { AccessibleName = "Where should we reply?", Name = "RecoveryReplyAddress",
                Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14), BorderStyle = BorderStyle.FixedSingle,
                Width = 356, Margin = new Padding(3, 2, 3, 9), MaxLength = 254,
                Text = HelpEnvelope.ValidReply(replyTo) ? replyTo : "" };
            surface.Controls.Add(address);
            address.HandleCreated += delegate { SendMessage(address.Handle, 0x1501, IntPtr.Zero, "name@example.com"); };
            AddLabel(surface, "We'll reply within one business day.", 14, false);
            var actions = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 4, 0, 4) };
            var send = PrimaryButton("Send help note");
            send.Name = "RecoverySend";
            var cancel = new LinkLabel { Text = "Cancel", Name = "RecoveryClose", AutoSize = true,
                Enabled = !active, Margin = new Padding(12, 12, 3, 3), Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 14) };
            actions.Controls.Add(send); actions.Controls.Add(cancel);
            surface.Controls.Add(actions);
            var status = AddLabel(surface, "", 14, false);
            var destination = AddLabel(surface, "Email this note to " + HelpEnvelope.Address, 14, true);
            destination.Visible = false;
            var note = new TextBox { Name = "RecoveryNote", AccessibleName = "Help note", Multiline = true, ReadOnly = true,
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
            if (stop == null && engineOutput != null)
                for (int i = 0; i < engineOutput.Length && stop == null; i++) stop = SetupStop.Parse(engineOutput[i]);
            stop = stop ?? SetupStop.ForRecovery(detail ?? reason, exit: engineExitCode);
            var handler = new NativeHelpAction(sender, build, stage, reason, checkpoint, launcherLog, engineExitCode, engineOutput,
                stop, noteStorageFailed);
            if (viewNote != null) {
                Control[] form = new Control[5];
                for (int i = 0; i < form.Length; i++) {
                    form[i] = surface.Controls[helpStart + i];
                    form[i].Visible = false;
                }
                status.Visible = false;
                viewNote.LinkClicked += delegate {
                    foreach (var field in form) field.Visible = true;
                    status.Visible = note.Visible = copy.Visible = true;
                    note.Text = handler.Draft();
                    viewNote.Visible = false;
                    address.Focus();
                };
            } else if (stop != null && !starting) {
                note.Text = handler.Draft();
                note.Visible = copy.Visible = true;
            }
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
            return surface;
        } finally { window.ResumeLayout(true); }
    }

    internal static void EngineStopped(Form window, string reason = "engine-exited")
    {
        foreach (Control control in window.Controls.Find("RecoveryClose", true)) {
            control.Parent.Parent.Tag = true;
            control.Enabled = true;
        }
        foreach (Control control in window.Controls.Find("RecoveryInstruction", true)) control.Text = Instruction(reason);
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr window, int message, IntPtr parameter, string text);

    internal static FlowLayoutPanel NewPanel()
    {
        return new FlowLayoutPanel { Dock = DockStyle.Fill, AutoScroll = true, FlowDirection = FlowDirection.TopDown,
            WrapContents = false, Padding = new Padding(24), BackColor = SystemColors.Window, ForeColor = SystemColors.WindowText };
    }
    internal static Label AddLabel(FlowLayoutPanel panel, string copy, float size, bool bold)
    {
        var label = new Label { AutoSize = true, Text = copy, Margin = new Padding(3, 5, 3, 9),
            Font = new Font(SystemFonts.MessageBoxFont.FontFamily, size, bold ? FontStyle.Bold : FontStyle.Regular) };
        panel.SizeChanged += delegate { label.MaximumSize = new Size(Math.Max(140, panel.ClientSize.Width - 72), 0); };
        label.MaximumSize = new Size(Math.Max(140, panel.ClientSize.Width - 72), 0);
        panel.Controls.Add(label);
        return label;
    }
    internal static Button Button(string copy)
    {
        return new Button { Text = copy, AutoSize = true, MinimumSize = new Size(96, 44), UseVisualStyleBackColor = true };
    }

    private static Button PrimaryButton(string text)
    {
        var button = Button(text);
        button.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 12, FontStyle.Bold);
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

