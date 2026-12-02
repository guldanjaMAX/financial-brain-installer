# Windows PowerShell 5.1 / .NET Framework only. No WebView, browser, engine, CLI, credentials or network.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
if (@(Get-ChildItem -LiteralPath $Output -Filter '*.png').Count -gt 0) { throw 'RENDER_OUTPUT_MUST_BE_FRESH' }
$scratch=[IO.Directory]::CreateDirectory((Join-Path $Output 'native-test-home')).FullName
$env:HOME=$scratch;$env:USERPROFILE=$scratch;$env:LOCALAPPDATA=$scratch;$env:APPDATA=$scratch
$env:TEMP=$scratch;$env:TMP=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$harness=@'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
internal static class RecoveryRenderHarness {
    static int checks, renders;
    static void Check(bool pass, string name) { checks++; if (!pass) throw new Exception(name); }
    static void Click(LinkLabel link) {
        typeof(LinkLabel).GetMethod("OnLinkClicked", BindingFlags.Instance | BindingFlags.NonPublic)
            .Invoke(link, new object[] { new LinkLabelLinkClickedEventArgs(new LinkLabel.Link()) });
    }
    [STAThread] static int Main(string[] args) {
        try {
            Application.EnableVisualStyles();
            string[] reasons = { "setup-interrupted", "tools-timeout", "installed-brain", "browser-dispatch-failed", "network", "control-lost" };
            string[] keys = { "welcome", "tools", "older", "browser", "network", "unexpected" };
            string[] titles = { "Let's pick up where you left off", "This step is taking longer than usual", "We found an older setup on this computer", "Your browser didn't open", "You're offline for a moment", "Something didn't go as planned" };
            foreach (string reason in reasons) Check(SetupFacts.Reason(reason), "typed-reason-" + reason);
            var paused = RecoveryPage.For("owner-paused", SetupStop.Create("welcome", "owner-approval"), "fresh");
            Check(paused.Key == "owner-paused" && paused.Headline == "Setup is paused" &&
                paused.Body == "You paused Setup. Continue when you are ready." && paused.Primary == "Continue setup",
                "deliberate-pause-reaches-calm-page");
            Check(paused.Saved == NativeSetupProgress.Summary("fresh") && !paused.Waiting,
                "deliberate-pause-does-not-invent-saved-work");
            Check(RecoveryPage.For("reopen").Key == "welcome", "reopen-map");
            Check(RecoveryPage.For("previous-brain").Key == "older", "previous-map");
            Check(RecoveryPage.For("installed-manifest-unsafe").Key == "older", "unsafe-map");
            Check(RecoveryPage.For("offline").Key == "network", "offline-map");
            Check(RecoveryPage.For("control-lost",SetupStop.Create("cloudflare","browser-dispatch")).Key == "browser", "typed-browser-map");
            Check(RecoveryPage.For("control-lost",SetupStop.Create("first-files","network")).Key == "network", "typed-network-map");
            Check(RecoveryPage.For("unknown-fixture").Key == "unexpected", "unknown-map");
            var tools = SetupStop.Parse("Engine stop tools tools-timeout -");
            Check(tools != null && RecoveryPage.For("control-lost", tools).Key == "tools", "typed-tools-precedence");
            var stale = SetupStop.Parse("Engine stop prepare installed-manifest-unsafe -");
            Check(stale != null && RecoveryPage.For("control-lost", stale).Key == "older", "typed-stale-precedence");
            var installed = SetupStop.Parse("Engine stop prepare installed-brain -");
            Check(installed != null && RecoveryPage.For("control-lost", installed).Key == "older", "real-producer-selects-older-page");
            using (var installedForm = new Form()) {
                int installedRetries = 0;
                var installedPanel = (RecoveryPagePanel)NativeRecovery.AttachPanel(installedForm,"control-lost",new SetupHelp(null),"fixture-build",false,false,
                    engineOutput:new[] { "Engine stop prepare installed-brain -" }, retry:()=>installedRetries++);
                installedForm.ShowInTaskbar = false; installedForm.Show(); Application.DoEvents();
                Check(installedPanel.Page.Key == "older" && installedPanel.Instruction.Text == NativeRecovery.Instruction("installed-brain"), "real-stop-frame-reaches-visible-page");
                Check(installedPanel.Primary.Text == "Try again" && !installedPanel.Instruction.Text.Contains("set aside"), "blocked-page-copy-and-action");
                installedPanel.Primary.PerformClick(); installedPanel.Primary.PerformClick();
                Check(installedRetries == 1 && !installedPanel.Primary.Enabled, "installed-stop-retries-once-without-fresh-install-override");
                installedForm.Close();
            }
            Check(RecoveryPage.For("control-lost", SetupStop.Create("prepare", "manifest")).Key == "unexpected", "generic-manifest-not-misclassified");
            Check(SetupStop.Parse("Engine stop prepare installed-manifest-unsafe /private-data") == null, "raw-data-not-a-stop");
            Check(RecoveryPage.For("control-lost", checkpoint: "fresh").Saved == NativeSetupProgress.Summary("fresh"), "no-false-save-claim");
            Check(RecoveryPage.For("control-lost", checkpoint: "safe-continuation", storageFailed: true).Saved.Contains("could not save"), "storage-failure-visible");
            for (int page = 0; page < reasons.Length; page++) {
                var model = RecoveryPage.For(reasons[page], checkpoint: "safe-continuation");
                Check(model.Key == keys[page] && model.Headline == titles[page], "page-map-" + page);
                foreach (float dpi in new[] { 1f, 1.25f, 1.5f }) {
                    // Logical 800x552 at each DPI, plus the two constrained physical window sizes.
                    Size[] sizes = { new Size((int)(800*dpi),(int)(552*dpi)), new Size(784,513), new Size(1366,768) };
                    for (int size = 0; size < sizes.Length; size++) using (var form = new Form()) {
                        form.AutoScaleMode = AutoScaleMode.None; form.FormBorderStyle = FormBorderStyle.None;
                        form.ClientSize = sizes[size]; form.ShowInTaskbar = false;
                        var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form, reasons[page], new SetupHelp(null),
                            "fixture-build", false, false, checkpoint: "safe-continuation", retry: () => {});
                        panel.RenderScale = dpi;
                        form.Show(); panel.PerformLayout(); Application.DoEvents();
                        Check(panel.ClientSize == sizes[size], "requested-viewport");
                        Check(panel.Headline.Text == titles[page] && !String.IsNullOrEmpty(panel.Instruction.Text) &&
                            !String.IsNullOrEmpty(panel.Saved.Text), "text-present");
                        int primary = panel.Controls.OfType<Button>().Count(button => button.Visible);
                        Check(primary == (model.Waiting ? 0 : 1), "single-primary");
                        Check(panel.Fits(), "no-clipping-page-" + page + "-dpi-" + dpi + "-size-" + size);
                        using (var image = new Bitmap(panel.Width, panel.Height)) {
                            image.SetResolution(96*dpi,96*dpi); panel.DrawToBitmap(image, panel.ClientRectangle);
                            string file = (page+1) + "-" + keys[page] + "-" + (int)(dpi*100) + "-" + sizes[size].Width + "x" + sizes[size].Height + "-" + size + ".png";
                            image.Save(Path.Combine(args[0],file),ImageFormat.Png); renders++;
                        }
                        form.Close();
                    }
                }
            }
            using (var form = new Form()) {
                form.ClientSize = new Size(800,552); form.ShowInTaskbar = false;
                var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form,"control-lost",new SetupHelp(null),"fixture-build",false,false,
                    stop:SetupStop.Parse("Engine stop first-files first-files-timeout -"));
                Check(panel.Instruction.Text.Contains("15 minutes") && panel.Instruction.Text.Contains("does not mean your files are ready"),
                    "specific-first-files-warning-survives-generic-stop");
                Check(!panel.Primary.Enabled,"missing-retry-callback-never-dispatches");
            }
            int retries = 0;
            using (var form = new Form()) {
                form.ClientSize = new Size(800,552); form.ShowInTaskbar = false;
                var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form,"control-lost",new SetupHelp(null),"fixture-build",true,false,retry:()=>retries++);
                form.Show(); Application.DoEvents();
                Check(!panel.Primary.Enabled && retries == 0, "active-helper-disables-retry");
                Click(panel.Secondary);
                Check(form.Controls.Find("RecoveryHelp",true).Single().Visible &&
                    form.Controls.Find("RecoveryNote",true).Single().Visible, "help-note-review-reached");
                Check(!form.Controls.Find("RecoveryClose",true).Single().Enabled, "active-helper-disables-close");
                NativeRecovery.EngineStopped(form);
                Check(form.Controls.Find("RecoveryClose",true).Single().Enabled, "drain-enables-close");
                form.Close();
            }
            using (var form = new Form()) {
                form.ClientSize = new Size(800,552); form.ShowInTaskbar = false;
                var panel = (RecoveryPagePanel)NativeRecovery.AttachPanel(form,"setup-interrupted",new SetupHelp(null),"fixture-build",false,false,retry:()=>retries++);
                form.Show(); Application.DoEvents(); panel.Primary.PerformClick(); panel.Primary.PerformClick();
                Check(retries == 1 && !panel.Primary.Enabled, "single-reviewed-retry-dispatch");
                form.Close();
            }
            Check(renders == 54,"render-count");
            string receipt = "PASS " + checks + "/" + checks + " native checks; " + renders + " PNGs. No WebView/engine/browser started.";
            File.WriteAllText(Path.Combine(args[0],"render-receipt.txt"),receipt);
            Console.WriteLine(receipt); return 0;
        } catch (Exception error) { Console.WriteLine("FAIL " + error.GetBaseException().Message); return 1; }
    }
}
'@
$fixture=Join-Path $scratch 'recovery-render.cs'
$exe=Join-Path $scratch 'recovery-render.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixture (Join-Path $source 'NativeRecovery.cs') (Join-Path $source 'SetupHelp.cs')
if ($LASTEXITCODE -ne 0) { throw 'RECOVERY_RENDER_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'RECOVERY_RENDER_FAILED' }
