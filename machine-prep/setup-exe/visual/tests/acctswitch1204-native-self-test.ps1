param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'PS51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'FRESH_OUTPUT_REQUIRED' }
$null=New-Item -ItemType Directory -Path $Output
$Output=(Resolve-Path -LiteralPath $Output).Path
# All helpers below are freshly compiled fixtures. Never discover the installed Claude.
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:APPDATA=$Output; $env:LOCALAPPDATA=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=(Resolve-Path (Join-Path $Root 'source/setup-exe')).Path
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$fake=Join-Path $Output 'claude.exe'
$fakeSource=Join-Path $Output 'fake.cs'
@'
using System;
using System.IO;
using System.Threading;
class FakeClaude {
    static int Main(string[] args) {
        string root=AppDomain.CurrentDomain.BaseDirectory;
        string command=String.Join(" ",args), mode=File.ReadAllText(Path.Combine(root,"mode"));
        File.AppendAllText(Path.Combine(root,"calls"),command+"\n");
        // The helper must discard both streams, including a full pipe buffer.
        Console.Write(new string('x',262144)); Console.Error.Write(new string('y',262144));
        if(command=="auth status") return File.Exists(Path.Combine(root,"signed-in"))?0:1;
        if(command!="auth logout") return 91;
        if(mode=="hang") Thread.Sleep(10000);
        if(mode=="failed") return 8;
        if(mode!="lied") File.Delete(Path.Combine(root,"signed-in"));
        return 0;
    }
}
'@ | Set-Content -LiteralPath $fakeSource -Encoding UTF8
& $compiler /nologo /platform:x64 ('/out:'+$fake) $fakeSource
if($LASTEXITCODE -ne 0){throw 'FIXTURE_COMPILE'}
$testSource=Join-Path $Output 'controller.cs'
@'
using System;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;
public static class AccountSwitchFixture {
    public static bool Exited() { return SetupClaudeProcess.AuthProcessesExited; }
    private static void Check(bool value) { if(!value) throw new Exception("ACCOUNT_SWITCH_ASSERTION"); }
    private static ProviderOperation Request() {
        return new ProviderOperation(ControlJson.Obj("v",2,"type","operation-open","run",new string('1',32),
            "lease",new string('2',32),"seq",1,"request",new string('3',32),"operation",new string('4',32),
            "provider","claude","binding",new string('5',64),"mode","browser"));
    }
    private static Tuple<string,string> Take(BlockingCollection<Tuple<string,string>> frames,string step) {
        Tuple<string,string> frame;
        Check(frames.TryTake(out frame,3000)); Check(frame.Item1==step); return frame;
    }
    public static void Run(bool failFirstLogout) {
        int logins=0,logouts=0;
        using(var cancel=new CancellationTokenSource(10000)) {
            var frames=new BlockingCollection<Tuple<string,string>>();
            var auth=new ClaudeBrowserSignIn(token=>{Interlocked.Increment(ref logins);return Task.FromResult("verified");},
                token=>{int n=Interlocked.Increment(ref logouts);return Task.FromResult(!failFirstLogout || n>1);});
            var result=auth.Run(Request(),(step,id)=>frames.Add(Tuple.Create(step,id)),cancel.Token);
            Take(frames,"browser"); var review=Take(frames,"signed-in");
            Check(logins==1 && logouts==0 && !result.IsCompleted);
            Check(!auth.Act(new string('9',32),"switch"));
            Check(auth.Act(review.Item2,"switch")); Check(!auth.Act(review.Item2,"switch"));
            Take(frames,"signing-out");
            if(failFirstLogout) {
                var failure=Take(frames,"logout-failed");
                Check(logins==1 && logouts==1 && !result.IsCompleted);
                Check(!auth.Act(failure.Item2,"continue")); Check(!auth.Act(review.Item2,"continue"));
                Check(auth.Act(failure.Item2,"retry")); Check(!auth.Act(failure.Item2,"retry"));
                Take(frames,"signing-out");
            }
            Take(frames,"browser"); var replacement=Take(frames,"signed-in");
            Check(logins==2 && logouts==(failFirstLogout?2:1) && !result.IsCompleted);
            Check(replacement.Item2!=review.Item2 && !auth.Act(review.Item2,"continue"));
            Check(auth.Act(replacement.Item2,"continue")); Check(!auth.Act(replacement.Item2,"continue"));
            Check(result.Wait(3000) && result.Result.Result=="verified");
        }
    }
    public static void CancelReview() {
        int logins=0,logouts=0;
        var frames=new BlockingCollection<Tuple<string,string>>();
        using(var cancel=new CancellationTokenSource()) {
            var auth=new ClaudeBrowserSignIn(token=>{logins++;return Task.FromResult("verified");},token=>{logouts++;return Task.FromResult(true);});
            var result=auth.Run(Request(),(step,id)=>frames.Add(Tuple.Create(step,id)),cancel.Token);
            Take(frames,"browser"); Take(frames,"signed-in"); cancel.Cancel();
            try { result.GetAwaiter().GetResult(); throw new Exception("CANCEL_NOT_OBSERVED"); }
            catch(OperationCanceledException) { }
            Check(logins==1 && logouts==0);
        }
    }
}
'@ | Set-Content -LiteralPath $testSource -Encoding UTF8
$binary=Join-Path $Output 'native.dll'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupClaudeProcess.cs','SetupHelp.cs') | ForEach-Object { Join-Path $source $_ }
& $compiler /nologo /warn:0 /platform:x64 /target:library ('/out:'+$binary) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $testSource @sources
if($LASTEXITCODE -ne 0){throw 'CONTROLLER_COMPILE'}
$null=[Reflection.Assembly]::LoadFrom($binary)
$passed=0
foreach($mode in @('success','failed','lied','hang')) {
    [IO.File]::WriteAllText((Join-Path $Output 'mode'),$mode)
    [IO.File]::WriteAllText((Join-Path $Output 'signed-in'),'fixture')
    [IO.File]::WriteAllText((Join-Path $Output 'calls'),'')
    $cancel=[Threading.CancellationTokenSource]::new()
    try {
        if($mode -ceq 'hang'){$cancel.CancelAfter(500)}
        $result=$false; $cancelled=$false
        try {$result=[SetupClaudeProcess]::SignOut($fake,$cancel.Token).GetAwaiter().GetResult()}
        catch {if($_.Exception.InnerException -is [OperationCanceledException]){$cancelled=$true}else{throw}}
        $calls=[IO.File]::ReadAllLines((Join-Path $Output 'calls'))
        if(@($calls -ceq 'auth logout').Count -ne 1){throw 'LOGOUT_NOT_REACHED'}
        if($mode -ceq 'success' -and (-not $result -or @($calls -ceq 'auth status').Count -ne 1)){throw 'LOGOUT_PROOF'}
        if($mode -cin @('failed','lied') -and $result){throw 'FALSE_LOGOUT'}
        if($mode -ceq 'hang' -and -not $cancelled){throw 'CANCEL_PROOF'}
        $passed++; Write-Output ('PASS bounded logout '+$mode)
    } finally {$cancel.Dispose()}
    if(-not [AccountSwitchFixture]::Exited()){throw 'AUTH_PROCESS_LEFT_RUNNING'}
}
[AccountSwitchFixture]::Run($false); $passed++; 'PASS switch requires a new account review'
[AccountSwitchFixture]::Run($true); $passed++; 'PASS failed logout cannot authenticate until retry succeeds'
[AccountSwitchFixture]::CancelReview(); $passed++; 'PASS cancelled review cannot log out or publish verification'
Write-Output ('SUMMARY '+$passed+'/'+$passed+' passed')
