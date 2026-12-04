# Offline Windows PowerShell 5.1: production helper, inert dependency seams.
[CmdletBinding()]
param([string]$Root=(Split-Path $PSScriptRoot -Parent),[Parameter(Mandatory=$true)][string]$Output,
    [string]$RuntimeRoot='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'BANK_TEST_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:APPDATA=Join-Path $Output 'roaming'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach($directory in @($env:HOME,$env:LOCALAPPDATA,$env:APPDATA,$env:TEMP)) { $null=New-Item -ItemType Directory -Path $directory }
if (-not $RuntimeRoot) { $RuntimeRoot=Join-Path $Root '../../..' }
$env:BANK_RUNTIME_ROOT=[IO.Path]::GetFullPath($RuntimeRoot)
$node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
& $node --test (Join-Path $Root 'tests/bank-keys-self-test.cjs') (Join-Path $Root 'tests/bank-keys-page-self-test.cjs') (Join-Path $Root 'tests/bank-keys-runner.test.mjs') (Join-Path $Root 'tests/bank-daily-runner.test.mjs')
if ($LASTEXITCODE -ne 0) { throw 'BANK_KEYS_NODE_SUITE_FAILED' }
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/SetupBankKeys.cs'))
$stubs=@'
internal static class EngineSession {
    internal static System.Collections.Generic.IDictionary<string,string> NarrowEnvironment() { throw new System.Exception("NO_PROCESS_ALLOWED"); }
}
internal static class ControlJson {
    internal static System.Collections.Generic.Dictionary<string,object> Object(object value) {
        var result=value as System.Collections.Generic.Dictionary<string,object>;
        if(result==null) throw new System.IO.InvalidDataException("OBJECT"); return result;
    }
}
public static class BankNativeProbe {
    public static int Run() {
        int count=0;
        string folder=SetupBankKeys.InstallDirectory;
        System.IO.Directory.CreateDirectory(folder);
        string manifest=System.IO.Path.Combine(folder,"brain.manifest.json");
        System.IO.File.WriteAllText(manifest,"{\"brain\":{\"domain\":\"brain.example.invalid\"},\"corpora\":{\"bank_feed\":{\"enabled\":false}}}");
        var config=SetupBankKeys.ReadConfiguration("brain.example.invalid");
        if(!object.Equals(config["environment"],"sandbox") || !object.Equals(config["environmentLocked"],false)) throw new System.Exception("DEFAULT_ENV"); count++;
        bool rejected=false;try{SetupBankKeys.ReadConfiguration("wrong.example.invalid");}catch(System.IO.InvalidDataException){rejected=true;}
        if(!rejected)throw new System.Exception("TARGET_NOT_REACHED"); count++;
        System.IO.File.WriteAllText(manifest,"{\"brain\":{\"domain\":\"brain.example.invalid\"},\"corpora\":{\"bank_feed\":{\"enabled\":true,\"environment\":\"production\",\"provider\":\"plaid\",\"registered_redirect_uris\":[\"https://brain.example.invalid/app/connect/bank\"]}}}");
        config=SetupBankKeys.ReadConfiguration("brain.example.invalid");
        if(!object.Equals(config["environment"],"production") || !object.Equals(config["environmentLocked"],true) || !object.Equals(config["registered"],true) ||
           !object.Equals(config["returnAddress"],new System.Uri("https://brain.example.invalid/app/connect/bank"))) throw new System.Exception("PRODUCTION_ENV"); count++;
        System.IO.File.WriteAllText(manifest,"{\"brain\":{\"domain\":\"changed.example.invalid\"},\"corpora\":{\"bank_feed\":{\"registered_redirect_uris\":[\"https://brain.example.invalid/app/connect/bank\"]}}}");
        config=SetupBankKeys.ReadConfiguration("changed.example.invalid");
        if(!object.Equals(config["registered"],false)||!object.Equals(config["returnAddress"],new System.Uri("https://changed.example.invalid/app/connect/bank")))throw new System.Exception("STALE_REGISTRATION"); count++;
        var parse=typeof(SetupBankKeys).GetMethod("ReadReceipts",System.Reflection.BindingFlags.Static|System.Reflection.BindingFlags.NonPublic);
        string checking="{\"stage\":\"checking\"}\n";
        string good=checking+"{\"stage\":\"configuring\"}\n{\"stage\":\"deploying\"}\n{\"stage\":\"saving\"}\n{\"outcome\":\"saved\",\"daily\":{\"state\":\"attention\",\"nextRun\":null}}\n";
        string unregistered=checking+"{\"outcome\":\"return-address-not-registered\",\"daily\":{\"state\":\"attention\",\"nextRun\":null}}\n";
        string unreachable=checking+"{\"outcome\":\"plaid-unreachable\",\"daily\":{\"state\":\"attention\",\"nextRun\":null}}\n";
        string failed=checking+"{\"outcome\":\"plaid-check-failed\",\"daily\":{\"state\":\"attention\",\"nextRun\":null}}\n";
        foreach(string receipt in new[]{good,unregistered,unreachable,failed,"{\"outcome\":\"saved\"}\n","{\"outcome\":\"saved\"}","TESTONLY-secret\n",new string('x',10000)+"\n",good+good}) {
            int progress=0;
            using(var stream=new System.IO.MemoryStream(System.Text.Encoding.UTF8.GetBytes(receipt)))
            using(var reader=new System.IO.StreamReader(stream)) {
                var task=(System.Threading.Tasks.Task<SetupBankKeys.Receipt>)parse.Invoke(null,new object[]{reader,new System.Action<string>(stage=>{progress++;}),new System.Func<System.DateTimeOffset>(()=>System.DateTimeOffset.Parse("2026-12-03T17:00:00Z"))});
                var actual=task.GetAwaiter().GetResult();
                string expected=receipt==good?"saved":receipt==unregistered?"return-address-not-registered":receipt==unreachable?"plaid-unreachable":receipt==failed?"plaid-check-failed":"interrupted";
                if(actual.Outcome!=expected)throw new System.Exception("RECEIPT_DECISION"); count++;
                if(receipt==good && progress!=4 || receipt!=good && expected!="interrupted" && progress!=1)throw new System.Exception("PROGRESS_NOT_REACHED");
            }
        }
        var serializer=new System.Web.Script.Serialization.JavaScriptSerializer();
        object[] dailyCases={
            new {state="on",nextRun=(string)"2026-12-04T09:00:00.000Z"},
            new {state="paused",nextRun=(string)null},new {state="absent",nextRun=(string)null},
            new {state="on",nextRun=(string)"2026-12-02T09:00:00.000Z"},new {state="on",nextRun=(string)null},
            new {state="attention",nextRun=(string)"2026-12-04T09:00:00.000Z"},
            new {state="attention",nextRun=(string)null,xml="forbidden"},new {state="guessed",nextRun=(string)null}};
        for(int index=0;index<dailyCases.Length;index++) {
            string text=serializer.Serialize(new {outcome="saved",daily=dailyCases[index]})+"\n";
            using(var stream=new System.IO.MemoryStream(System.Text.Encoding.UTF8.GetBytes(text)))
            using(var reader=new System.IO.StreamReader(stream)) {
                var task=(System.Threading.Tasks.Task<SetupBankKeys.Receipt>)parse.Invoke(null,new object[]{reader,null,
                    new System.Func<System.DateTimeOffset>(()=>System.DateTimeOffset.Parse("2026-12-03T17:00:00Z"))});
                var receipt=task.GetAwaiter().GetResult();
                if(receipt.Outcome!=(index<3?"saved":"interrupted"))throw new System.Exception("DAILY_RECEIPT_BOUNDARY");count++;
            }
        }
        return count;
    }
}
'@
# Keep using declarations at the start of the compilation unit.
Add-Type -TypeDefinition ($source+"`n"+$stubs) -ReferencedAssemblies 'System.dll','System.Web.Extensions.dll','System.Core.dll'
$count=[BankNativeProbe]::Run()
if($count -ne 21){throw 'BANK_NATIVE_COUNT'}
Write-Host ('PASS '+$count+'/'+$count+' native configuration and bounded-receipt decisions; no browser or endpoint')
# Replay the actual native save method with only its process/browser dependencies
# replaced. A duplicate must reach admission while the first save is still busy.
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$start=$hostSource.IndexOf('    private async Task CopyBankReturnAddress(')
$end=$hostSource.IndexOf('    private void BeginRuntimePreparation(',$start)
if($start -lt 0 -or $end -le $start){throw 'BANK_NATIVE_SAVE_SOURCE'}
$harness=@'
using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
public sealed class BankSaveNativeProbe {
    string root="unused",bankScreenOperation="fixture-operation",finishOperation="fixture-operation";
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool bankSaving,IsDisposed=false,recovering=false;
    int bankCopySequence,browsers;
    bool manifestMatches=true;
    TaskCompletionSource<bool> browserResult;
    CancellationTokenSource closed=new CancellationTokenSource();
    Task engineCycle=Task.FromResult(true);
    int results;
    readonly List<object> copyResults=new List<object>();
    bool CanUseFinishedAddress(string operation){return operation==finishOperation&&finishAddress!=null&&!bankSaving;}
    void Send(object value){if(value.GetType().GetProperty("outcome")!=null)results++;if(value.GetType().GetProperty("copied")!=null)copyResults.Add(value);}
    void RequestFinishCheckStop(){}
    void OpenFinishedBank(string operation){throw new Exception("NO_BROWSER_ALLOWED");}
    Task<bool> OpenDirectBrowser(string kind,Uri target){
        if(kind!="bank-plaid"||target.AbsoluteUri!="https://dashboard.plaid.com/developers/api")throw new Exception("BROWSER_DESTINATION");
        browsers++;return browserResult.Task;
    }
    void BeginInvoke(Action action){action();}
    static class Clipboard {
        internal static bool Fails;
        internal static string Value;
        internal static int Calls;
        internal static void SetText(string value){Calls++;if(Fails)throw new System.Runtime.InteropServices.ExternalException("CLIPBOARD_BUSY");Value=value;}
        internal static bool ContainsText(){return false;}internal static string GetText(){throw new Exception("NO_CLIPBOARD");}internal static void Clear(){throw new Exception("NO_CLIPBOARD");}
    }
    Dictionary<string,object> ReadConfiguration(string hostname){
        if(!manifestMatches||hostname!="brain.example.invalid")throw new System.IO.InvalidDataException("BANK_TARGET");
        return new Dictionary<string,object>{{"returnAddress",new Uri("https://brain.example.invalid/app/connect/bank")}};
    }
    static class ControlJson {internal static void Fields(Dictionary<string,object> message,params string[] fields){if(message.Count!=fields.Length)throw new Exception("FIELDS");}}
    static class SetupBankKeys {
        internal sealed class Receipt {
            internal string Outcome;
            internal object Daily=new {state="attention",nextRun=(string)null};
            internal Receipt(string outcome){Outcome=outcome;}
        }
    }
    static class BankRunFake {
        internal static int calls;
        internal static ManualResetEvent entered=new ManualResetEvent(false),release=new ManualResetEvent(false);
        internal static SetupBankKeys.Receipt Run(string root,string host,string env,bool registered,string id,string secret,Action<string> progress,CancellationToken cancel){
            Interlocked.Increment(ref calls);entered.Set();if(!release.WaitOne(5000))throw new Exception("DEADLINE");return new SetupBankKeys.Receipt("unavailable");
        }
    }
    /* ACTUAL_SAVE */
    void CopyResult(int index,bool copied,bool opened){
        var value=copyResults[index];var type=value.GetType();
        if(!object.Equals(type.GetProperty("copied").GetValue(value,null),copied)||
           !object.Equals(type.GetProperty("opened").GetValue(value,null),opened))throw new Exception("COPY_RESULT");
    }
    public static int RunCopy(){
        var probe=new BankSaveNativeProbe();var operation=probe.finishOperation;
        probe.browserResult=new TaskCompletionSource<bool>();
        var pending=probe.CopyBankReturnAddress(operation,1);
        if(Clipboard.Value!="https://brain.example.invalid/app/connect/bank"||probe.browsers!=1)throw new Exception("BOUND_COPY_NOT_REACHED");
        probe.CopyBankReturnAddress(operation,1).GetAwaiter().GetResult();
        probe.CopyBankReturnAddress("stale-operation",2).GetAwaiter().GetResult();
        if(Clipboard.Calls!=1||probe.browsers!=1)throw new Exception("DUPLICATE_OR_STALE_COPY");
        probe.bankScreenOperation=null;
        probe.browserResult.SetResult(true);pending.GetAwaiter().GetResult();
        if(probe.copyResults.Count!=0)throw new Exception("COPY_RESULT_AFTER_SKIP");
        probe.bankScreenOperation=operation;
        Clipboard.Fails=true;probe.browserResult=new TaskCompletionSource<bool>();probe.browserResult.SetResult(true);
        probe.CopyBankReturnAddress(operation,2).GetAwaiter().GetResult();probe.CopyResult(0,false,true);
        Clipboard.Fails=false;probe.browserResult=new TaskCompletionSource<bool>();probe.browserResult.SetResult(false);
        probe.CopyBankReturnAddress(operation,3).GetAwaiter().GetResult();probe.CopyResult(1,true,false);
        probe.manifestMatches=false;
        probe.CopyBankReturnAddress(operation,4).GetAwaiter().GetResult();probe.CopyResult(2,false,false);
        if(Clipboard.Calls!=3||probe.browsers!=3)throw new Exception("STALE_HOST_SIDE_EFFECT");
        return 6;
    }
    static Dictionary<string,object> Message(){return new Dictionary<string,object>{{"type","bank-keys-save"},{"operation","fixture-operation"},{"environment","sandbox"},{"registered",true},{"clientId","TESTONLY-client"},{"secret","TESTONLY-secret"}};}
    public static int Run(){
        var probe=new BankSaveNativeProbe();var firstMessage=Message();
        Task first=probe.SaveBankKeys(firstMessage);
        if(!BankRunFake.entered.WaitOne(5000))throw new Exception("SAVE_NOT_REACHED");
        try{
            probe.SaveBankKeys(Message()).GetAwaiter().GetResult();
            if(!probe.bankSaving||BankRunFake.calls!=1)throw new Exception("DUPLICATE_RELEASED_ACTIVE_LEASE");
            probe.SaveBankKeys(Message()).GetAwaiter().GetResult();
            if(!probe.bankSaving||BankRunFake.calls!=1)throw new Exception("THIRD_SAVE_STARTED");
        }finally{BankRunFake.release.Set();first.GetAwaiter().GetResult();}
        if(probe.bankSaving||probe.results!=1||firstMessage["clientId"]!=null||firstMessage["secret"]!=null)throw new Exception("CLEANUP_RESULT");
        return 4;
    }
}
'@
$method=$hostSource.Substring($start,$end-$start).Replace('SetupBankKeys.Run','BankRunFake.Run').Replace('SetupBankKeys.ReadConfiguration','ReadConfiguration')
# PowerShell 5.1 Add-Type registers compiler-generated anonymous types by name.
# Load this separate fixture directly so its types cannot collide with BankNativeProbe's.
$saveAssembly=Join-Path $Output 'bank-save-native.dll'
Add-Type -TypeDefinition $harness.Replace('/* ACTUAL_SAVE */',$method) -OutputAssembly $saveAssembly
$saveProbe=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($saveAssembly)).GetType('BankSaveNativeProbe',$true)
$saveCount=$saveProbe::Run()
if($saveCount -ne 4){throw 'BANK_NATIVE_SAVE_COUNT'}
Write-Host ('PASS '+$saveCount+'/'+$saveCount+' actual native save admission/cleanup decisions; no process or browser')
$copyCount=$saveProbe::RunCopy()
if($copyCount -ne 6){throw 'BANK_NATIVE_COPY_COUNT'}
Write-Host ('PASS '+$copyCount+'/'+$copyCount+' actual native copy/open, stale operation, skip and failure decisions; injected clipboard and launch')
