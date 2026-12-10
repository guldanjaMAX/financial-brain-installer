#if SETUP_TEST
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

internal interface ITestOwnerJourney : IDisposable
{
    string Folder { get; }
    object SelectFolder(long revision);
    bool ContainsSecret(string text);
    object BankValues(string operation);
    System.Threading.Tasks.Task OpenEnrollment(System.Windows.Forms.Form owner,string root,Uri address);
    bool Owns(Uri address);
    System.Threading.Tasks.Task<Dictionary<string,object>> Probe(Uri address);
}

// This file is a compiler input only for -TestBuild. No ambient input enables it.
internal sealed class TestSetup
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    internal static TestSetup Active;
    internal readonly string AccountId, Slug, BundlePath;
    private readonly string resultPath;
    internal readonly TestEngineDiagnostics EngineDiagnostics;
    private Dictionary<string,object> engineStop;
    private string cloudflare, anthropic;
    // Last engine progress step the host forwarded to the page (fixed vocabulary, never input text).
    private volatile string lastStep;
    internal bool Completed { get; private set; }
    internal ITestOwnerJourney Journey { get; private set; }
    internal bool Continuation { get { return Journey!=null; } }
    internal bool FirstAnswerMatched { get; set; }
    internal bool KeepGoing { get { return Continuation && Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_KEEP_GOING")=="1"; } }
    internal string FirstAnswerFailure, BankOutcome;
    internal bool FirstAnswerObserved, BankAttempted;
    private Dictionary<string,object> journeyProgress;
    internal void BindJourney(Dictionary<string,object> receipt) {
        if(!KeepGoing)return;
        receipt["keepGoing"]=true;
        receipt["firstAnswer"]=FirstAnswerMatched&&FirstAnswerFailure==null?
            new Dictionary<string,object>{{"status","PASS"}}:
            !FirstAnswerObserved&&FirstAnswerFailure==null?new Dictionary<string,object>{{"status","SKIPPED"},{"reason","needs-setup"}}:
            new Dictionary<string,object>{{"status","FAIL"},{"reason",FirstAnswerFailure??"first-answer-unmatched"}};
        receipt["bankSave"]=BankOutcome=="saved"?new Dictionary<string,object>{{"status","PASS"}}:
            !BankAttempted?new Dictionary<string,object>{{"status","SKIPPED"},{"reason","needs-setup"}}:
            new Dictionary<string,object>{{"status","FAIL"},{"reason",BankOutcome==null?"bank-save-unconfirmed":"bank-save-"+BankOutcome}};
        foreach(string key in new[]{"bank","daily","folder","connector","moneyAnswer","documentAnswer"}) {
            var stage=(Dictionary<string,object>)receipt[key];
            if(Object.Equals(stage["status"],"NOT TESTED")) {
                stage["status"]="SKIPPED";stage["reason"]="needs-setup";
            }
        }
        if(!FirstAnswerMatched||FirstAnswerFailure!=null||BankOutcome!="saved")receipt["pass"]=false;
        if(!receipt.ContainsKey("finishReached"))receipt["finishReached"]=false;
    }
    internal Dictionary<string,object> StoppedJourney(string reason) {
        lock(gate) {
            var stopped=journeyProgress==null?TestJourneyReceipt.Stopped(StopCode(reason)):
                Json.Deserialize<Dictionary<string,object>>(Json.Serialize(journeyProgress));
            stopped["pass"]=false;stopped["stoppedReason"]=StopCode(reason);
            foreach(string key in new[]{"bank","daily","folder","connector","moneyAnswer","documentAnswer"}) {
                var stage=(Dictionary<string,object>)stopped[key];object why;
                if(stage.TryGetValue("reason",out why)&&Object.Equals(why,"stage-incomplete"))stage["reason"]="journey-interrupted";
            }
            BindJourney(stopped);return stopped;
        }
    }
    internal void RememberJourney(Dictionary<string,object> receipt) {
        lock(gate) {
            if(!KeepGoing||Completed)return;
            BindJourney(receipt);TestJourneyReceipt.Validate(receipt);
            string text=Json.Serialize(receipt);
            if(ContainsSecret(text))throw new InvalidDataException("TEST_RECEIPT_SECRET");
            journeyProgress=Json.Deserialize<Dictionary<string,object>>(text);
            string path=resultPath+".progress.json",temporary=path+"."+Guid.NewGuid().ToString("N");
            using(var stream=new FileStream(temporary,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(var writer=new StreamWriter(stream,new UTF8Encoding(false)))writer.Write(text);
            if(File.Exists(path))File.Replace(temporary,path,null);else File.Move(temporary,path);
        }
    }
    internal static Func<TestSetup,string,ITestOwnerJourney> JourneyFactory;
    private readonly object gate = new object();
    private TestSetup(string account, string slug, string token, string key, string result, string bundle)
    {
        AccountId=account; Slug=slug; cloudflare=token; anthropic=key; resultPath=result; BundlePath=bundle;
        EngineDiagnostics=new TestEngineDiagnostics(ContainsSecret);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo { internal uint Attributes; internal System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        internal uint Volume, SizeHigh, SizeLow, NumberOfLinks, IndexHigh, IndexLow; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo information);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref byte information, uint length);
    private static void Need(bool condition) { if (!condition) throw new InvalidDataException("SETUP_TEST_INPUT_INVALID"); }

    // Must be an existing private directory beneath this run user's real profile.
    private static string PrivatePath(string input)
    {
        Need(!String.IsNullOrWhiteSpace(input) && Path.IsPathRooted(input));
        string path=Path.GetFullPath(input), profile=Path.GetFullPath(Environment.GetEnvironmentVariable("USERPROFILE"));
        Need(path.StartsWith(profile.TrimEnd('\\')+"\\", StringComparison.OrdinalIgnoreCase));
        for (string cursor=Path.GetDirectoryName(path); cursor!=null; cursor=Path.GetDirectoryName(cursor))
            Need((File.GetAttributes(cursor)&FileAttributes.ReparsePoint)==0);
        using (var identity=WindowsIdentity.GetCurrent()) {
            var acl=Directory.GetAccessControl(Path.GetDirectoryName(path));
            CheckAcl(acl,identity.User);
        }
        return path;
    }
    private static void CheckAcl(FileSystemSecurity acl, SecurityIdentifier sid)
    {
        Need(acl.AreAccessRulesProtected && sid.Equals(acl.GetOwner(typeof(SecurityIdentifier))));
        var rules=acl.GetAccessRules(true,true,typeof(SecurityIdentifier));
        Need(rules.Count==1);
        foreach (FileSystemAccessRule rule in rules)
            Need(!rule.IsInherited && sid.Equals(rule.IdentityReference) && rule.AccessControlType==AccessControlType.Allow &&
                (rule.FileSystemRights&FileSystemRights.FullControl)==FileSystemRights.FullControl);
    }
    internal static TestSetup Load(string once, string result)
    {
        string secretPath=PrivatePath(once), output=PrivatePath(result);
        Need(!String.Equals(secretPath,output,StringComparison.OrdinalIgnoreCase) && !File.Exists(output) && !Directory.Exists(output));
        // The TEST client ZIP is not secret; the engine checks it against the SHA-256
        // compiled into this signed executable's engine plan before using it.
        string bundle=Path.Combine(Path.GetDirectoryName(secretPath),"test-client.zip");
        Need(File.Exists(bundle) && (File.GetAttributes(bundle)&FileAttributes.ReparsePoint)==0);
        // READ_CONTROL, DELETE, GENERIC_READ; open the object rather than following a final reparse point.
        using (SafeFileHandle handle=CreateFile(secretPath,0x80030000,FileShare.None,IntPtr.Zero,3,0x00200000,IntPtr.Zero)) {
            Need(!handle.IsInvalid);
            FileInfo info; Need(GetFileInformationByHandle(handle,out info));
            Need((info.Attributes&(uint)(FileAttributes.ReparsePoint|FileAttributes.Directory))==0 && info.NumberOfLinks==1 &&
                info.SizeHigh==0 && info.SizeLow>0 && info.SizeLow<=65536);
            var final=new StringBuilder(32768); uint size=GetFinalPathNameByHandle(handle,final,(uint)final.Capacity,0);
            Need(size>0 && size<final.Capacity && String.Equals(final.ToString(),@"\\?\"+secretPath,StringComparison.OrdinalIgnoreCase));
            using (var stream=new FileStream(handle,FileAccess.Read)) {
                using (var identity=WindowsIdentity.GetCurrent()) CheckAcl(stream.GetAccessControl(),identity.User);
                byte delete=1; Need(SetFileInformationByHandle(handle,4,ref delete,1));
                string raw;
                using (var reader=new StreamReader(stream,new UTF8Encoding(false,true),false,4096,true)) raw=reader.ReadToEnd();
                Need(raw.Length<=65536);
                // JavaScriptSerializer lets a repeated key win silently, and \u escapes can spell a
                // key twice. No valid value needs an escape, so refuse any backslash and require each
                // field name exactly once in the raw text (grafted from solveB).
                Need(raw.IndexOf('\\')<0);
                foreach (string name in new[] {"schema","cloudflareAccountId","cloudflareApiToken","anthropicApiKey","slug"}) {
                    int first=raw.IndexOf("\""+name+"\"",StringComparison.Ordinal);
                    Need(first>=0 && raw.IndexOf("\""+name+"\"",first+1,StringComparison.Ordinal)<0);
                }
                var data=Json.Deserialize<Dictionary<string, object>>(raw);
                Need(data.Count==5 && data.ContainsKey("schema") && Object.Equals(data["schema"],1) &&
                    data.ContainsKey("cloudflareAccountId") && data.ContainsKey("cloudflareApiToken") &&
                    data.ContainsKey("anthropicApiKey") && data.ContainsKey("slug"));
                string account=data["cloudflareAccountId"] as string, token=data["cloudflareApiToken"] as string,
                    key=data["anthropicApiKey"] as string, slug=data["slug"] as string;
                Need(account!=null && Regex.IsMatch(account,@"\A[a-f0-9]{32}\z") &&
                    token!=null && Regex.IsMatch(token,@"\A[A-Za-z0-9_-]{20,2048}\z") &&
                    key!=null && Regex.IsMatch(key,@"\Ask-ant-[A-Za-z0-9_-]{20,2040}\z") &&
                    slug!=null && Regex.IsMatch(slug,@"\A[a-z0-9][a-z0-9-]{1,40}\z"));
                var setup=new TestSetup(account,slug,token,key,output,bundle);
                if(Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_CONTINUE")=="owner-journey-v1")
                    setup.Journey=JourneyFactory(setup,output);
                return setup;
            }
        } // Valid and malformed content are deleted before this method returns/throws.
    }
    private static bool ForwardedCredentials(out string token, out string key, out string account)
    {
        token=key=account=null;
        if (Active!=null) {
            if (Active.Completed) return false;
            token=Active.cloudflare; key=Active.anthropic; account=Active.AccountId; return true;
        }
        // PowerShell loads a fresh copy of this assembly. The original test host
        // already consumed the one-shot file and placed these in that child only.
        if (Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH")!="api-key-v1") return false;
        token=Environment.GetEnvironmentVariable("CLOUDFLARE_API_TOKEN");
        key=Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY");
        account=Environment.GetEnvironmentVariable("CLOUDFLARE_ACCOUNT_ID");
        return token!=null && Regex.IsMatch(token,@"\A[A-Za-z0-9_-]{20,2048}\z") &&
            key!=null && Regex.IsMatch(key,@"\Ask-ant-[A-Za-z0-9_-]{20,2040}\z") &&
            account!=null && Regex.IsMatch(account,@"\A[a-f0-9]{32}\z");
    }
    internal static void AddEngineEnvironment(IDictionary<string,string> values)
    {
        string token,key,account;
        if (!ForwardedCredentials(out token,out key,out account)) return;
        values["BRAIN_SETUP_FINISH_DIAGNOSTICS"]="1";
        values["CLOUDFLARE_API_TOKEN"]=token;
        values["CLOUDFLARE_ACCOUNT_ID"]=account;
        values["ANTHROPIC_API_KEY"]=key;
        values["BRAIN_SETUP_TEST_AUTH"]="api-key-v1";
        if (Active!=null) values["BRAIN_SETUP_TEST_BUNDLE"]=Active.BundlePath;
    }
    // Only TEST bank children receive control-plane access; never forward the answer key.
    internal static void AddBankEnvironment(StringDictionary values)
    {
        string token,key,account;
        if (!ForwardedCredentials(out token,out key,out account)) return;
        values["CLOUDFLARE_API_TOKEN"]=token;
        values["CLOUDFLARE_ACCOUNT_ID"]=account;
    }
    internal static void AddClaudeEnvironment(StringDictionary values)
    {
        string token,key,account;
        if (ForwardedCredentials(out token,out key,out account)) values["ANTHROPIC_API_KEY"]=key;
    }
    internal bool ContainsSecret(string text)
    {
        return text!=null && ((cloudflare!=null && text.Contains(cloudflare)) || (anthropic!=null && text.Contains(anthropic)) ||
            (Journey!=null&&Journey.ContainsSecret(text)));
    }
    internal static void FailLoad(string result)
    {
        try { new TestSetup(null,null,null,null,PrivatePath(result),null).Complete(false,"","input-rejected"); }
        catch { /* Unsafe/unwritable output is reported as missing by the runner. */ }
    }
    // Reason codes are fixed vocabulary from this host or the driver (prompt keys,
    // engine step ids, recovery codes); anything else is replaced, never echoed.
    internal static string Code(string value)
    {
        return value!=null && Regex.IsMatch(value,@"\A[a-z0-9][a-z0-9.:_-]{0,119}\z") ? value : "unlisted";
    }
    internal void NoteStep(string step)
    {
        if (step!=null && Regex.IsMatch(step,@"\A[a-z0-9][a-z0-9._-]{0,39}\z") && !ContainsSecret(step)) lastStep=step;
    }
    // Host-written stops (deadline, host exit/exception, recovery, secret guard) carry no
    // ':at:' from the page driver; append the last engine step so every stop says where Setup was.
    internal string StopCode(string reason)
    {
        string code=Code(reason), step=lastStep;
        if (step==null || code.IndexOf(":at:",StringComparison.Ordinal)>=0) return code;
        string at=code+":at:"+step;
        return Code(at)==at ? at : code;
    }
    internal void CompleteRecovery(string reason)
    {
        lock(gate) {
            if(Completed)return;
            if(reason=="engine-exited"||reason=="metadata-index-wait") engineStop=EngineDiagnostics.Write(resultPath);
            Complete(false, "", "recover:" + Code(reason));
        }
    }
    internal void Complete(bool pass, string text, string reason)
    {
        lock(gate) {
            if (Completed) return;
            if(Continuation) {
                var stopped=KeepGoing?StoppedJourney(reason):TestJourneyReceipt.Stopped(StopCode(reason));
                CompleteJourney(stopped);return;
            }
            if (ContainsSecret(text) || ContainsSecret(reason)) { pass=false; text=""; reason="secret-blocked"; }
            var result=new {schema=1,pass=pass,stoppedAt=pass?"answer.check":"failed",cardText=pass?text:null,
                reason=pass?null:StopCode(reason),matched=false,utc=DateTime.UtcNow.ToString("o")};
            // CreateNew prevents overwriting an earlier result or following a pre-existing link.
            using(var stream=new FileStream(resultPath,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(var writer=new StreamWriter(stream,new UTF8Encoding(false))) {
                var fields=Json.Deserialize<Dictionary<string,object>>(Json.Serialize(result));
                if(engineStop!=null)fields["engineStop"]=engineStop;
                writer.Write(Json.Serialize(fields));
            }
            Completed=true;
            if(Journey!=null)Journey.Dispose();
        }
    }
    internal void CompleteJourney(Dictionary<string,object> receipt)
    {
        lock(gate) {
            if(Completed||!Continuation)return;
            receipt["firstAnswerMatched"]=FirstAnswerMatched;
            BindJourney(receipt);
            // Only the native recovery path can add diagnostics; reject page-supplied ones.
            if(receipt.ContainsKey("engineStop"))throw new InvalidDataException("TEST_ENGINE_STOP_SOURCE");
            if(engineStop!=null)receipt["engineStop"]=engineStop;
            if(Object.Equals(receipt["pass"],true)&&!FirstAnswerMatched)throw new InvalidDataException("TEST_RECEIPT_UNMATCHED");
            TestJourneyReceipt.Validate(receipt);
            string text=Json.Serialize(receipt);
            if(ContainsSecret(text))throw new InvalidDataException("TEST_RECEIPT_SECRET");
            using(var stream=new FileStream(resultPath,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(var writer=new StreamWriter(stream,new UTF8Encoding(false)))writer.Write(text);
            Completed=true;Journey.Dispose();
        }
    }
}

// TEST-only, in-memory projection of this engine's terminal. Raw lines are never
// written. Keep a separate 40-line ring: the owner support tail has a different
// contract and may be read only after drain. Recovery can race the terminal drain.
internal sealed class TestEngineDiagnostics
{
    private const int MaxLines = 40, MaxLine = 256;
    private readonly object gate = new object();
    private readonly Queue<string> lines = new Queue<string>();
    private readonly char[] line = new char[MaxLine];
    private readonly Func<string,bool> containsSecret;
    private int length;
    private int? exit;
    private bool overflow, truncated, windowLost, processFailed;
    private static readonly Regex Stage = new Regex(@"\AEngine stage (launcher|welcome|prepare|choices|cloudflare|create|first-files|passkey|model|google|connection|sources|first-answer|finish|recovery|claude|doctor|tools)\z");
    private static readonly Regex Error = new Regex(@"\AEngine error (?:setup\.ps1|engine/setup\.ps1|start\.ps1|steps\.ps1|setup-control\.ps1|visual-bridge\.ps1|engine-observer\.ps1|unknown):[0-9]{1,5} (WINDOWS_REQUIRED|NUMBER_ONE_STOPPED|NUMBERED_FLOW_STOPPED|VISUAL_ENGINE_STOPPED|VISUAL_ENGINE_SOURCE_CHANGED|VISUAL_ENGINE_ANCHOR_CHANGED|VISUAL_ENGINE_PARSE_FAILED|DOWNLOAD_HASH|DOWNLOAD_SIZE|RUNTIME_PACKAGE_MISSING|RUNTIME_PACKAGE_SIZE|RUNTIME_PACKAGE_HASH|RUN_FOLDER_EXISTS|CHECKSUM_MISMATCH|SOURCE_PIN_MISMATCH|IDENTITY_MISMATCH|PACKAGE_INCOMPLETE|CHECKSUM_COUNT|CHECKSUM_FORMAT|CHECKSUM_PATH|PACKAGE_BYTES|ARCHIVE_COUNT|ARCHIVE_DETAILS|ARCHIVE_FILE_TYPE|EXTRACTION_FAILED|VERSION_MISMATCH|EARLY_SCREEN|PREFLIGHT_STOP|TOOLS_FAILED|PLAN_FAILED|SETUP_RESUME_HELP|CimAccessDenied|ParseError|PowerShellError)\z");

    private static readonly Regex ProductStopCode = new Regex(@"\ASetup stop-code ([A-Z][A-Z0-9_]{2,47})\z");

    internal TestEngineDiagnostics(Func<string,bool> containsSecret) { this.containsSecret=containsSecret; }
    // These are code classes, not a causal diagnosis. Never infer OOM from 137,
    // or intentional termination from an arbitrary nonzero Windows exit code.
    internal static string ExitClass(int? code)
    {
        if (!code.HasValue) return "engine-exit-code-unavailable";
        if (code.Value == 0) return "engine-exit-code-zero";
        switch (unchecked((uint)code.Value)) {
            case 0xC0000005u: case 0xC0000409u: case 0xC00000FDu: case 0xC000001Du:
            case 0xC0000374u: case 0xE0434352u: case 0xE06D7363u: return "engine-exit-code-crash";
            case 0xC0000017u: case 0xC000009Au: case 0x8007000Eu: return "engine-exit-code-oom";
            case 0xC000013Au: return "engine-exit-code-killed";
            default: return "engine-exit-code-nonzero";
        }
    }
    internal void NoteExit(int code) { lock (gate) exit=code; }
    internal void NoteWindowLost() { lock (gate) windowLost=true; }
    internal void NoteProcessFailed() { lock (gate) processFailed=true; }
    internal void Append(char[] text,int count)
    {
        lock (gate) {
            for(int n=0;n<count;n++) {
                char c=text[n];
                if(c=='\n')EndLine();
                else if(c!='\r') {
                    if(length<MaxLine)line[length++]=c;
                    else {overflow=true;truncated=true;}
                }
            }
        }
    }
    private string Redact(string text)
    {
        if(!overflow && (containsSecret==null || !containsSecret(text))) {
            if(Stage.IsMatch(text) || EngineOutputTail.ProductStop.IsMatch(text) || ProductStopCode.IsMatch(text))return text;
            string fact=SetupCloudflareFacts.SidecarLine(text);
            if(fact!=null)return fact;
            var error=Error.Match(text);
            if(error.Success)return "Engine error "+error.Groups[1].Value;
        }
        return "[engine output redacted]";
    }
    private void EndLine()
    {
        if(length==0&&!overflow)return;
        string text=Redact(new string(line,0,length));
        Array.Clear(line,0,length);length=0;overflow=false;
        if (lines.Count == MaxLines) { lines.Dequeue(); truncated = true; }
        lines.Enqueue(text);
    }
    internal Dictionary<string,object> Write(string resultPath)
    {
        lock (gate) {
            // Snapshot only bytes already observed. Never wait on a still-live
            // engine, query Windows event logs, or change the recovery decision.
            EndLine();
            string reason=ExitClass(exit),window=windowLost?"window-lost-seen":"window-lost-not-seen",
                process=processFailed?"process-failed-seen":"process-failed-not-seen",status="engine-log-written";
            try {
                var payload=new {schema=1,kind="setup-test-engine-exit",reason,window,process,truncated,lines=lines.ToArray()};
                string text=new JavaScriptSerializer().Serialize(payload);
                if(containsSecret!=null&&containsSecret(text))throw new InvalidDataException("TEST_ENGINE_LOG_SECRET");
                using(var stream=new FileStream(resultPath + ".engine-exit.json",FileMode.CreateNew, FileAccess.Write, FileShare.None))
                using(var writer=new StreamWriter(stream,new UTF8Encoding(false)))writer.Write(text);
            } catch { status = "engine-log-write-failed"; }
            return new Dictionary<string,object>{{"reason",reason},{"window",window},{"process",process},{"log",status}};
        }
    }
    internal static void Validate(Dictionary<string,object> item)
    {
        if(item.Count!=4 || !item.ContainsKey("reason") || !item.ContainsKey("window") || !item.ContainsKey("process") || !item.ContainsKey("log") ||
            !OneOf(item["reason"],"engine-exit-code-unavailable","engine-exit-code-zero","engine-exit-code-nonzero","engine-exit-code-crash","engine-exit-code-killed","engine-exit-code-oom") ||
            !OneOf(item["window"],"window-lost-seen","window-lost-not-seen") ||
            !OneOf(item["process"],"process-failed-seen","process-failed-not-seen") ||
            !OneOf(item["log"],"engine-log-written","engine-log-write-failed"))throw new InvalidDataException("TEST_ENGINE_STOP_FIELD");
    }
    private static bool OneOf(object value,params string[] values) {
        foreach(string item in values)if(Object.Equals(item,value))return true;return false;
    }
}

internal static class TestJourneyReceipt
{
    // Rebuild from allowlisted scalar fields; raw answers, source names, key material and tokens
    // cannot ride a malicious/accidental page property into the machine-readable result.
    private static Dictionary<string,object> Obj(object value) {
        var obj=value as Dictionary<string,object>;
        if(obj==null)throw new InvalidDataException("TEST_RECEIPT_OBJECT");return obj;
    }
    private static bool OneOf(object value,params string[] choices) {
        foreach(string choice in choices)if(Object.Equals(choice,value))return true;return false;
    }
    internal static Dictionary<string,object> Stopped(string reason) {
        var result=new Dictionary<string,object> { {"schema",1},{"kind","setup-test-owner-journey"},{"mode","LIVE_TEST"},
            {"pass",false},{"stoppedReason",TestSetup.Code(reason)} };
        foreach(string key in new[]{"bank","daily","folder","moneyAnswer","documentAnswer"})
            result[key]=new Dictionary<string,object>{{"status","NOT TESTED"}};
        result["connector"]=new Dictionary<string,object>{{"status","NOT TESTED"},{"claudeAiAddConnector","NOT TESTED"}};
        return result;
    }
    internal static void Validate(Dictionary<string,object> receipt)
    {
        foreach(string key in receipt.Keys)
            if(!new HashSet<string>{"schema","kind","mode","pass","bank","daily","folder","connector","moneyAnswer","documentAnswer","stoppedReason","firstAnswerMatched","finishReached","engineStop","keepGoing","firstAnswer","bankSave"}.Contains(key))
                throw new InvalidDataException("TEST_RECEIPT_SCHEMA");
        if(!Object.Equals(receipt["schema"],1)||!Object.Equals(receipt["kind"],"setup-test-owner-journey")||
            !Object.Equals(receipt["mode"],"LIVE_TEST"))throw new InvalidDataException("TEST_RECEIPT_SCHEMA");
        bool keep=receipt.ContainsKey("keepGoing")&&Object.Equals(receipt["keepGoing"],true);
        if(receipt.ContainsKey("keepGoing")&&!keep)throw new InvalidDataException("TEST_RECEIPT_SCHEMA");
        if(!keep&&(receipt.ContainsKey("firstAnswer")||receipt.ContainsKey("bankSave")))throw new InvalidDataException("TEST_RECEIPT_SCHEMA");
        bool all=!keep||!receipt.ContainsKey("stoppedReason");
        foreach(string proof in new[]{"firstAnswerMatched","finishReached"})
            if(receipt.ContainsKey(proof)&&!(receipt[proof] is bool))throw new InvalidDataException("TEST_RECEIPT_SCHEMA");
        if(Object.Equals(receipt["pass"],true)&&(!receipt.ContainsKey("firstAnswerMatched")||!Object.Equals(receipt["firstAnswerMatched"],true)||
            !receipt.ContainsKey("finishReached")||!Object.Equals(receipt["finishReached"],true)))throw new InvalidDataException("TEST_RECEIPT_FINISH");
        if(receipt.ContainsKey("stoppedReason")&&TestSetup.Code(receipt["stoppedReason"] as string)!=(receipt["stoppedReason"] as string))
            throw new InvalidDataException("TEST_RECEIPT_REASON");
        if(receipt.ContainsKey("engineStop")) {
            TestEngineDiagnostics.Validate(Obj(receipt["engineStop"]));
            string stopped=receipt.ContainsKey("stoppedReason")?receipt["stoppedReason"] as string:null;
            if(!Object.Equals(receipt["pass"],false)||stopped==null||
                !(stopped=="recover:engine-exited"||stopped.StartsWith("recover:engine-exited:at:",StringComparison.Ordinal)||
                  stopped=="recover:metadata-index-wait"||stopped.StartsWith("recover:metadata-index-wait:at:",StringComparison.Ordinal)))
                throw new InvalidDataException("TEST_ENGINE_STOP_REASON");
        }
        foreach(string key in keep?new[]{"firstAnswer","bankSave","bank","daily","folder","connector","moneyAnswer","documentAnswer"}:
            new[]{"bank","daily","folder","connector","moneyAnswer","documentAnswer"}) {
            var item=Obj(receipt[key]);
            if(!keep&&Object.Equals(item["status"],"SKIPPED"))throw new InvalidDataException("TEST_RECEIPT_STATUS");
            if(keep&&(!item.ContainsKey("status")||!OneOf(item["status"],"PASS","FAIL","SKIPPED")))throw new InvalidDataException("TEST_RECEIPT_STATUS");
            if(keep&&!Object.Equals(item["status"],"PASS")&&!item.ContainsKey("reason"))throw new InvalidDataException("TEST_RECEIPT_REASON");
            if(keep&&Object.Equals(item["status"],"SKIPPED")&&!OneOf(item["reason"],"needs-setup","needs-native","needs-connector","needs-bank-save","needs-bank","needs-daily","needs-folder"))
                throw new InvalidDataException("TEST_RECEIPT_REASON");
            foreach(var pair in item)ValidateScalar(pair.Key,pair.Value);
            if(!Object.Equals(item["status"],"PASS"))all=false;
            else {
                string[] required=key=="firstAnswer"||key=="bankSave"?new string[0]:key=="bank"?new[]{"allAssigned","syncComplete"}:
                    key=="daily"?new[]{"folderWatched"}:key=="folder"?new[]{"watched","droppedAfterSchedule","searchable"}:
                    key=="connector"?new[]{"ownerPasskey","pkce","search"}:new[]{"fiveParts","sources","figureChecked","missingDisclosed"};
                foreach(string proof in required)if(!item.ContainsKey(proof)||!Object.Equals(item[proof],true))
                    throw new InvalidDataException("TEST_RECEIPT_PROOF");
                if(key=="daily") {
                    if(!item.ContainsKey("sources")||!item.ContainsKey("nextRun"))throw new InvalidDataException("TEST_RECEIPT_DAILY");
                    var rows=item["sources"] as System.Collections.IEnumerable;
                    if(rows==null||item["sources"] is string)throw new InvalidDataException("TEST_RECEIPT_DAILY");
                    int count=0;bool local=false;
                    foreach(var row in rows) {
                        var source=Obj(row);count++;
                        if(source.Count!=5||!source.ContainsKey("nextRun")||!Object.Equals(source["connected"],true)||!Object.Equals(source["scheduled"],true))
                            throw new InvalidDataException("TEST_RECEIPT_DAILY");
                        local=local||Object.Equals(source["source"],"local_folder");
                    }
                    if(count==0||!local)throw new InvalidDataException("TEST_RECEIPT_DAILY");
                }
                if(key=="bank"&&(!item.ContainsKey("accounts")||!item.ContainsKey("transactions")||!item.ContainsKey("environment")))
                    throw new InvalidDataException("TEST_RECEIPT_BANK");
                if(key=="connector"&&(!item.ContainsKey("moneyTool")||!item.ContainsKey("sandboxMoneyTools")))
                    throw new InvalidDataException("TEST_RECEIPT_CONNECTOR");
            }
        }
        var connector=Obj(receipt["connector"]);
        if(!Object.Equals(connector["claudeAiAddConnector"],"NOT TESTED")||!Object.Equals(receipt["pass"],all))
            throw new InvalidDataException("TEST_RECEIPT_PASS");
    }
    private static void ValidateScalar(string key,object value)
    {
        if(key=="sources"&&value is bool)return;
        if(key=="sources") {
            var rows=value as System.Collections.IEnumerable;if(rows==null)throw new InvalidDataException("TEST_RECEIPT_SOURCES");
            foreach(var row in rows)foreach(var pair in Obj(row))ValidateScalar(pair.Key,pair.Value);
            return;
        }
        if(new HashSet<string>{"ownerPasskey","pkce","search","allAssigned","syncComplete","folderWatched","watched","droppedAfterSchedule",
            "searchable","fiveParts","figureChecked","missingDisclosed","connected","scheduled"}.Contains(key)&&value is bool)return;
        if((key=="accounts"||key=="transactions")&&value is int&&(int)value>0)return;
        if(key=="status"&&OneOf(value,"PASS","FAIL","NOT TESTED","SKIPPED"))return;
        if(key=="environment"&&Object.Equals(value,"sandbox"))return;
        if((key=="claudeAiAddConnector"||key=="plaidLinkUi")&&Object.Equals(value,"NOT TESTED"))return;
        if(key=="moneyTool"&&Object.Equals(value,"brain_money_overview"))return;
        if(key=="sandboxMoneyTools"&&Object.Equals(value,"excluded-by-product"))return;
        if(key=="refreshTrigger"&&Object.Equals(value,"brain-daily-run"))return;
        if(key=="reason"&&value is string&&System.Text.RegularExpressions.Regex.IsMatch((string)value,@"\A[a-z][a-z-]{1,63}\z"))return;
        DateTimeOffset next;
        if(key=="nextRun"&&value is string&&DateTimeOffset.TryParse((string)value,out next)&&next>DateTimeOffset.UtcNow)return;
        if(key=="source"&&OneOf(value,"local_folder","bank_feed","gmail","gdrive","google_drive","gcal","calendar","drive","zoom","quickbooks","quickbooks_desktop","slack","notion","microsoft","dropbox","hubspot"))return;
        if(key=="owner"&&OneOf(value,"daily-task","worker-cron"))return;
        throw new InvalidDataException("TEST_RECEIPT_FIELD");
    }
}

// Robot automation channel (TEST build only; this whole file is absent from the owner build).
// The host injects setup-test-channel.js and calls Attach. Every 250 ms Pump takes at most one
// robot command from <temp>\FinancialBrainSetupTest\command.json, checks it against the screen
// the page last reported, hands it to the page, then writes the page's screen id, visible
// data-actions, fields and error code to state.json (atomic replace) when they change, and at
// least every 5 s as a heartbeat. Nothing the page reports is echoed without a shape check.
internal sealed class TestChannel
{
    internal const string FolderName = "FinancialBrainSetupTest";
    internal static TestChannel Active;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Regex NameShape = new Regex(@"\A[a-z][a-z0-9.-]{0,47}\z");
    private static readonly Regex IdShape = new Regex(@"\A[a-z0-9][a-z0-9-]{0,39}\z");
    private static readonly Regex CodeShape = new Regex(@"\A[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,119}\z");
    private static readonly Regex TextShape = new Regex(@"\A[A-Za-z0-9 ._-]{0,64}\z");
    private static readonly Regex ResultShape = new Regex(@"\A(?:clicked|filled|chosen|refused:[a-z-]{1,32})\z");
    private static readonly Dictionary<string, Regex> FillShapes = new Dictionary<string, Regex> {
        {"displayName", new Regex(@"\A[A-Za-z0-9 ._-]{1,64}\z")}, {"slug", new Regex(@"\A[a-z0-9][a-z0-9-]{1,40}\z")} };
    private static readonly Dictionary<string, string[]> ChooseValues = new Dictionary<string, string[]> {
        {"folderMode", new[] {"skip","selected"}}, {"ocr", new[] {"true","false"}}, {"answerModel", new[] {"built-in","paid-requested"}} };
    internal readonly string StatePath, CommandPath;
    private readonly int processId;
    private Func<string, System.Threading.Tasks.Task<string>> page;
    private System.Windows.Forms.Timer timer;
    private bool busy;
    private long sequence;
    private string lastContent, recovery;
    private DateTime lastWrite = DateTime.MinValue;
    private Dictionary<string, object> view, lastCommand;
    private readonly HashSet<string> known = new HashSet<string>(StringComparer.Ordinal), enabled = new HashSet<string>(StringComparer.Ordinal);

    internal TestChannel(string directory, int pid)
    {
        Directory.CreateDirectory(directory);
        if ((File.GetAttributes(directory)&FileAttributes.ReparsePoint)!=0) throw new IOException("TEST_CHANNEL_REPARSE");
        StatePath=Path.Combine(directory,"state.json"); CommandPath=Path.Combine(directory,"command.json");
        processId=pid;
        // A previous Setup's state or an unanswered command never applies to this process.
        foreach (string stale in new[] {StatePath, CommandPath, StatePath+".tmp"}) if (File.Exists(stale)) File.Delete(stale);
    }
    // Never throws: a channel that cannot open leaves Setup unchanged and the robot uses its fallback.
    internal static TestChannel Open()
    {
        try { return new TestChannel(Path.Combine(Path.GetTempPath(), FolderName), System.Diagnostics.Process.GetCurrentProcess().Id); }
        catch { return null; }
    }
    internal void Attach(Func<string, System.Threading.Tasks.Task<string>> run)
    {
        page=run; recovery=null; view=null; known.Clear(); enabled.Clear();
        if (timer==null) {
            timer=new System.Windows.Forms.Timer { Interval=250 };
            timer.Tick+=async delegate { await Pump(); };
            timer.Start();
        }
    }
    internal void Recovery(string reason)
    {
        page=null; view=null; known.Clear(); enabled.Clear();
        recovery=reason!=null && CodeShape.IsMatch(reason) ? reason : "unlisted";
        try { Write(); } catch { }
    }
    internal async System.Threading.Tasks.Task Pump()
    {
        if (busy) return;
        busy=true;
        try {
            string raw=TakeCommand();
            if (raw!=null) await Run(raw);
            var run=page;
            if (run!=null) {
                string snapshot=Json.Deserialize<string>(await run("SetupTestChannel.snapshot()"));
                if (snapshot!=null && page==run) Remember(snapshot);
            }
            Write();
        } catch { /* A page in transition or a busy state file is retried on the next tick. */ }
        finally { busy=false; }
    }
    // At most once: a command runs only after its file is deleted.
    private string TakeCommand()
    {
        if (!File.Exists(CommandPath)) return null;
        string raw;
        try {
            var info=new System.IO.FileInfo(CommandPath);
            if ((info.Attributes&FileAttributes.ReparsePoint)!=0 || info.Length>4096) raw="";
            else using (var stream=new FileStream(CommandPath,FileMode.Open,FileAccess.Read,FileShare.None))
                using (var reader=new StreamReader(stream,new UTF8Encoding(false,true))) raw=reader.ReadToEnd();
            File.Delete(CommandPath);
        } catch (IOException) { return null; } // the robot still holds it; take it next tick
        catch (UnauthorizedAccessException) { return null; }
        return raw;
    }
    private async System.Threading.Tasks.Task Run(string raw)
    {
        Dictionary<string, object> request; string id;
        string result=Check(raw, known, enabled, out request, out id);
        var run=page;
        if (run==null && id!=null) result="refused:no-page"; // recovery or starting: no page to click
        if (result==null) {
            try {
                string answer=Json.Deserialize<string>(await run("SetupTestChannel.command("+Json.Serialize(request)+")"));
                var reply=answer==null ? null : Json.Deserialize<Dictionary<string, object>>(answer);
                result=reply!=null && reply.ContainsKey("id") && Object.Equals(reply["id"], id) && reply.ContainsKey("result") &&
                    reply["result"] is string && ResultShape.IsMatch((string)reply["result"]) ? (string)reply["result"] : "refused:page";
            } catch { result="refused:page"; }
        }
        lastCommand=new Dictionary<string, object> { {"id", id}, {"result", result} };
    }
    // Shape and screen check for one robot command. Returns null when the command may go to the
    // page (request = the exact fields passed on), or the refusal code. Pure; no page access.
    internal static string Check(string raw, ICollection<string> visible, ICollection<string> usable,
        out Dictionary<string, object> request, out string id)
    {
        request=null; id=null;
        Dictionary<string, object> data;
        if (raw==null || raw.Length==0 || raw.Length>4096 || raw.IndexOf('\\')>=0) return "refused:bad-json";
        try { data=Json.Deserialize<Dictionary<string, object>>(raw); } catch { return "refused:bad-json"; }
        if (data==null) return "refused:bad-json";
        object value;
        if (!data.TryGetValue("id",out value) || !(value is string) || !IdShape.IsMatch((string)value)) return "refused:bad-id";
        id=(string)value;
        if (!data.TryGetValue("schema",out value) || !Object.Equals(value,1)) return "refused:bad-schema";
        string op=data.TryGetValue("op",out value) ? value as string : null;
        if (op=="click") {
            if (data.Count!=4 || !data.TryGetValue("action",out value) || !(value is string) || !NameShape.IsMatch((string)value)) return "refused:bad-action";
            string action=(string)value;
            if (!visible.Contains(action)) return "refused:unknown-action";
            if (!usable.Contains(action)) return "refused:disabled";
            request=new Dictionary<string, object> { {"id",id}, {"op",op}, {"action",action} };
            return null;
        }
        if (op=="fill") {
            object field;
            if (data.Count!=5 || !data.TryGetValue("field",out field) || !(field is string) || !FillShapes.ContainsKey((string)field)) return "refused:unknown-field";
            if (!data.TryGetValue("value",out value) || !(value is string) || !FillShapes[(string)field].IsMatch((string)value)) return "refused:bad-value";
            request=new Dictionary<string, object> { {"id",id}, {"op",op}, {"field",field}, {"value",value} };
            return null;
        }
        if (op=="choose") {
            object name;
            if (data.Count!=5 || !data.TryGetValue("name",out name) || !(name is string) || !ChooseValues.ContainsKey((string)name)) return "refused:unknown-field";
            if (!data.TryGetValue("value",out value) || !(value is string) || Array.IndexOf(ChooseValues[(string)name],(string)value)<0) return "refused:bad-value";
            request=new Dictionary<string, object> { {"id",id}, {"op",op}, {"name",name}, {"value",value} };
            return null;
        }
        return "refused:unknown-op";
    }
    private void Remember(string snapshot)
    {
        HashSet<string> seen, usable;
        view=Clean(snapshot, out seen, out usable);
        known.Clear(); enabled.Clear();
        if (view==null) return;
        known.UnionWith(seen); enabled.UnionWith(usable);
    }
    private static string Text(object value, Regex shape) { var text=value as string; return text==null ? null : shape.IsMatch(text) ? text : "unlisted"; }
    private static object Pick(Dictionary<string, object> data, string name, string[] allowed)
    {
        object value;
        return data.TryGetValue(name,out value) && value is string && Array.IndexOf(allowed,(string)value)>=0 ? value : null;
    }
    // Rebuilds the page snapshot from checked fields only. Pure; returns null for a malformed one.
    internal static Dictionary<string, object> Clean(string snapshot, out HashSet<string> visible, out HashSet<string> usable)
    {
        visible=new HashSet<string>(StringComparer.Ordinal); usable=new HashSet<string>(StringComparer.Ordinal);
        Dictionary<string, object> data;
        try { data=snapshot!=null && snapshot.Length<=65536 ? Json.Deserialize<Dictionary<string, object>>(snapshot) : null; } catch { return null; }
        object value;
        if (data==null || !data.TryGetValue("schema",out value) || !Object.Equals(value,1)) return null;
        var view=new Dictionary<string, object>();
        string screen=data.TryGetValue("screen",out value) ? value as string : null;
        view["screen"]=screen!=null && NameShape.IsMatch(screen) ? screen : "unlisted";
        string title=data.TryGetValue("title",out value) ? value as string : null;
        view["title"]=title==null ? null : Regex.Replace(title.Substring(0,Math.Min(title.Length,160)),@"[\x00-\x1f\x7f]"," ");
        view["help"]=data.TryGetValue("help",out value) && Object.Equals(value,true);
        foreach (string name in new[] {"error","fault"}) view[name]=data.TryGetValue(name,out value) ? Text(value,CodeShape) : null;
        var actions=new List<object>();
        object list;
        if (data.TryGetValue("actions",out list) && list is System.Collections.ArrayList)
            foreach (object item in (System.Collections.ArrayList)list) {
                var entry=item as Dictionary<string, object>;
                if (entry==null || actions.Count>=64 || !entry.TryGetValue("action",out value) || !(value is string) || !NameShape.IsMatch((string)value) ||
                    visible.Contains((string)value)) continue;
                object flag;
                bool on=entry.TryGetValue("enabled",out flag) && Object.Equals(flag,true);
                visible.Add((string)value); if (on) usable.Add((string)value);
                actions.Add(new Dictionary<string, object> { {"action",value}, {"enabled",on} });
            }
        view["actions"]=actions;
        var fields=new Dictionary<string, object>();
        var given=data.TryGetValue("fields",out value) ? value as Dictionary<string, object> : null;
        if (given!=null) {
            foreach (string name in FillShapes.Keys) if (given.TryGetValue(name,out value)) fields[name]=Text(value,TextShape);
            var radios=new Dictionary<string, object>();
            var chosen=given.TryGetValue("radios",out value) ? value as Dictionary<string, object> : null;
            if (chosen!=null) foreach (string name in ChooseValues.Keys) { object pick=Pick(chosen,name,ChooseValues[name]); if (pick!=null) radios[name]=pick; }
            fields["radios"]=radios;
        }
        view["fields"]=fields;
        var review=data.TryGetValue("review",out value) ? value as Dictionary<string, object> : null;
        if (review!=null) {
            var clean=new Dictionary<string, object>();
            foreach (string name in FillShapes.Keys) clean[name]=review.TryGetValue(name,out value) ? Text(value,TextShape) : null;
            clean["folderMode"]=Pick(review,"folderMode",ChooseValues["folderMode"]);
            clean["ocr"]=review.TryGetValue("ocr",out value) && value is bool ? value : null;
            clean["answerModel"]=Pick(review,"answerModel",ChooseValues["answerModel"]);
            view["review"]=clean;
        } else view["review"]=null;
        return view;
    }
    // Writes state.json when its content changed, or as a 5-second heartbeat. Atomic replace,
    // so the robot never reads half a file.
    internal void Write()
    {
        var state=new Dictionary<string, object> { {"schema",1}, {"kind","financial-brain-setup-test-channel"}, {"pid",processId},
            {"window", recovery!=null ? "recovery" : page!=null ? "web" : "starting"} };
        if (recovery!=null) { state["screen"]="recovery"; state["error"]=recovery; state["actions"]=new List<object>(); }
        else if (view!=null) foreach (var pair in view) state[pair.Key]=pair.Value;
        else { state["screen"]="starting"; state["actions"]=new List<object>(); }
        state["command"]=lastCommand;
        string content=Json.Serialize(state);
        if (TestSetup.Active!=null && TestSetup.Active.ContainsSecret(content)) {
            state=new Dictionary<string, object> { {"schema",1}, {"kind","financial-brain-setup-test-channel"}, {"pid",processId},
                {"window","web"}, {"screen","unlisted"}, {"error","secret-blocked"}, {"actions",new List<object>()}, {"command",null} };
            content=Json.Serialize(state);
        }
        DateTime now=DateTime.UtcNow;
        if (content==lastContent && (now-lastWrite).TotalSeconds<5) return;
        state["seq"]=sequence+1; state["utc"]=now.ToString("o");
        string temp=StatePath+".tmp";
        File.WriteAllText(temp,Json.Serialize(state),new UTF8Encoding(false));
        if (File.Exists(StatePath)) File.Replace(temp,StatePath,null); else File.Move(temp,StatePath);
        sequence++; lastContent=content; lastWrite=now;
    }
}
#endif
