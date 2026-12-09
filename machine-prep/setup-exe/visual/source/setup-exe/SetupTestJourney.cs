#if SETUP_TEST
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// Compiler input only for SETUP_TEST. Runtime opt-in additionally requires the consumed
// autopilot one-shot. The virtual authenticator is never exported or used on another origin.
internal sealed class TestOwnerJourney : ITestOwnerJourney
{
    private readonly TestSetup setup;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength=262144 };
    private string clientId, secret, authenticator, root, origin;
    private readonly string folder, marker, evidenceDirectory, evidencePrefix;
    private WebView2 view;
    private Form window;
    private Timer enrollment;
    private bool enrolling, probing;
    private readonly HashSet<string> assessedStages=new HashSet<string>();
    private TaskCompletionSource<Dictionary<string,object>> completion;
    public string Folder { get { return folder; } }
    private FolderSelection selectedFolder;
    public object SelectFolder(long revision) {
        if(selectedFolder==null)selectedFolder=FolderSelection.Select(folder,revision);
        selectedFolder.Revalidate();return selectedFolder;
    }
    public bool ContainsSecret(string text) {
        return text!=null && ((clientId!=null&&text.Contains(clientId))||(secret!=null&&text.Contains(secret)));
    }
    internal TestOwnerJourney(TestSetup setup, string result)
    {
        this.setup=setup;
        evidenceDirectory=Path.GetDirectoryName(Path.GetFullPath(result));
        evidencePrefix=Path.GetFileName(result)+".answer-lead-";
        clientId=Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_CLIENT_ID");
        secret=Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_SECRET");
        string registered=Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_RETURN_REGISTERED");
        // Remove the values before any engine or other child is created.
        Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_CLIENT_ID",null);
        Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_SECRET",null);
        Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_PLAID_RETURN_REGISTERED",null);
        if (registered!="1" || !System.Text.RegularExpressions.Regex.IsMatch(clientId??"",@"\A[a-f0-9]{24}\z") ||
            !System.Text.RegularExpressions.Regex.IsMatch(secret??"",@"\A[a-f0-9]{30,64}\z")) throw new InvalidDataException("TEST_JOURNEY_ENV");
        marker="setup-journey-"+Guid.NewGuid().ToString("N");
        folder=Path.Combine(Path.GetDirectoryName(result),marker);
        if (Directory.Exists(folder)||File.Exists(folder)) throw new InvalidDataException("TEST_JOURNEY_FOLDER");
        Directory.CreateDirectory(folder); // inherits the one-shot directory's protected owner-only DACL
        File.WriteAllText(Path.Combine(folder,"initial-note.md"),"Synthetic Setup journey. No customer records.\n",new UTF8Encoding(false));
    }
    public object BankValues(string operation) {
        return new {type="setup-test-bank-values",operation,clientId,secret};
    }
    public async Task OpenEnrollment(Form owner,string sourceRoot,Uri address)
    {
        if (view!=null || address==null || address.Scheme!="https" || !address.IsDefaultPort || address.UserInfo!="" ||
            address.AbsolutePath!="/installer/passkey") throw new InvalidDataException("TEST_JOURNEY_ORIGIN");
        // The provider capability validated the one-time installer URI before this call.
        root=sourceRoot; origin=address.GetLeftPart(UriPartial.Authority);
        window=new Form {Text="Setup TEST owner journey",Width=900,Height=700};
        view=new WebView2 {Dock=DockStyle.Fill}; window.Controls.Add(view);window.Show(owner);
        var environment=await CoreWebView2Environment.CreateAsync(null,Path.Combine(root,"journey-profile",Guid.NewGuid().ToString("N")));
        var options=environment.CreateCoreWebView2ControllerOptions();options.IsInPrivateModeEnabled=true;
        await view.EnsureCoreWebView2Async(environment,options);
        var core=view.CoreWebView2;
        VisualHost.LockDown(core,true);
        core.Settings.AreDevToolsEnabled=false;
        core.NavigationStarting+=delegate(object sender,CoreWebView2NavigationStartingEventArgs args) {
            Uri target;
            if(!Uri.TryCreate(args.Uri,UriKind.Absolute,out target)||target.GetLeftPart(UriPartial.Authority)!=origin) args.Cancel=true;
        };
        core.NewWindowRequested+=delegate(object sender,CoreWebView2NewWindowRequestedEventArgs args) {args.Handled=true;};
        core.WebMessageReceived+=OwnerMessage;
        await core.CallDevToolsProtocolMethodAsync("WebAuthn.enable","{}");
        var added=json.Deserialize<Dictionary<string,object>>(await core.CallDevToolsProtocolMethodAsync("WebAuthn.addVirtualAuthenticator",
            "{\"options\":{\"protocol\":\"ctap2\",\"transport\":\"internal\",\"hasResidentKey\":true,\"hasUserVerification\":true,\"isUserVerified\":true,\"automaticPresenceSimulation\":true}}"));
        authenticator=(string)added["authenticatorId"];
        enrollment=new Timer {Interval=250};
        enrollment.Tick+=async delegate {
            if(enrolling||probing||view==null)return;
            enrolling=true;
            try {
                if(new Uri(core.Source).AbsolutePath=="/installer/passkey")
                    await core.ExecuteScriptAsync("(()=>{const b=document.getElementById('continue');if(b&&!b.disabled&&!b.hidden)b.click();})()");
            } catch { /* Navigation is retried; the enclosing Setup deadline remains authoritative. */ }
            finally {enrolling=false;}
        };
        enrollment.Start();core.Navigate(address.AbsoluteUri);
    }
    public bool Owns(Uri address) {
        return view!=null&&address!=null&&address.Scheme=="https"&&address.GetLeftPart(UriPartial.Authority)==origin;
    }
    public async Task<Dictionary<string,object>> Probe(Uri address)
    {
        // Every stop leaves here as a closed reason (letters and dashes only), never as an unnamed exception.
        if (probing) throw new InvalidDataException("journey-probe-busy");
        if (!Owns(address)) throw new InvalidDataException("journey-probe-origin");
        string reason="journey-probe-bank-config";
        try {
            // Re-read target from the installed manifest; never trust a page-supplied URL.
            SetupBankKeys.ReadConfiguration(address.IdnHost);
            probing=true;enrollment.Stop();
            completion=new TaskCompletionSource<Dictionary<string,object>>(TaskCreationOptions.RunContinuationsAsynchronously);
            reason="journey-probe-script";
            await view.CoreWebView2.ExecuteScriptAsync(File.ReadAllText(Path.Combine(root,"setup-test-owner.js")));
            // A script that failed to load returns null instead of throwing, which would otherwise wait out the whole timeout.
            if(await view.CoreWebView2.ExecuteScriptAsync("typeof SetupTestOwner==='object'&&typeof SetupTestOwner.create==='function'")!="true")
                throw new InvalidDataException("journey-probe-script");
            string options=json.Serialize(new {keepGoing=setup.KeepGoing,bankSaved=setup.BankOutcome=="saved",
                firstAnswerMatched=setup.FirstAnswerMatched,firstFailure=setup.FirstAnswerFailure});
            await view.CoreWebView2.ExecuteScriptAsync("globalThis.SetupTestOwnerOptions="+options+";");
            await view.CoreWebView2.ExecuteScriptAsync(@"
          (()=>{const waiting=new Map();let seq=0;
          globalThis.SetupTestOwnerReply=(id,value)=>{const done=waiting.get(id);if(done){waiting.delete(id);done(value);}};
          const api={checkpoint:receipt=>chrome.webview.postMessage({type:'test-owner-progress',receipt}),Date,fetch:(...a)=>fetch(...a),crypto,location,navigator,AbortSignal,btoa:s=>btoa(s),atob:s=>atob(s),
          sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms)),
          native:(action,evidence)=>new Promise(resolve=>{const id=++seq;waiting.set(id,resolve);chrome.webview.postMessage({type:'test-owner-native',id,action,...(action==='answer-lead-evidence'||action==='answer-assessment'?{evidence}:{})});})};
          SetupTestOwner.create(api,SetupTestOwnerOptions).run().then(receipt=>chrome.webview.postMessage({type:'test-owner-receipt',receipt}))
            .catch(()=>chrome.webview.postMessage({type:'test-owner-crash'}));})()");
            reason="journey-probe-timeout";
            var timeout=Task.Delay(TimeSpan.FromMinutes(110));
            if(await Task.WhenAny(completion.Task,timeout)!=completion.Task) throw new InvalidDataException("journey-probe-timeout");
            reason="journey-probe-native";
            return await completion.Task;
        } catch(Exception error) {
            return Stopped(Closed(error,reason));
        }
    }
    private static string Closed(Exception error,string fallback)
    {
        string message=error is InvalidDataException?error.Message:null;
        return message!=null&&System.Text.RegularExpressions.Regex.IsMatch(message,"^[a-z][a-z-]{1,63}$")?message:fallback;
    }
    // Same closed shape as a probe receipt that failed at its first stage, so the result file names the stop.
    private Dictionary<string,object> Stopped(string reason)
    {
        if(setup.KeepGoing)return setup.StoppedJourney(reason);
        var receipt=new Dictionary<string,object> {
            {"schema",1},{"kind","setup-test-owner-journey"},{"mode","LIVE_TEST"},{"pass",false},
            {"bank",new Dictionary<string,object>{{"status","NOT TESTED"}}},
            {"daily",new Dictionary<string,object>{{"status","NOT TESTED"}}},
            {"folder",new Dictionary<string,object>{{"status","NOT TESTED"}}},
            {"connector",new Dictionary<string,object>{{"status","FAIL"},{"reason",reason},{"claudeAiAddConnector","NOT TESTED"}}},
            {"moneyAnswer",new Dictionary<string,object>{{"status","NOT TESTED"}}},
            {"documentAnswer",new Dictionary<string,object>{{"status","NOT TESTED"}}},
            {"firstAnswerMatched",setup.FirstAnswerMatched},{"finishReached",true}};
        try { TestJourneyReceipt.Validate(receipt); }
        catch { throw new InvalidDataException(reason); }
        return receipt;
    }
    private async void OwnerMessage(object sender,CoreWebView2WebMessageReceivedEventArgs args)
    {
        string reason="journey-probe-native-message";
        try {
            if(!probing||!Owns(new Uri(args.Source)))return;
            var message=json.Deserialize<Dictionary<string,object>>(args.WebMessageAsJson);
            if(Object.Equals(message["type"],"test-owner-crash")) {
                completion.TrySetException(new InvalidDataException("journey-probe-script-crash"));return;
            }
            if(Object.Equals(message["type"],"test-owner-receipt")||Object.Equals(message["type"],"test-owner-progress")) {
                reason="journey-probe-receipt-shape";
                var receipt=ControlJson.Object(message["receipt"]);
                // Closed schema is checked again before anything reaches the result file.
                receipt["firstAnswerMatched"]=setup.FirstAnswerMatched;receipt["finishReached"]=true;
                reason="journey-probe-receipt-schema";
                setup.BindJourney(receipt);TestJourneyReceipt.Validate(receipt);
                if(Object.Equals(message["type"],"test-owner-progress")) {setup.RememberJourney(receipt);return;}
                completion.TrySetResult(receipt);return;
            }
            if(!Object.Equals(message["type"],"test-owner-native"))return;
            if(Object.Equals(message["action"],"answer-lead-evidence")||Object.Equals(message["action"],"answer-assessment"))
                ControlJson.Fields(message,"type","id","action","evidence");
            else ControlJson.Fields(message,"type","id","action");
            int id=Convert.ToInt32(message["id"]);if(id<1||id>12)return;
            string action=message["action"] as string;
            object result;
            try {
                if(action=="marker-description") result=new {marker,title="Setup journey invoice"};
                else if(action=="answer-lead-evidence") result=WriteAnswerEvidence(ControlJson.Object(message["evidence"]));
                else if(action=="answer-assessment") {
                    string input=AssessmentInput(ControlJson.Object(message["evidence"]));
                    result=await Task.Run(()=>Observe(action,input));
                }
                else if(action=="drop-marker") {
                    // The chosen folder's native identity is revalidated at the actual write.
                    if(selectedFolder==null)throw new InvalidDataException("TEST_JOURNEY_FOLDER");
                    selectedFolder.Revalidate();
                    using(var file=new FileStream(Path.Combine(folder,"journey-invoice.md"),FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    using(var writer=new StreamWriter(file,new UTF8Encoding(false)))
                        writer.Write("# Setup journey invoice\n"+marker+"\nInvoice amount: USD 731.29. Synthetic test record only.\n");
                    result=new {dropped=true};
                } else if(action=="sandbox-public-token") result=await Task.Run(()=>SandboxToken());
                else if(action=="daily-status"||action=="daily-run") result=await Task.Run(()=>Observe(action));
                else throw new InvalidDataException("TEST_JOURNEY_ACTION");
            } catch(Exception error) {
                // The page turns this into a FAIL at the stage that asked, so the receipt names the step and the cause.
                result=new {error=NativeReason(action,error)};
            }
            reason="journey-probe-native-reply";
            await view.CoreWebView2.ExecuteScriptAsync("SetupTestOwnerReply("+id+","+json.Serialize(result)+")");
        } catch {
            if(completion!=null)completion.TrySetException(new InvalidDataException(reason));
        }
    }
    private string AssessmentInput(Dictionary<string,object> value)
    {
        ControlJson.Fields(value,"question","digest");
        string question=value["question"] as string,digest=value["digest"] as string;
        if(digest==null||!System.Text.RegularExpressions.Regex.IsMatch(digest,@"\A[A-Za-z0-9_-]{43}\z")||
            question==null||question.Length>2048||ContainsSecret(question)||setup.ContainsSecret(question))
            throw new InvalidDataException("TEST_ASSESSMENT_INPUT");
        string stage;
        if(question=="What is the invoice amount in "+marker+"?")stage="document";
        else if(System.Text.RegularExpressions.Regex.IsMatch(question,
            @"\AWhat amount does the bank activity record list for this one Sandbox row: \|[ \t]*\d{4}-\d{2}-\d{2}[ \t]*\|[^\r\n\x00]*\[amount to verify\][^\r\n\x00]*\? Quote this one row only, not a sum\.\z")&&
            Object.Equals(SetupBankKeys.ReadConfiguration(new Uri(origin).IdnHost)["environment"],"sandbox"))stage="money";
        else throw new InvalidDataException("TEST_ASSESSMENT_INPUT");
        if(!assessedStages.Add(stage))throw new InvalidDataException("TEST_ASSESSMENT_REPEAT");
        return json.Serialize(value);
    }
    // This separate file is TEST-only and never enters TestJourneyReceipt.
    // No page-supplied path, arbitrary prose, titles, identifiers or raw errors.
    private object WriteAnswerEvidence(Dictionary<string,object> value)
    {
        ControlJson.Fields(value,"schema","stage","route","leadLine","figures","truncated");
        if(!Object.Equals(value["schema"],1)||!(value["truncated"] is bool))throw new InvalidDataException("TEST_EVIDENCE_SHAPE");
        string stage=value["stage"] as string,route=value["route"] as string,line=value["leadLine"] as string;
        if(stage!="document"&&stage!="money")throw new InvalidDataException("TEST_EVIDENCE_STAGE");
        if(route!="document"&&route!="ledger"&&route!="bank_handoff"&&route!="unknown")throw new InvalidDataException("TEST_EVIDENCE_ROUTE");
        if(line==null||line.Length>4096||!System.Text.RegularExpressions.Regex.IsMatch(line,
            @"\A(?:\[unavailable\]|\[redacted\](?: (?:\[redacted figure\]|USD -?\d{1,14}\.\d{2}) \[redacted\]){0,32}(?: \[truncated\])?)\z"))
            throw new InvalidDataException("TEST_EVIDENCE_LINE");
        var figures=value["figures"] as System.Collections.IEnumerable;
        if(figures==null||value["figures"] is string||value["figures"] is System.Collections.IDictionary)throw new InvalidDataException("TEST_EVIDENCE_FIGURES");
        int count=0;
        foreach(object item in figures) {
            if(++count>128)throw new InvalidDataException("TEST_EVIDENCE_FIGURES");
            var figure=ControlJson.Object(item);ControlJson.Fields(figure,"section","minor","origin");
            string originKind=figure["origin"] as string;
            if(originKind!="target"&&originKind!="synthetic-context"&&originKind!="unverified")throw new InvalidDataException("TEST_EVIDENCE_ORIGIN");
            string section=figure["section"] as string;
            if(section!="lead"&&section!="coverage"&&section!="gaps"&&section!="estimates"&&section!="sourceCheck")
                throw new InvalidDataException("TEST_EVIDENCE_SECTION");
            object minor=figure["minor"];
            if((minor==null)!=(originKind=="unverified"))throw new InvalidDataException("TEST_EVIDENCE_ORIGIN");
            if(minor!=null) {
                if(!(minor is int)&&!(minor is long)&&!(minor is decimal))throw new InvalidDataException("TEST_EVIDENCE_NUMBER");
                decimal number=Convert.ToDecimal(minor);
                if(number!=Decimal.Truncate(number)||Math.Abs(number)>9007199254740991m)throw new InvalidDataException("TEST_EVIDENCE_NUMBER");
            }
        }
        string content=json.Serialize(value);
        if(ContainsSecret(content)||setup.ContainsSecret(content))throw new InvalidDataException("TEST_EVIDENCE_CONTENT");
        // The one-shot reader already validated this protected parent. Recheck
        // every directory at the write; CreateNew also refuses existing links.
        for(string p=evidenceDirectory;!String.IsNullOrEmpty(p);p=Path.GetDirectoryName(p))
            if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)throw new InvalidDataException("TEST_EVIDENCE_DIRECTORY");
        string path=Path.Combine(evidenceDirectory,evidencePrefix+stage+".json");
        using(var file=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None))
        using(var writer=new StreamWriter(file,new UTF8Encoding(false)))writer.Write(content);
        return new {written=true};
    }
    // Closed grammar only: the step, then the kind of failure. No message text, status body or path leaves here.
    private static string NativeReason(string action,Exception error)
    {
        string step=action=="sandbox-public-token"?"sandbox-token":action=="daily-status"?"daily-status":action=="daily-run"?"daily-run":
            action=="drop-marker"?"drop-marker":action=="marker-description"?"marker":action=="answer-lead-evidence"?"answer-evidence":
            action=="answer-assessment"?"answer-assessment":"action";
        string why="failed";
        var web=error as WebException;
        if(web!=null) {
            var http=web.Response as HttpWebResponse;
            if(http!=null) {
                int status=(int)http.StatusCode;http.Close();
                why=status==400?"badrequest":status==401?"unauthorized":status==403?"forbidden":status==429?"ratelimited":status>=500?"servererror":"httperror";
            } else why=web.Status==WebExceptionStatus.Timeout?"timeout":
                web.Status==WebExceptionStatus.SecureChannelFailure||web.Status==WebExceptionStatus.TrustFailure?"tls":
                web.Status==WebExceptionStatus.NameResolutionFailure?"dns":web.Status==WebExceptionStatus.ConnectFailure?"connect":"network";
        } else if(error is InvalidDataException) {
            // Existing fixed codes such as TEST_JOURNEY_NODE or TEST_SANDBOX_TOKEN keep their last word.
            string code=(error.Message??"").ToLowerInvariant();
            code=code.Substring(code.LastIndexOf('_')+1);
            if(System.Text.RegularExpressions.Regex.IsMatch(code,"^[a-z]{2,16}$"))why=code;
        } else if(error is IOException) why="io";
        else if(error is UnauthorizedAccessException) why="access";
        else if(error is System.ComponentModel.Win32Exception) why="process";
        else if(error is KeyNotFoundException) why="shape";
        return "native-"+step+"-"+why;
    }
    private object SandboxToken()
    {
        // Plaid refuses anything below TLS 1.2, which older .NET Framework defaults do not offer.
        ServicePointManager.SecurityProtocol|=SecurityProtocolType.Tls12;
        var request=(HttpWebRequest)WebRequest.Create("https://sandbox.plaid.com/sandbox/public_token/create");
        request.Method="POST";request.ContentType="application/json";request.AllowAutoRedirect=false;
        request.Timeout=request.ReadWriteTimeout=60000;
        // The real Link token names this Brain's signed webhook; without it a Sandbox Item never announces that its history is ready.
        byte[] bytes=Encoding.UTF8.GetBytes(json.Serialize(new {client_id=clientId,secret,institution_id="ins_109508",initial_products=new[]{"transactions"},
            options=new {webhook=origin+"/api/webhooks/plaid"}}));
        try {
            using(var stream=request.GetRequestStream())stream.Write(bytes,0,bytes.Length);
            using(var response=request.GetResponse())using(var reader=new StreamReader(response.GetResponseStream())) {
                var value=json.Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
                string token=value["public_token"] as string;
                if(token==null||!token.StartsWith("public-sandbox-",StringComparison.Ordinal))throw new InvalidDataException("TEST_SANDBOX_TOKEN");
                return new {public_token=token};
            }
        } finally {Array.Clear(bytes,0,bytes.Length);}
    }
    private object Observe(string action,string input=null)
    {
        // Same reviewed runtime and manifest as bank-key-runner. No secret in argv/environment.
        string install=SetupBankKeys.InstallDirectory,manifest=Path.Combine(install,"brain.manifest.json");
        string runner=Path.Combine(root,"setup-test-observe.mjs"),brain=Path.Combine(install,"package","brain.mjs");
        string node=null;
        foreach(string entry in (Environment.GetEnvironmentVariable("PATH")??"").Split(';')) {
            string candidate=Path.Combine(entry.Trim().Trim('"'),"node.exe");if(File.Exists(candidate)){node=candidate;break;}
        }
        if(node==null)throw new InvalidDataException("TEST_JOURNEY_NODE");
        foreach(string file in new[]{node,manifest,brain,runner})
            for(string p=Path.GetFullPath(file);!String.IsNullOrEmpty(p);p=Path.GetDirectoryName(p))
                if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)throw new InvalidDataException("TEST_JOURNEY_FILE");
        string arguments="";
        foreach(string arg in new[]{runner,brain,manifest,new Uri(origin).IdnHost,setup.AccountId,setup.Slug,folder,action}) {
            if(arg.IndexOfAny(new[]{'"','\r','\n','\0'})>=0)throw new InvalidDataException("TEST_JOURNEY_ARGUMENT");
            arguments+=(arguments.Length==0?"":" ")+"\""+arg+"\"";
        }
        var info=new ProcessStartInfo(node,arguments) {UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=install,
            RedirectStandardInput=input!=null,RedirectStandardOutput=true,RedirectStandardError=true};
        info.EnvironmentVariables.Clear();
        foreach(var pair in EngineSession.NarrowEnvironment())info.EnvironmentVariables[pair.Key]=pair.Value;
        info.EnvironmentVariables["BRAIN_NO_WRANGLER_LOGIN"]="1";
        info.EnvironmentVariables["BRAIN_SETUP_TEST_CONTINUE"]="owner-journey-v1";
        using(var child=Process.Start(info)) {
            var output=child.StandardOutput.ReadToEndAsync();var errors=child.StandardError.ReadToEndAsync();
            if(input!=null) {
                byte[] bytes=Encoding.UTF8.GetBytes(input);
                try { child.StandardInput.BaseStream.Write(bytes,0,bytes.Length); }
                finally { Array.Clear(bytes,0,bytes.Length);child.StandardInput.Close(); }
            }
            if(!child.WaitForExit(input==null?30*60*1000:150000)){try{child.Kill();}catch{}throw new InvalidDataException("TEST_JOURNEY_OBSERVE");}
            string text=output.GetAwaiter().GetResult();errors.GetAwaiter().GetResult();
            if(child.ExitCode!=0||text.Length>16384||ContainsSecret(text)||setup.ContainsSecret(text))throw new InvalidDataException("TEST_JOURNEY_OBSERVE");
            return json.DeserializeObject(text);
        }
    }
    public void Dispose() {
        clientId=secret=null;
        if(enrollment!=null)enrollment.Dispose();
        if(window!=null)window.Dispose();view=null;
    }
}

#endif
