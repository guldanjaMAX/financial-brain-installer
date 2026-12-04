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
    private readonly string folder, marker;
    private WebView2 view;
    private Form window;
    private Timer enrollment;
    private bool enrolling, probing;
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
        if (probing || !Owns(address)) throw new InvalidDataException("TEST_JOURNEY_ORIGIN");
        // Re-read target from the installed manifest; never trust a page-supplied URL.
        SetupBankKeys.ReadConfiguration(address.IdnHost);
        probing=true;enrollment.Stop();
        completion=new TaskCompletionSource<Dictionary<string,object>>(TaskCreationOptions.RunContinuationsAsynchronously);
        await view.CoreWebView2.ExecuteScriptAsync(File.ReadAllText(Path.Combine(root,"setup-test-owner.js")));
        await view.CoreWebView2.ExecuteScriptAsync(@"
          (()=>{const waiting=new Map();let seq=0;
          globalThis.SetupTestOwnerReply=(id,value)=>{const done=waiting.get(id);if(done){waiting.delete(id);done(value);}};
          const api={Date,fetch:(...a)=>fetch(...a),crypto,location,navigator,AbortSignal,btoa:s=>btoa(s),atob:s=>atob(s),
          sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms)),
          native:action=>new Promise(resolve=>{const id=++seq;waiting.set(id,resolve);chrome.webview.postMessage({type:'test-owner-native',id,action});})};
          SetupTestOwner.create(api).run().then(receipt=>chrome.webview.postMessage({type:'test-owner-receipt',receipt}));})()");
        var timeout=Task.Delay(TimeSpan.FromMinutes(110));
        if(await Task.WhenAny(completion.Task,timeout)!=completion.Task) throw new InvalidDataException("TEST_JOURNEY_TIMEOUT");
        return await completion.Task;
    }
    private async void OwnerMessage(object sender,CoreWebView2WebMessageReceivedEventArgs args)
    {
        try {
            if(!probing||!Owns(new Uri(args.Source)))return;
            var message=json.Deserialize<Dictionary<string,object>>(args.WebMessageAsJson);
            if(Object.Equals(message["type"],"test-owner-receipt")) {
                var receipt=ControlJson.Object(message["receipt"]);
                // Closed schema is checked again before anything reaches the result file.
                receipt["firstAnswerMatched"]=setup.FirstAnswerMatched;receipt["finishReached"]=true;
                TestJourneyReceipt.Validate(receipt);
                completion.TrySetResult(receipt);return;
            }
            if(!Object.Equals(message["type"],"test-owner-native"))return;
            ControlJson.Fields(message,"type","id","action");
            int id=Convert.ToInt32(message["id"]);if(id<1||id>12)return;
            string action=message["action"] as string;
            object result;
            if(action=="marker-description") result=new {marker,title="Setup journey invoice"};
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
            await view.CoreWebView2.ExecuteScriptAsync("SetupTestOwnerReply("+id+","+json.Serialize(result)+")");
        } catch {
            if(completion!=null)completion.TrySetException(new InvalidDataException("TEST_JOURNEY_NATIVE"));
        }
    }
    private object SandboxToken()
    {
        var request=(HttpWebRequest)WebRequest.Create("https://sandbox.plaid.com/sandbox/public_token/create");
        request.Method="POST";request.ContentType="application/json";request.AllowAutoRedirect=false;
        request.Timeout=request.ReadWriteTimeout=60000;
        byte[] bytes=Encoding.UTF8.GetBytes(json.Serialize(new {client_id=clientId,secret,institution_id="ins_109508",initial_products=new[]{"transactions"}}));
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
    private object Observe(string action)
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
            RedirectStandardOutput=true,RedirectStandardError=true};
        info.EnvironmentVariables.Clear();
        foreach(var pair in EngineSession.NarrowEnvironment())info.EnvironmentVariables[pair.Key]=pair.Value;
        info.EnvironmentVariables["BRAIN_NO_WRANGLER_LOGIN"]="1";
        info.EnvironmentVariables["BRAIN_SETUP_TEST_CONTINUE"]="owner-journey-v1";
        using(var child=Process.Start(info)) {
            var output=child.StandardOutput.ReadToEndAsync();var errors=child.StandardError.ReadToEndAsync();
            if(!child.WaitForExit(30*60*1000)){try{child.Kill();}catch{}throw new InvalidDataException("TEST_JOURNEY_OBSERVE");}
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
