# Offline MAIN Windows host only. Real ProviderSurface -> WebViewProviderWindow, no browser or CLI.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output,
      [Parameter(Mandatory=$true)][string]$WebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw 'STA_REQUIRED' }
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
if (Test-Path -LiteralPath $Output) { throw 'CLOUDFLARE_WAIT_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$harness=@'
using System;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class CloudflareWaitHarness {
    static int checks;
    static void Check(bool pass, string name) {
        Interlocked.Increment(ref checks);
        if (!pass) throw new Exception(name);
        Console.WriteLine("PASS " + name);
    }
    sealed class Window : IProviderWindow {
        internal readonly WebViewProviderWindow Real;
        internal int Opens, Finishes, Launches, Dispatches, FocusRequests;
        internal Window(Form form, string root) {
            Real = new WebViewProviderWindow(form,root,action=>{ Dispatches++; action(); },uri=>{
                Launches++; throw new Exception("BROWSER_FORBIDDEN");
            });
        }
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken token) {
            Opens++;
            Check(uri == null && capability.View == "cloudflare" && capability.Mode == "browser",
                "real Wrangler no-URL open reached");
            return Real.OpenAsync(uri,capability,token);
        }
        public void Finish(bool verified) {
            Finishes++;
            // Exercise the real finish path without asking Windows to focus a test window.
            typeof(WebViewProviderWindow).GetField("foreground",BindingFlags.Instance|BindingFlags.NonPublic)
                .SetValue(Real,new SetupForeground(()=>{},()=>{ FocusRequests++; return true; },()=>{}));
            Real.Finish(verified);
        }
    }
    static void Run(string root, bool cancel) {
        using (var form = new Form()) using (var trustedWait = new Panel { Name = "TrustedWebViewWait" }) {
            // A control identity marker stands in for the already-running branded WebView.
            // This test never creates a WebView2 instance or launches a browser/runtime.
            form.Controls.Add(trustedWait);
            var window = new Window(form,root);
            var now = new DateTimeOffset(2030,1,1,0,0,0,TimeSpan.Zero);
            var surface = new ProviderSurface(window,()=>now);
            string id = new string('a',32), binding = new string('b',64);
            var request = new ProviderOperation(ControlJson.Obj("v",2,"type","operation-open","run",id,"lease",id,
                "seq",1,"request",id,"operation",id,"provider","cloudflare","mode","browser","binding",binding));
            var proof = new TaskCompletionSource<VerifiedOperationResult>(TaskCreationOptions.RunContinuationsAsynchronously);
            var verificationEntered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            int openings=0,verifiers=0;
            surface.Opening += operation=>openings++;
            surface.Register(new ProviderCapability(id,"cloudflare",binding,"browser",new Uri("https://dash.cloudflare.com/"),
                null,now.AddMinutes(15),(operation,token)=>{ Interlocked.Increment(ref verifiers); verificationEntered.SetResult(true); return proof.Task; }));
            var result = surface.OpenAsync(request);
            var start = surface.StartAsync(request);
            Check(openings==1 && window.Opens==0 && !start.IsCompleted,"active operation waits for the owner button");
            Check(surface.Authorize(id),"owner button authorizes the active operation");
            Check(start.Wait(5000),"Wrangler start receives its open acknowledgement");
            start.GetAwaiter().GetResult();
            Check(window.Opens==1 && window.Dispatches==1,"real native open executed once");
            Check(form.Controls.Count==1 && Object.ReferenceEquals(form.Controls[0],trustedWait) && !trustedWait.IsDisposed,
                "branded wait control remains the sole host control");
            Check(typeof(WebViewProviderWindow).GetField("surface",BindingFlags.Instance|BindingFlags.NonPublic)
                .GetValue(window.Real)==null,"no native provider panel overlays the trusted wait page");
            Check(window.Launches==0,"Wrangler owns browser dispatch; host launches nothing");
            Check(verificationEntered.Task.Wait(5000) && verifiers==1 && !result.IsCompleted,
                "verification reached and still requires bound account proof");
            if (cancel) surface.Cancel();
            else proof.SetResult(new VerifiedOperationResult(request,"verified","none"));
            Check(result.Wait(5000),"provider completes without a hidden wait");
            Check(result.GetAwaiter().GetResult().Result==(cancel ? "cancelled" : "verified"),"bound provider outcome preserved");
            Check(window.Finishes==1 && form.Controls.Count==1 && !trustedWait.IsDisposed,
                "finishing preserves the branded control");
            Check(window.FocusRequests==(cancel ? 0 : 1),"focus restoration remains verification-only");
        }
    }
    [STAThread] static int Main(string[] args) {
        try {
            Run(args[0],false); Run(args[0],true);
            Console.WriteLine("SUMMARY " + checks + "/26 Cloudflare native wait checks passed");
            return checks==26 ? 0 : 1;
        } catch (Exception error) { Console.WriteLine("FAIL " + error.GetBaseException().Message); return 1; }
    }
}
'@
$fixture=Join-Path $Output 'cloudflare-wait.cs'
$exe=Join-Path $Output 'cloudflare-wait.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$sources=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs','SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs') | ForEach-Object { Join-Path $source $_ }
foreach ($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    Copy-Item -LiteralPath (Join-Path $WebViewSdk $name) -Destination $Output
}
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.Core.dll')) ('/reference:'+(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.WinForms.dll')) $fixture @sources
if ($LASTEXITCODE -ne 0) { throw 'CLOUDFLARE_WAIT_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'CLOUDFLARE_WAIT_FAILED' }
