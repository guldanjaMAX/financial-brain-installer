param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path (Resolve-Path -LiteralPath $Root).Path 'source/setup-exe'
$fixture=@'
using System;
using System.Threading;
using System.Threading.Tasks;

public static class CloudflareReturnFixture
{
    private sealed class Window : IProviderWindow
    {
        internal int Opens, Restores, FocusRequests, Flashes;
        internal readonly SetupForeground Focus;
        internal Window(bool canFocus) {
            Focus = new SetupForeground(() => Restores++, () => { FocusRequests++; return canFocus; }, () => Flashes++);
        }
        public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken token) {
            if (uri != null) throw new InvalidOperationException("FIXTURE_BROWSER_FORBIDDEN");
            Opens++;
            return Task.FromResult(true);
        }
        public void Finish(bool verified) { if (verified) { Focus.AfterVerified(); Focus.AfterVerified(); } }
    }
    private static void Check(bool condition, string name) {
        if (!condition) throw new InvalidOperationException(name);
        Console.WriteLine("PASS " + name);
    }
    public static void Run(bool canFocus, bool cancelled)
    {
        string id = new string('a', 32), binding = new string('b', 64);
        var request = new ProviderOperation(ControlJson.Obj("v", 2, "type", "operation-open", "run", id, "lease", id,
            "seq", 1, "request", id, "operation", id, "provider", "cloudflare", "mode", "browser", "binding", binding));
        var window = new Window(canFocus);
        var surface = new ProviderSurface(window, () => DateTimeOffset.UtcNow);
        var proof = new TaskCompletionSource<VerifiedOperationResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        surface.Register(new ProviderCapability(id, "cloudflare", binding, "browser",
            new Uri("https://dash.cloudflare.com/"), null, DateTimeOffset.UtcNow.AddSeconds(5), (operation, token) => proof.Task));
        var result = surface.OpenAsync(request);
        var start = surface.StartAsync(request);
        Check(window.Opens == 0 && !start.IsCompleted, "waits for the Setup button");
        Check(surface.Authorize(id), "accepts the active Setup button");
        start.GetAwaiter().GetResult();
        Check(window.Opens == 1 && window.FocusRequests == 0, "waits for account proof before returning");
        if (cancelled) surface.Cancel();
        else proof.SetResult(new VerifiedOperationResult(request, "verified", "none"));
        Check(result.GetAwaiter().GetResult().Result == (cancelled ? "cancelled" : "verified"), "returns the bound result");
        Check(cancelled ? window.Restores == 0 && window.FocusRequests == 0 && window.Flashes == 0 :
            window.Restores == 1 && window.FocusRequests == 1 && window.Flashes == (canFocus ? 0 : 1),
            cancelled ? "no focus request on cancel" : canFocus ? "restores once" : "flashes once when Windows denies focus");
    }
}
'@
# Compile separate C# sources as one headless test assembly.
$testFile=Join-Path ([IO.Path]::GetTempPath()) ('cloudflare-return-'+[Guid]::NewGuid().ToString('N')+'.cs')
try {
    [IO.File]::WriteAllText($testFile,$fixture)
    $paths=@('SetupBroker.cs','ProviderSurface.cs','ConPtyEngine.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
    $compiler=New-Object CodeDom.Compiler.CompilerParameters
    $compiler.GenerateInMemory=$true
    $compiler.CompilerOptions='/nowarn:0649'
    $compiler.ReferencedAssemblies.AddRange(@('System.dll','System.Core.dll','System.Windows.Forms.dll','System.Drawing.dll','System.Web.Extensions.dll','System.Net.Http.dll'))
    $null=Add-Type -Path ($paths + $testFile) -CompilerParameters $compiler
    [CloudflareReturnFixture]::Run($true,$false)
    [CloudflareReturnFixture]::Run($false,$false)
    [CloudflareReturnFixture]::Run($true,$true)
    Write-Host 'SUMMARY 15/15 Cloudflare return checks passed'
} finally { Remove-Item -LiteralPath $testFile -ErrorAction SilentlyContinue }
