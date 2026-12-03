# Real browser-failure UI with injected dispatch denial. No WebView instance/browser/provider/CLI starts.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output,
      [Parameter(Mandatory=$true)][string]$WebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw 'STA_REQUIRED' }
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
if (Test-Path -LiteralPath $Output) { throw 'PROVIDER_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$harness=@'
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
internal static class RecoveryProviderHarness {
    static int checks;
    static void Pump(Task task) {
        var timer=System.Diagnostics.Stopwatch.StartNew();
        while (!task.IsCompleted && timer.ElapsedMilliseconds < 5000) { Application.DoEvents(); Thread.Sleep(1); }
        if (!task.IsCompleted) throw new Exception("BROWSER_LAUNCH_TIMEOUT");
        task.GetAwaiter().GetResult();
    }
    static void WaitBrowser(Func<bool> ready) {
        var timer=System.Diagnostics.Stopwatch.StartNew();
        while (!ready() && timer.ElapsedMilliseconds<5000) { Application.DoEvents(); Thread.Sleep(1); }
        if (!ready()) throw new Exception("BROWSER_UI_TIMEOUT");
    }

    static void Check(bool pass) { checks++; if (!pass) throw new Exception("PROVIDER_CHECK_" + checks); }
    static void Click(LinkLabel link) {
        typeof(LinkLabel).GetMethod("OnLinkClicked",BindingFlags.Instance|BindingFlags.NonPublic)
            .Invoke(link,new object[] { new LinkLabelLinkClickedEventArgs(new LinkLabel.Link()) });
    }
    [STAThread] static int Main(string[] args) {
        try {
            foreach (bool throws in new[] { false,true }) using (var form = new Form()) {
                form.ClientSize = new System.Drawing.Size(800,552); form.ShowInTaskbar = false;
                int attempts=0,cancels=0,proofs=0;
                var cap = new ProviderCapability(new string('a',32),"google",new string('b',64),"browser",
                    new Uri("https://provider.example.invalid/"),null,new DateTimeOffset(2030,1,1,0,0,0,TimeSpan.Zero),
                    (operation,token)=>{ proofs++;throw new Exception("PROOF_MUST_NOT_RUN"); });
                var window = new WebViewProviderWindow(form,args[0],action=>action(),uri=>{
                    attempts++; if (throws && attempts==1) throw new IOException("FIXTURE_DENIAL");return attempts>1;
                });
                window.Cancel=()=>cancels++;
                Pump(window.OpenAsync(new Uri("https://provider.example.invalid/sign-in"),cap,CancellationToken.None));
                WaitBrowser(()=>form.Controls.OfType<RecoveryPagePanel>().Any());
                form.Show(); Application.DoEvents();
                var panel=form.Controls.OfType<RecoveryPagePanel>().Single();
                Check(attempts==1 && proofs==0 && panel.Page.Key=="browser");
                Check(panel.Primary.Text=="Open sign-in page" && panel.Secondary.Text=="Copy sign-in link" && panel.Fits());
                Check(panel.Controls.OfType<Button>().Count(button=>button.Visible)==1);
                panel.Primary.PerformClick();
                var reopened=System.Diagnostics.Stopwatch.StartNew();
                while (attempts<2 && reopened.ElapsedMilliseconds<5000) { Application.DoEvents(); Thread.Sleep(1); }
                Check(attempts==2 && proofs==0);
                // Copy itself uses the existing Clipboard path; leave MAIN's clipboard unchanged in this test.
                Check(!window.Control("verify") && attempts==2 && proofs==0);
                Click((LinkLabel)panel.Controls.Find("ProviderCancel",true).Single()); Check(cancels==1);
                window.Finish(false); Check(form.Controls.Count==0 && proofs==0);
                form.Close();
            }
            Console.WriteLine("PASS " + checks + "/" + checks + " real provider failure/reopen/cancel checks");return 0;
        } catch(Exception error) { Console.WriteLine("FAIL " + error.GetBaseException().Message);return 1; }
    }
}
'@
$fixture=Join-Path $Output 'recovery-provider.cs'
$exe=Join-Path $Output 'recovery-provider.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$sources=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs','SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs') | ForEach-Object { Join-Path $source $_ }
foreach ($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    Copy-Item -LiteralPath (Join-Path $WebViewSdk $name) -Destination $Output
}
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.Core.dll')) ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.WinForms.dll')) $fixture @sources
if ($LASTEXITCODE -ne 0) { throw 'PROVIDER_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'PROVIDER_FAILED' }
