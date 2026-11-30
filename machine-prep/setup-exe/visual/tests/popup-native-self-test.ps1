param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
# Host-only: Windows PowerShell 5.1. No browser, credential lookup or provider traffic.
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path (Resolve-Path $Root).Path 'source/setup-exe'
$null=New-Item -ItemType Directory -Force -Path $Output
$harness=@'
using System;
using System.Threading;
using System.Threading.Tasks;
internal static class PopupHarness {
    private static int checks;
    private static void Check(bool result) { checks++; if (!result) throw new Exception("POPUP_CHECK_" + checks); }
    private sealed class Window : IProviderWindow, IProviderControls {
        internal int Opens, Controls, Requests, Flashes, Finishes;
        internal bool AllowFocus;
        private readonly SetupForeground foreground;
        internal Window() { foreground = new SetupForeground(() => {}, () => { Requests++; return AllowFocus; }, () => Flashes++); }
        public Task OpenAsync(Uri uri, ProviderCapability cap, CancellationToken token) { Opens++; return Task.FromResult(true); }
        public bool Control(string action) { Controls++; return true; }
        public void Finish(bool verified) { Finishes++; if (verified) { foreground.AfterVerified(); foreground.AfterVerified(); } }
    }
    private static ProviderOperation Operation(string provider) {
        return new ProviderOperation(ControlJson.Obj("v",2,"type","operation-open","run",new string('1',32),
            "lease",new string('2',32),"seq",1,"request",new string('3',32),"operation",new string('4',32),
            "provider",provider,"binding",new string('5',64),"mode","browser"));
    }
    private static void Arm(string provider, bool cancel, bool focus) {
        var window = new Window { AllowFocus = focus };
        var clock = new DateTimeOffset(2026,1,1,0,0,0,TimeSpan.Zero);
        var surface = new ProviderSurface(window, () => clock);
        var request = Operation(provider);
        int verifiedCalls = 0;
        var proof = new TaskCompletionSource<VerifiedOperationResult>();
        surface.Register(new ProviderCapability(request.Operation, provider, request.Binding, "browser",
            new Uri("https://provider.example.invalid/"), null, clock.AddSeconds(30),
            (item, token) => { Interlocked.Increment(ref verifiedCalls); return proof.Task; }));
        Check(surface.CanOpen(request));
        var result = surface.OpenAsync(request);
        Check(surface.Authorize(request.Operation));
        surface.NavigateAsync(request,"https://provider.example.invalid/consent").GetAwaiter().GetResult();
        Check(SpinWait.SpinUntil(() => verifiedCalls == 1, 2000));
        Check(window.Opens == 1 && !result.IsCompleted);
        Check(!surface.Control(request.Operation,new string('9',32),request.Binding,"copy-link"));
        Check(!surface.Control(request.Operation,(string)request.Frame["request"],new string('9',64),"reopen"));
        Check(!surface.Control(request.Operation,(string)request.Frame["request"],request.Binding,"verify"));
        Check(window.Controls == 0 && verifiedCalls == 1 && !result.IsCompleted);
        Check(surface.Control(request.Operation,(string)request.Frame["request"],request.Binding,"copy-link"));
        Check(surface.Control(request.Operation,(string)request.Frame["request"],request.Binding,"reopen"));
        Check(window.Controls == 2 && !result.IsCompleted);
        if (cancel) Check(surface.Control(request.Operation,(string)request.Frame["request"],request.Binding,"cancel"));
        else proof.SetResult(new VerifiedOperationResult(request,"verified","none"));
        Check(result.Wait(2000));
        Check(result.Result.Result == (cancel ? "cancelled" : "verified"));
        Check(window.Finishes == 1 && window.Requests == (cancel ? 0 : 1) && window.Flashes == (!cancel && !focus ? 1 : 0));
        Check(!surface.Control(request.Operation,(string)request.Frame["request"],request.Binding,"copy-link"));
        Check(window.Controls == 2);
    }
    public static int Main() {
        try {
            foreach (string provider in new[] {"cloudflare","google","claude"}) {
                Arm(provider,false,true); Arm(provider,false,false); Arm(provider,true,true);
            }
            Console.WriteLine("PASS " + checks + " native assertions"); return 0;
        } catch (Exception) { Console.WriteLine("FAIL native popup harness at assertion " + checks); return 1; }
    }
}
'@
$fixtureCs=Join-Path $Output 'popup-harness.cs'
$exe=Join-Path $Output 'popup-harness.exe'
[IO.File]::WriteAllText($fixtureCs,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=0
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixtureCs @sources
if ($global:LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE' }
& $exe
exit $global:LASTEXITCODE
