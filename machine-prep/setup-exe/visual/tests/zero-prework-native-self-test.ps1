# Windows PowerShell 5.1. Compile the real service with fake availability and page launchers.
# No browser, provider, Brain, credential helper, registry or Windows Settings call occurs.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$null=New-Item -ItemType Directory -Force -Path $Output
$fixture=Join-Path $Output 'PreworkProbe.cs'
$program=@'
using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
internal static class PreworkProbe {
    private static int count;
    private static readonly string Run = new string('a',32);
    private static Dictionary<string,object> Obj(params object[] pairs) {
        var value = new Dictionary<string,object>();
        for (int i=0;i<pairs.Length;i+=2) value.Add((string)pairs[i],pairs[i+1]);
        return value;
    }
    private static Dictionary<string,object> Read(object value) {
        if (value == null) throw new Exception("EXPECTED_OFFER");
        var json = new JavaScriptSerializer();
        return json.Deserialize<Dictionary<string,object>>(json.Serialize(value));
    }
    private static void Check(bool condition, string name) {
        if (!condition) throw new Exception(name);
        count++; Console.WriteLine("PASS " + name);
    }
    private static Dictionary<string,object> At(SetupPrework service, string stage, string account = null) {
        return Read(service.Observe(Obj("type","prompt","key",stage,"context",Obj("accountId",account))));
    }
    private static Dictionary<string,object> Action(Dictionary<string,object> offer,string action) {
        return Obj("type","prework-action","run",Run,"scope",offer["scope"],"request",Guid.NewGuid().ToString("N"),"action",action);
    }
    private static async Task Verify() {
        int probes=0;
        var opened=new List<string>();
        string readiness="ready";
        var service=new SetupPrework(Run,()=>{probes++;return Task.FromResult(readiness);},target=>opened.Add(target));
        var offer=At(service,"passkey.choice");
        foreach (string value in new[]{"ready","needs-pin","unavailable","check-error","unexpected"}) {
            readiness=value;
            int before=probes;
            var result=Read(await service.ActAsync(Action(offer,"hello-check")));
            Check(probes==before+1 && (string)result["hello"]==(value=="unexpected"?"check-error":value),"availability-"+value);
        }
        var pin=Read(await service.ActAsync(Action(offer,"pin-settings")));
        Check(opened.Count==1 && opened[0]=="ms-settings:signinoptions" && (string)pin["hello"]=="unknown","pin-launch-does-not-prove-readiness");
        var exact=new string('b',32);
        offer=At(service,"cloudflare.paid",exact);
        var approved=Action(offer,"workers-upgrade");
        var paid=Read(await service.ActAsync(approved));
        Check(opened.Count==2 && opened[1]=="https://dash.cloudflare.com/?to=/"+exact+"/workers/plans" && (string)paid["result"]=="opened","exact-account-launch-without-billing-proof");
        int decisions=service.Decisions;
        Check(await service.ActAsync(approved)==null && service.Decisions==decisions+1 && opened.Count==2,"replay-reached-and-no-second-launch");
        foreach (string invalid in new[]{exact.ToUpperInvariant()," "+exact,exact+" ","not-an-account"}) {
            offer=At(service,"cloudflare.paid",invalid);
            decisions=service.Decisions;
            Check(await service.ActAsync(Action(offer,"workers-upgrade"))==null && service.Decisions==decisions+1 && opened.Count==2,"invalid-account-reached");
        }
        foreach (var row in new[]{new[]{"claude-open","claude-plans","https://claude.com/pricing"},
            new[]{"cloudflare-open","cloudflare-create","https://dash.cloudflare.com/sign-up"},
            new[]{"google-open","google-create","https://accounts.google.com/signup"},
            new[]{"passkey.choice","pin-enroll","ms-settings:signinoptions-launchpinenrollment"},
            new[]{"claude-open","claude-account","https://claude.ai/"},
            new[]{"cloudflare-open","cloudflare-security","https://dash.cloudflare.com/profile/authentication"},
            new[]{"google-open","google-security","https://myaccount.google.com/security"}}) {
            offer=Read(service.Observe(Obj("type","view","key",row[0])));
            int before=opened.Count;
            var result=Read(await service.ActAsync(Action(offer,row[1])));
            Check(opened.Count==before+1 && opened[before]==row[2] && (string)result["result"]=="opened","official-page-"+row[1]);
            int beforeReject=opened.Count;
            var denied=At(service,"passkey.start");
            if(row[1]=="pin-enroll") denied=At(service,"claude-open");
            decisions=service.Decisions;
            Check(await service.ActAsync(Action(denied,row[1]))==null && service.Decisions==decisions+1 && opened.Count==beforeReject,"other-stage-reached-"+row[1]);
        }
        offer=At(service,"passkey.choice");
        int launches=opened.Count;
        foreach (string attack in new[]{"foreign-run","stale-scope","extra-field","wrong-action"}) {
            var frame=Action(offer,"pin-settings");
            if(attack=="foreign-run") frame["run"]=new string('c',32);
            if(attack=="stale-scope") frame["scope"]=new string('c',32);
            if(attack=="extra-field") frame.Add("url","https://example.invalid/");
            if(attack=="wrong-action") frame["action"]="workers-upgrade";
            decisions=service.Decisions;
            Check(await service.ActAsync(frame)==null && service.Decisions==decisions+1 && opened.Count==launches,attack+"-reached");
        }
        var unavailable=new SetupPrework(Run,()=>Task.FromResult("ready"),target=>{throw new Exception("FIXTURE_OPEN_FAILED");});
        offer=At(unavailable,"passkey.choice");
        Check((string)Read(await unavailable.ActAsync(Action(offer,"pin-settings")))["result"]=="open-failed","launch-failure-visible");
        var delayed=new TaskCompletionSource<string>();
        var race=new SetupPrework(Run,()=>delayed.Task,target=>opened.Add(target));
        offer=At(race,"passkey.choice");
        var pending=race.ActAsync(Action(offer,"hello-check"));
        decisions=race.Decisions;
        Check(await race.ActAsync(Action(offer,"pin-settings"))==null && race.Decisions==decisions+1 && !pending.IsCompleted,"concurrent-action-reached");
        race.Observe(Obj("type","consumed"));
        var fresh=At(race,"passkey.start");
        int beforeFresh=opened.Count;
        Check(await race.ActAsync(Action(fresh,"pin-settings"))!=null && opened.Count==beforeFresh+1,"new-stage-action-not-blocked-by-old-probe");
        delayed.SetResult("ready");
        Check(await pending==null,"stale-availability-never-completes-next-stage");
        Console.WriteLine("SUMMARY "+count+"/"+count+" passed");
    }
    public static int Main() { try { Verify().GetAwaiter().GetResult(); return 0; } catch(Exception error) { Console.Error.WriteLine(error.Message); return 1; } }
}
'@
[IO.File]::WriteAllText($fixture,$program,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe=Join-Path $Output 'PreworkProbe.exe'
& $csc /nologo /target:exe ('/out:'+$exe) /reference:System.Web.Extensions.dll (Join-Path $PSScriptRoot '../source/setup-exe/SetupPrework.cs') $fixture
if ($LASTEXITCODE -ne 0) { throw 'PREWORK_COMPILE_FAILED' }
& $exe
if ($LASTEXITCODE -ne 0) { throw 'PREWORK_NATIVE_PROBE_FAILED' }
