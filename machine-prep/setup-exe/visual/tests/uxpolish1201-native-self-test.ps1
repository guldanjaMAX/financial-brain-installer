# Offline Windows PowerShell 5.1 / .NET Framework. No browser, WebView, engine or network.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'WINDOWS_POWERSHELL_51_REQUIRED'}
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
if(Test-Path -LiteralPath $Output){throw 'OUTPUT_MUST_BE_FRESH'}
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$scratch=[IO.Directory]::CreateDirectory((Join-Path $Output 'home')).FullName
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch;$env:APPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$harness=@'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Forms;
internal static class UxPolishHarness {
    static int checks, pages, uia;
    static void Check(bool pass, string name) { checks++; if (!pass) throw new Exception(name); }
    static void Click(LinkLabel link) {
        typeof(LinkLabel).GetMethod("OnLinkClicked", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(link, new object[] { new LinkLabelLinkClickedEventArgs(new LinkLabel.Link()) });
    }
    static void Role(Control control, AccessibleRole role, string name) {
        Check(control.AccessibilityObject.Role == role, "msaa-role-" + control.Name);
        Check(control.AccessibilityObject.Name == name && !String.IsNullOrEmpty(name), "msaa-name-" + control.Name);
    }
    static void Uia(Control control, ControlType type, string name, bool invoke = false, bool perform = false) {
        IntPtr handle = control.Handle; // Create HWND only on its owning UI thread.
        var task = Task.Run(() => {
            var element = AutomationElement.FromHandle(handle);
            Check(element != null, "uia-element-" + name);
            Check(element.Current.ControlType == type, "uia-role-" + name);
            Check(element.Current.Name == name, "uia-name-" + name);
            if (invoke) {
                object pattern; Check(element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern), "uia-invoke-" + name);
                if (perform) ((InvokePattern)pattern).Invoke();
            }
            uia++;
        });
        // UIA runs off the UI thread while the real target pumps Windows messages.
        var watch = Stopwatch.StartNew();
        while (!task.IsCompleted && watch.ElapsedMilliseconds < 10000) { Application.DoEvents(); Thread.Sleep(1); }
        Check(task.IsCompleted, "uia-query-completed"); task.GetAwaiter().GetResult();
    }
    static void Children(Control parent) {
        foreach (Control control in parent.Controls) {
            if (!control.Visible) continue;
            if (control is Button) { Role(control, AccessibleRole.PushButton, control.Text); Uia(control, ControlType.Button, control.Text, true); }
            else if (control is LinkLabel) { Role(control, AccessibleRole.Link, control.Text); Uia(control, ControlType.Hyperlink, control.Text); }
            else if (control is Label && !String.IsNullOrEmpty(control.Text)) { Role(control, AccessibleRole.StaticText, control.Text); Uia(control, ControlType.Text, control.Text); }
            else if (control is TextBox) {
                var box = (TextBox)control;
                Role(box, AccessibleRole.Text, box.AccessibleName);
                Uia(box, box.ReadOnly && box.Multiline ? ControlType.Document : ControlType.Edit, box.AccessibleName);
            }
            else if (control is Panel) Role(control, AccessibleRole.Grouping, control.AccessibleName);
            if (!(control is Panel)) Check(control.Font.SizeInPoints * 96f / 72f >= 16f, "minimum-16px-" + control.Name);
            Children(control);
        }
    }
    [STAThread] static int Main() {
        try {
            Application.EnableVisualStyles();
            foreach (string reason in new[] { "setup-interrupted", "tools-timeout", "installed-brain", "browser-dispatch-failed", "network", "control-lost", "proxy-auth", "folder-blocked", "disk-space", "tool-blocked" }) {
                foreach (Size size in new[] { new Size(800,552), new Size(390,844) }) using (var form = new Form()) {
                    int retries = 0;
                    form.AutoScaleMode = AutoScaleMode.None; form.FormBorderStyle = FormBorderStyle.None;
                    form.ClientSize = size; form.ShowInTaskbar = false;
                    var stop = reason == "folder-blocked" || reason == "disk-space" ?
                        SetupStop.Storage("prepare",reason,@"C:\SetupScratch",@"C:\SetupScratch\Setup.exe",2) :
                        reason == "tool-blocked" ? SetupStop.ForBlockedTool("prepare","node",@"C:\SetupScratch\node.exe",new System.ComponentModel.Win32Exception(1260)) : null;
                    if (reason == "folder-blocked" || reason == "disk-space" || reason == "tool-blocked") Check(stop != null,"typed-stop-reached");
                    var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form, reason, new SetupHelp(null), "offline-ux", false, false,
                        checkpoint:"safe-continuation", retry:()=>retries++,stop:stop);
                    form.Show(); form.Activate(); Application.DoEvents(); panel.PerformLayout(); Application.DoEvents();
                    Check(panel.Page.Key != null && panel.Headline.Text.Length > 0, "real-recovery-page-reached"); pages++;
                    Children(panel);
                    Check(panel.Fits(), "no-horizontal-overflow-or-clipping");
                    if (!panel.Page.Waiting) {
                        Check(panel.Primary.Focused, "primary-has-keyboard-focus");
                        Check(form.SelectNextControl(panel.Primary, true, true, true, true) && panel.Secondary.Focused, "tab-reaches-help");
                        Click(panel.Secondary); Application.DoEvents();
                        var help = panel.Controls.Find("RecoveryHelp",true).Single();
                        Check(help.Visible && panel.HelpOpen, "actual-help-view-reached");
                        Children(help);
                        var address = panel.Controls.Find("RecoveryReplyAddress",true).Single();
                        Check(address.Focused,"help-address-has-focus");
                        panel.SetRetryState(true,true,60000); Application.DoEvents();
                        Check(address.Focused && !panel.Primary.Enabled,"retry-update-cannot-steal-help-focus");
                        var send = panel.Controls.Find("RecoverySend",true).Single();
                        send.Text = "Sent"; Role(send, AccessibleRole.PushButton,"Sent"); Uia(send,ControlType.Button,"Sent",true);
                        Click((LinkLabel)panel.Controls.Find("RecoveryBack",true).Single()); Application.DoEvents();
                        Check(panel.Primary.Focused, "back-restores-primary-focus");
                        Uia(panel.Primary,ControlType.Button,panel.Primary.Text,true,true);
                        Application.DoEvents(); panel.Primary.PerformClick();
                        Check(retries == 1 && !panel.Primary.Enabled, "existing-single-dispatch-guard-preserved");
                    } else {
                        panel.RetryAvailable = true;
                        panel.SetRetryState(true,true,60000); Application.DoEvents();
                        Check(panel.Primary.Visible && panel.Primary.Enabled && panel.Primary.Focused, "waiting-to-primary-focus");
                        Role(panel.Primary,AccessibleRole.PushButton,"Try again"); Uia(panel.Primary,ControlType.Button,"Try again",true);
                        Role(panel.Secondary,AccessibleRole.Link,"Get help");
                        if (panel.Status.Visible) Role(panel.Status,AccessibleRole.StaticText,panel.Status.Text);
                    }
                    panel.Headline.Text = "Updated recovery heading";
                    Role(panel.Headline,AccessibleRole.StaticText,panel.Headline.Text); Uia(panel.Headline,ControlType.Text,panel.Headline.Text);
                    form.Close();
                }
            }
            // Attach after the window is already shown, as on an interrupted live install.
            using (var form = new Form()) {
                form.ShowInTaskbar = false; form.Show(); form.Activate(); Application.DoEvents();
                var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form,"control-lost",new SetupHelp(null),"offline-ux",false,false,retry:()=>{});
                Application.DoEvents(); Check(panel.Primary.Focused,"already-shown-window-focus"); form.Close();
            }
            Check(pages == 20 && uia > 50, "all-pages-and-uia-decisions-reached");
            Console.WriteLine("PASS " + checks + "/" + checks + " checks; " + pages + " pages; " + uia + " actual UIA queries; no browser/engine/network.");
            return 0;
        } catch (Exception error) { Console.WriteLine("FAIL " + error.GetBaseException().Message); return 1; }
    }
}
'@
$fixture=Join-Path $scratch 'uxpolish.cs'
$exe=Join-Path $scratch 'uxpolish.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$framework=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319'
$csc=Join-Path $framework 'csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Accessibility.dll ('/reference:'+(Join-Path $framework 'WPF/UIAutomationClient.dll')) ('/reference:'+(Join-Path $framework 'WPF/UIAutomationTypes.dll')) ('/reference:'+(Join-Path $framework 'WPF/WindowsBase.dll')) $fixture (Join-Path $source 'NativeRecovery.cs') (Join-Path $source 'SetupHelp.cs')
if($LASTEXITCODE -ne 0){throw 'UXPOLISH_NATIVE_COMPILE_FAILED'}
& $exe | Tee-Object -FilePath (Join-Path $Output 'receipt.txt')
if($LASTEXITCODE -ne 0){throw 'UXPOLISH_NATIVE_FAILED'}
