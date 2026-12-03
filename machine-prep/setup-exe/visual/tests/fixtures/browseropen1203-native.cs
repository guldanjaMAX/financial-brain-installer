using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
/* BROWSER_DISPATCH */
// Fake OS boundaries: these can never start a process or change the Mac/host clipboard.
static class Clipboard { internal static string Copied; internal static void SetText(string value) { Copied=value; } }
static class Process { internal static int Calls; internal static IDisposable Start(ProcessStartInfo info) { Calls++; throw new Exception("FORBIDDEN_PROCESS"); } }
sealed class ProviderCapability { internal string Operation="fixture-operation"; }
sealed class BrowserWindowProbe {
    Uri browserUri;ProviderCapability browserCapability=new ProviderCapability();
    readonly BrowserDispatch browserDispatch;readonly Func<Uri,bool> browserLauncher;
    internal Action<string,string> BrowserState;
    internal BrowserWindowProbe(Uri uri,Func<Uri,bool> launcher) { browserUri=uri;browserLauncher=launcher;browserDispatch=new BrowserDispatch(OpenBrowser); }
    internal Task<bool> Start() { return OpenBrowserAsync(); }
/* BROWSER_WINDOW_METHODS */
}
public static class BrowserDispatchProbe {
    static int checks;
    static void Check(bool value, string reason) { if (!value) throw new Exception("BROWSER_DISPATCH_"+reason); checks++; }
    public static int Run() {
        var entered=new ManualResetEventSlim();var release=new ManualResetEventSlim();
        int calls=0;string seen=null;ApartmentState apartment=ApartmentState.Unknown;
        var exact=new Uri("https://brain.example.invalid/installer/passkey#attempt=fixture&enroll=installer_fixture");
        var dispatch=new BrowserDispatch(uri=>{
            Interlocked.Increment(ref calls);seen=uri.AbsoluteUri;apartment=Thread.CurrentThread.GetApartmentState();
            entered.Set();if (!release.Wait(5000)) throw new IOException("fixture timeout");return true;
        });
        var first=dispatch.OpenAsync(exact);
        Check(entered.Wait(5000),"actual-launch-entered");
        Check(!first.IsCompleted && dispatch.IsPending,"caller-remains-responsive-during-launch");
        var duplicate=dispatch.OpenAsync(exact);
        Check(Object.ReferenceEquals(first,duplicate) && calls==1,"repeat-click-single-launch");
        Check(seen==exact.AbsoluteUri,"one-time-fragment-preserved");
        Check(apartment==ApartmentState.STA,"shell-on-dedicated-sta");
        release.Set();Check(first.Wait(5000) && first.Result && !dispatch.IsPending,"dispatch-completes");
        var reopened=dispatch.OpenAsync(exact);
        Check(reopened.Wait(5000) && reopened.Result && calls==2,"explicit-retry-after-completion");
        int denied=0;
        var failure=new BrowserDispatch(uri=>{Interlocked.Increment(ref denied);throw new IOException("private synthetic URL must not escape");});
        var failed=failure.OpenAsync(exact);
        Check(failed.Wait(5000) && denied==1,"failure-decision-reached");
        Check(!failed.Result && !failed.IsFaulted,"failure-is-plain-result");
        entered.Reset();release.Reset();int windowCalls=0;
        var window=new BrowserWindowProbe(exact,uri=>{Interlocked.Increment(ref windowCalls);entered.Set();release.Wait(5000);return false;});
        string status=null;window.BrowserState=(operation,value)=>status=value;
        var windowOpen=window.Start();
        Check(entered.Wait(5000) && status=="opening","real-window-launch-reached");
        Check(!window.Control("reopen") && windowCalls==1,"real-window-blocks-double-launch");
        Check(window.Control("copy-link") && Clipboard.Copied==exact.AbsoluteUri,"real-control-copies-exact-one-time-url-while-pending");
        release.Set();Check(windowOpen.Wait(5000) && !windowOpen.Result && status=="failed","real-window-reports-failure");
        Check(!window.Control("verify"),"control-cannot-invent-proof");
        Check(Process.Calls==0,"process-boundary-never-reached");
        return checks;
    }
}
