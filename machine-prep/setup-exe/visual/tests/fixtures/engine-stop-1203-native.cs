using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Compiled with the real SetupTest.cs. Never calls Load, Windows ACL/credential APIs,
// a browser, network, or a product CLI. The real ConPTY engine adapter launches
// only this fixture's synthetic child. All strings and output files are synthetic.
internal static class EngineStopProbe
{
    static int checks;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static void Check(bool value) { if(!value)throw new Exception("ENGINE_STOP_CHECK");checks++; }
    static void Feed(TestEngineDiagnostics d,string text) {var chars=text.ToCharArray();d.Append(chars,chars.Length);}
    static TestSetup Setup(string result,bool continuation) {
        var setup=(TestSetup)Activator.CreateInstance(typeof(TestSetup),BindingFlags.Instance|BindingFlags.NonPublic,null,
            new object[]{null,null,"synthetic-secret-sentinel",null,result,null},null);
        if(continuation)typeof(TestSetup).GetProperty("Journey",BindingFlags.Instance|BindingFlags.NonPublic)
            .SetValue(setup,new Journey(),null);
        return setup;
    }
    sealed class Journey : ITestOwnerJourney {
        public string Folder {get{return null;}}
        public bool ContainsSecret(string text){return false;}
        public object SelectFolder(long revision){throw new NotSupportedException();}
        public object BankValues(string operation){throw new NotSupportedException();}
        public Task OpenEnrollment(System.Windows.Forms.Form owner,string root,Uri address){throw new NotSupportedException();}
        public bool Owns(Uri address){return false;}
        public Task<Dictionary<string,object>> Probe(Uri address){throw new NotSupportedException();}
        public void Dispose(){}
    }
    static Dictionary<string,object> Read(string path) {return Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path));}
    static object[] Lines(Dictionary<string,object> result) {
        var values=new List<object>();foreach(object value in (System.Collections.IEnumerable)result["lines"])values.Add(value);
        return values.ToArray();
    }
    static Dictionary<string,object> Stop(Dictionary<string,object> result) {return (Dictionary<string,object>)result["engineStop"];}
    static void Mapping() {
        Check(TestEngineDiagnostics.ExitClass(null)=="engine-exit-code-unavailable");
        Check(TestEngineDiagnostics.ExitClass(0)=="engine-exit-code-zero");
        foreach(int n in new[]{1,2,125,137,-1})Check(TestEngineDiagnostics.ExitClass(n)=="engine-exit-code-nonzero");
        foreach(uint n in new uint[]{0xC0000005u,0xC0000409u,0xC00000FDu,0xC000001Du,0xC0000374u,0xE0434352u,0xE06D7363u})
            Check(TestEngineDiagnostics.ExitClass(unchecked((int)n))=="engine-exit-code-crash");
        foreach(uint n in new uint[]{0xC0000017u,0xC000009Au,0x8007000Eu})
            Check(TestEngineDiagnostics.ExitClass(unchecked((int)n))=="engine-exit-code-oom");
        Check(TestEngineDiagnostics.ExitClass(unchecked((int)0xC000013Au))=="engine-exit-code-killed");
    }
    static void Recovery(string directory,bool continuation) {
        string path=Path.Combine(directory,continuation?"journey.json":"first.json");
        var setup=Setup(path,continuation);setup.NoteStep("passkey");
        Feed(setup.EngineDiagnostics,"Engine stage passkey\nC:\\synthetic\\private.txt synthetic-secret-sentinel\n"+
            "Engine error setup.ps1:12 DOWNLOAD_HASH\nEngine stage synthetic-secret-sentinel\n");
        setup.EngineDiagnostics.NoteExit(unchecked((int)0xC0000005u));
        setup.EngineDiagnostics.NoteWindowLost();setup.EngineDiagnostics.NoteProcessFailed();
        setup.CompleteRecovery("engine-exited");
        Check(setup.Completed);
        var result=Read(path);var stop=Stop(result);
        Check(Object.Equals(result[continuation?"stoppedReason":"reason"],"recover:engine-exited:at:passkey"));
        Check(Object.Equals(stop["reason"],"engine-exit-code-crash"));
        Check(Object.Equals(stop["window"],"window-lost-seen"));Check(Object.Equals(stop["process"],"process-failed-seen"));
        Check(Object.Equals(stop["log"],"engine-log-written"));TestEngineDiagnostics.Validate(stop);
        foreach(object value in stop.Values)Check(System.Text.RegularExpressions.Regex.IsMatch((string)value,@"\A[a-z][a-z-]{1,63}\z"));
        string sidecar=path+".engine-exit.json",saved=File.ReadAllText(sidecar);
        Check(saved.Contains("Engine stage passkey")&&saved.Contains("DOWNLOAD_HASH"));
        Check(!saved.Contains("private.txt")&&!saved.Contains("synthetic-secret-sentinel")&&!saved.Contains("C:"));
        var lines=Lines(Read(sidecar));Check(lines.Length==4);
        string receipt=File.ReadAllText(path);setup.CompleteRecovery("engine-exited");
        Check(File.ReadAllText(path)==receipt&&File.ReadAllText(sidecar)==saved);
        if(continuation)TestJourneyReceipt.Validate(result);
        int rejected=0;
        foreach(string field in new[]{"reason","window","process","log","path"}) {
            var bad=new Dictionary<string,object>(stop);bad[field]="arbitrary-private-value";
            try {TestEngineDiagnostics.Validate(bad);}catch(InvalidDataException){rejected++;}
        }
        Check(rejected==5);
        if(continuation) {
            var other=Setup(Path.Combine(directory,"forged.json"),true);int attempts=0;bool rejectedSource=false;
            try {attempts++;other.CompleteJourney(result);}catch(InvalidDataException e){rejectedSource=e.Message=="TEST_ENGINE_STOP_SOURCE";}
            Check(attempts==1&&rejectedSource&&!other.Completed&&!File.Exists(Path.Combine(directory,"forged.json")));
            result["stoppedReason"]="recover:control-lost";bool rejectedReason=false;
            try {TestJourneyReceipt.Validate(result);}catch(InvalidDataException e){rejectedReason=e.Message=="TEST_ENGINE_STOP_REASON";}
            Check(rejectedReason);
        }
    }
    static void MetadataWait(string directory) {
        string path=Path.Combine(directory,"metadata-wait.json");var setup=Setup(path,true);
        setup.NoteStep("create");
        const string code="Setup stop-code SETUP_METADATA_INDEX_WAIT";
        Feed(setup.EngineDiagnostics,code+"\n"+code+" private\nSetup stop-code synthetic-secret-sentinel\n");
        setup.CompleteRecovery("metadata-index-wait");
        var receipt=Read(path);TestJourneyReceipt.Validate(receipt);
        Check(Object.Equals(receipt["stoppedReason"],"recover:metadata-index-wait:at:create"));
        var lines=Lines(Read(path+".engine-exit.json"));
        Check(lines.Length==3&&Object.Equals(lines[0],code)&&Object.Equals(lines[1],"[engine output redacted]")&&
            Object.Equals(lines[2],"[engine output redacted]"));
        var stop=SetupStop.Parse("Engine stop create metadata-index-wait -");
        Check(stop!=null&&stop.Check=="metadata-index-wait");
        Check(SetupStop.RecoveryReason("engine-exited",stop)=="metadata-index-wait");
        Check(SetupStop.RecoveryReason("control-lost",stop)=="metadata-index-wait");
        Check(SetupStop.RecoveryReason("active-close",stop)=="active-close");
        var page=RecoveryPage.For("metadata-index-wait",stop);
        Check(page.Key=="metadata-index-wait"&&page.Primary=="Try again"&&page.Body.Contains("saved progress"));
    }
    static void Bounds(string directory) {
        string path=Path.Combine(directory,"bounds.json");var setup=Setup(path,false);
        for(int n=0;n<65;n++)Feed(setup.EngineDiagnostics,"Engine stage create\n");
        Feed(setup.EngineDiagnostics,new string('x',1000000)+"\nEngine stage finish");
        setup.CompleteRecovery("engine-exited");
        var side=Read(path+".engine-exit.json");var lines=Lines(side);
        Check(lines.Length==40&&Object.Equals(side["truncated"],true));
        Check(Object.Equals(lines[38],"[engine output redacted]")&&Object.Equals(lines[39],"Engine stage finish"));
        Check(new FileInfo(path+".engine-exit.json").Length<16384);
        Check(Object.Equals(Stop(Read(path))["reason"],"engine-exit-code-unavailable"));
        Check(Object.Equals(Stop(Read(path))["window"],"window-lost-not-seen"));
        Check(Object.Equals(Stop(Read(path))["process"],"process-failed-not-seen"));
        var concurrent=Setup(Path.Combine(directory,"concurrent.json"),false);
        Parallel.For(0,200,n=>Feed(concurrent.EngineDiagnostics,"Engine stage create\n"));
        concurrent.CompleteRecovery("engine-exited");
        Check(Lines(Read(Path.Combine(directory,"concurrent.json.engine-exit.json"))).Length==40);
    }
    static void SafeCreationFacts(string directory) {
        string path=Path.Combine(directory,"creation-facts.json");var setup=Setup(path,false);
        string[] facts={"Setup cloudflare vectorize create 1 403 10000 http",
            "Setup cloudflare d1 readback 3 200 - not-visible",
            "Engine product-stop vectorize SETUP_CREATION_UNVERIFIED 1"};
        Check(SetupCloudflareFacts.Valid(facts[0])&&EngineOutputTail.ProductStop.IsMatch(facts[2]));
        foreach(string fact in facts)Feed(setup.EngineDiagnostics,fact+"\n");
        foreach(string bad in new[]{facts[0]+" private",facts[0].Replace("403","999"),
            facts[2]+" C:\\private",facts[2].Replace("vectorize","private"),
            "C:\\private\\record.txt", "Engine product-stop vectorize synthetic-secret-sentinel 1"})
            Feed(setup.EngineDiagnostics,bad+"\n");
        setup.CompleteRecovery("engine-exited");Check(setup.Completed);
        var lines=Lines(Read(path+".engine-exit.json"));Check(lines.Length==9);
        Check(Object.Equals(lines[0],"Setup cloudflare vectorize create 403 10000"));
        Check(Object.Equals(lines[1],"Setup cloudflare d1 readback 200 -"));
        Check(Object.Equals(lines[2],facts[2]));
        for(int i=3;i<9;i++)Check(Object.Equals(lines[i],"[engine output redacted]"));
    }
    static void WriteFailure(string directory) {
        string path=Path.Combine(directory,"existing.json");File.WriteAllText(path+".engine-exit.json","synthetic sentinel");
        var setup=Setup(path,true);setup.EngineDiagnostics.NoteExit(1);setup.CompleteRecovery("engine-exited");
        Check(setup.Completed&&Object.Equals(Stop(Read(path))["log"],"engine-log-write-failed"));
        Check(File.ReadAllText(path+".engine-exit.json")=="synthetic sentinel");
        string missing=Path.Combine(directory,"ordinary.json");var normal=Setup(missing,false);normal.CompleteRecovery("control-lost");
        Check(normal.Completed&&!Read(missing).ContainsKey("engineStop")&&!File.Exists(missing+".engine-exit.json"));
        string empty=Path.Combine(directory,"empty.json");var noLogs=Setup(empty,false);noLogs.EngineDiagnostics.NoteExit(0);
        noLogs.CompleteRecovery("engine-exited");Check(Lines(Read(empty+".engine-exit.json")).Length==0);
        Check(Object.Equals(Stop(Read(empty))["reason"],"engine-exit-code-zero"));
    }
    static void RealEngine(string directory) {
        var diagnostics=new TestEngineDiagnostics(null);int callbacks=0,captured=0;bool recordedBeforeCallback=false;
        var launch=new EngineLaunch {
            WorkingDirectory=directory,TestDiagnostics=diagnostics,KillOwnedProcessesOnClose=true,
            Environment=new Dictionary<string,string>{{"HOME",directory},{"USERPROFILE",directory},{"LOCALAPPDATA",directory},
                {"APPDATA",directory},{"TEMP",directory},{"TMP",directory},{"BRAIN_NO_WRANGLER_LOGIN","1"}},
            CaptureTerminal=(text,count)=>Interlocked.Add(ref captured,count),
            ProcessExited=code=> {
                Interlocked.Increment(ref callbacks);
                recordedBeforeCallback=code==2&&Object.Equals(diagnostics.Write(Path.Combine(directory,"callback.json"))["reason"],"engine-exit-code-nonzero");
            }
        };
        var engine=EngineSession.StartAttached(Assembly.GetExecutingAssembly().Location,new[]{"synthetic-child"},launch);
        try {
            Check(engine.DisposeAfterDrain().Wait(TimeSpan.FromSeconds(30)));
            Check(engine.HasExited&&engine.HasDrained&&engine.ExitCode==2);
            Check(callbacks==1&&recordedBeforeCallback&&captured>0);
            var result=diagnostics.Write(Path.Combine(directory,"native-final.json"));
            Check(Object.Equals(result["log"],"engine-log-written"));
            Check(Lines(Read(Path.Combine(directory,"native-final.json.engine-exit.json"))).Length>0);
        } finally { if(!engine.HasExited)engine.StopAttachedProcess(); }
    }
    public static int Main(string[] args) {
        if(args.Length==1&&args[0]=="synthetic-child") {Console.WriteLine("Engine stage passkey");Console.WriteLine("synthetic private output");return 2;}
        try {Mapping();Recovery(args[0],false);Recovery(args[0],true);MetadataWait(args[0]);Bounds(args[0]);SafeCreationFacts(args[0]);WriteFailure(args[0]);
            RealEngine(args[0]);
            Console.WriteLine("PASS "+checks+" native engine-stop checks; network=0; browser=0; credentials=0");return 0;
        } catch {Console.Error.WriteLine("ENGINE_STOP_NATIVE_FAILED");return 1;}
    }
}
