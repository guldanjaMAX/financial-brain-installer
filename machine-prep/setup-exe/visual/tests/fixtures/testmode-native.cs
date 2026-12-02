using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
internal static class TestModeProbe
{
    static int checks;
    static readonly string cf="TESTMODE_CF_SENTINEL_"+new string('x',40), key="sk-ant-TESTMODE_SENTINEL_"+new string('y',40);
    static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern bool CreateHardLink(string newPath,string existing,IntPtr reserved);
    static void Check(bool value,string name) { if(!value)throw new Exception(name); checks++; }
    static void Protect(string path,bool directory) {
        using(var identity=WindowsIdentity.GetCurrent()) {
            FileSystemSecurity acl=directory?(FileSystemSecurity)new DirectorySecurity():new FileSecurity();
            acl.SetOwner(identity.User);acl.SetAccessRuleProtection(true,false);
            acl.AddAccessRule(new FileSystemAccessRule(identity.User,FileSystemRights.FullControl,AccessControlType.Allow));
            if(directory)Directory.SetAccessControl(path,(DirectorySecurity)acl);else File.SetAccessControl(path,(FileSecurity)acl);
        }
    }
    static string Folder(string root,string name) {string path=Path.Combine(root,name);Directory.CreateDirectory(path);Protect(path,true);return path;}
    static string Secret(string folder,string raw=null) {
        string path=Path.Combine(folder,"input.once");
        File.WriteAllText(path,raw??Json.Serialize(new {schema=1,cloudflareAccountId=new string('a',32),cloudflareApiToken=cf,anthropicApiKey=key,slug="robot-probe"}),new UTF8Encoding(false));
        Protect(path,false);
        string bundle=Path.Combine(folder,"test-client.zip");
        if(!File.Exists(bundle))File.WriteAllBytes(bundle,new byte[]{0x50,0x4b,5,6});
        return path;
    }
    static bool Reject(string once,string result) {try{TestSetup.Load(once,result);return false;}catch{return true;}}
    public static int Main(string[] args) {
        try {
            string root=Path.GetFullPath(args[0]);
            Environment.SetEnvironmentVariable("HOME",root);Environment.SetEnvironmentVariable("USERPROFILE",root);
            Environment.SetEnvironmentVariable("BRAIN_NO_WRANGLER_LOGIN","1");
            string folder=Folder(root,"valid"), once=Secret(folder),result=Path.Combine(folder,"result.json");
            var value=TestSetup.Load(once,result);TestSetup.Active=value;
            Check(!File.Exists(once),"read-delete-before-return");
            Check(Reject(once,result),"second-read-reaches-missing-file");
            var engine=new Dictionary<string,string>();TestSetup.AddEngineEnvironment(engine);
            Check(engine["CLOUDFLARE_API_TOKEN"]==cf&&engine["ANTHROPIC_API_KEY"]==key&&engine["CLOUDFLARE_ACCOUNT_ID"]==new string('a',32),"engine-custody");
            Check(engine["BRAIN_SETUP_TEST_BUNDLE"]==Path.Combine(folder,"test-client.zip"),"engine-test-bundle-path");
            var auth=new StringDictionary();TestSetup.AddClaudeEnvironment(auth);
            Check(auth["ANTHROPIC_API_KEY"]==key&&auth["CLOUDFLARE_API_TOKEN"]==null,"claude-custody");
            TestSetup.Active=null;
            Environment.SetEnvironmentVariable("CLOUDFLARE_API_TOKEN",cf);Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY",key);
            Environment.SetEnvironmentVariable("CLOUDFLARE_ACCOUNT_ID",new string('a',32));Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH","api-key-v1");
            engine.Clear();auth.Clear();TestSetup.AddEngineEnvironment(engine);TestSetup.AddClaudeEnvironment(auth);
            Check(engine["CLOUDFLARE_API_TOKEN"]==cf && auth["ANTHROPIC_API_KEY"]==key && auth["CLOUDFLARE_API_TOKEN"]==null,"fresh-assembly-credential-forwarding");
            Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH",null);engine.Clear();auth.Clear();
            TestSetup.AddEngineEnvironment(engine);TestSetup.AddClaudeEnvironment(auth);
            Check(engine.Count==0 && auth.Count==0,"ambient-inputs-without-marker-ignored");
            TestSetup.Active=value;
            value.Complete(true,"Synthetic five-part card",null);
            string receipt=File.ReadAllText(result);
            Check(!receipt.Contains(cf)&&!receipt.Contains(key)&&Object.Equals(Json.Deserialize<Dictionary<string,object>>(receipt)["pass"],true),"clean-result");
            value.Complete(false,key,"late");Check(File.ReadAllText(result)==receipt,"result-latches-once");
            folder=Folder(root,"sentinel");value=TestSetup.Load(Secret(folder),Path.Combine(folder,"result.json"));
            value.Complete(true,cf+key,null);receipt=File.ReadAllText(Path.Combine(folder,"result.json"));
            Check(!receipt.Contains(cf)&&!receipt.Contains(key)&&Object.Equals(Json.Deserialize<Dictionary<string,object>>(receipt)["pass"],false),"sentinel-result-suppressed");
            var tail=new EngineOutputTail();
            foreach(char c in cf+"\n"+key+"\nEngine stage create\n")tail.Append(new[]{c},1);
            string log=String.Join("\n",tail.Tail());
            Check(tail.Stage=="create"&&!log.Contains(cf)&&!log.Contains(key),"fragmented-sentinel-log-suppressed-at-real-parser");
            var note=new HelpEnvelope(new string('1',32),"robot@example.invalid","fixture-build","create","control-lost","fresh",1,
                engineExitCode:1,engineOutput:tail.Tail());
            string support=note.Note+note.CopyText+Encoding.UTF8.GetString(note.Encode());
            Check(!support.Contains(cf)&&!support.Contains(key),"sentinel-support-note-suppressed-at-real-envelope");
            Check(value.ContainsSecret(cf)&&value.ContainsSecret(key),"sentinel-visible-text-guard-positive-controls");
            folder=Folder(root,"reason");value=TestSetup.Load(Secret(folder),Path.Combine(folder,"result.json"));
            value.Complete(false,"","prompt:claude.checkup:at:connect-claude");receipt=File.ReadAllText(Path.Combine(folder,"result.json"));
            Check(Object.Equals(Json.Deserialize<Dictionary<string,object>>(receipt)["reason"],"prompt:claude.checkup:at:connect-claude"),"reason-code-kept");
            folder=Folder(root,"reason-free-text");value=TestSetup.Load(Secret(folder),Path.Combine(folder,"result.json"));
            value.Complete(false,"","Error: C:\\Users\\someone "+key);receipt=File.ReadAllText(Path.Combine(folder,"result.json"));
            Check(!receipt.Contains(key)&&!receipt.Contains("someone"),"reason-free-text-never-echoed");
            folder=Folder(root,"no-bundle");once=Path.Combine(folder,"input.once");
            File.WriteAllText(once,Json.Serialize(new {schema=1,cloudflareAccountId=new string('a',32),cloudflareApiToken=cf,anthropicApiKey=key,slug="robot-probe"}),new UTF8Encoding(false));Protect(once,false);
            Check(Reject(once,Path.Combine(folder,"result.json"))&&File.Exists(once),"missing-test-bundle-rejected-before-read");
            folder=Folder(root,"invalid-json");once=Secret(folder,"invalid");
            Check(Reject(once,Path.Combine(folder,"result.json"))&&!File.Exists(once),"malformed-content-deleted");
            folder=Folder(root,"oversize");once=Secret(folder,new string('x',65537));
            Check(Reject(once,Path.Combine(folder,"result.json"))&&File.Exists(once),"bound-check-before-reading");
            folder=Folder(root,"reader");once=Secret(folder);
            var acl=File.GetAccessControl(once);acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.WorldSid,null),FileSystemRights.Read,AccessControlType.Allow));File.SetAccessControl(once,acl);
            Check(Reject(once,Path.Combine(folder,"result.json"))&&File.Exists(once),"extra-reader-rejected-before-delete");
            folder=Folder(root,"hardlink");once=Secret(folder);
            Check(CreateHardLink(Path.Combine(folder,"alias.once"),once,IntPtr.Zero),"hardlink-positive-control");
            Check(Reject(once,Path.Combine(folder,"result.json"))&&File.Exists(once),"hardlink-rejected-before-delete");
            folder=Folder(root,"existing-result");once=Secret(folder);result=Path.Combine(folder,"result.json");File.WriteAllText(result,"unchanged");
            Check(Reject(once,result)&&File.Exists(once)&&File.ReadAllText(result)=="unchanged","existing-result-not-overwritten");
            string acct=new string('a',32);
            folder=Folder(root,"duplicate-key");
            once=Secret(folder,"{\"schema\":1,\"cloudflareAccountId\":\""+acct+"\",\"cloudflareAccountId\":\""+new string('b',32)+"\",\"cloudflareApiToken\":\""+cf+"\",\"anthropicApiKey\":\""+key+"\",\"slug\":\"robot-probe\"}");
            Check(Reject(once,Path.Combine(folder,"result.json"))&&!File.Exists(once),"repeated-key-rejected-and-deleted");
            folder=Folder(root,"escaped-key");
            once=Secret(folder,"{\"schema\":1,\"cloudflareAccountId\":\""+acct+"\",\"cloudflareApiToken\":\""+cf+"\",\"anthropicApiKey\":\""+key+"\",\"slug\":\"robot-probe\",\"sl\\u0075g\":\"robot-other\"}");
            Check(Reject(once,Path.Combine(folder,"result.json"))&&!File.Exists(once),"escaped-repeated-key-rejected-and-deleted");
            folder=Folder(root,"host-step");value=TestSetup.Load(Secret(folder),Path.Combine(folder,"result.json"));
            value.NoteStep("create");value.NoteStep("Not A Step");value.Complete(false,"","deadline-100-minutes");
            receipt=File.ReadAllText(Path.Combine(folder,"result.json"));
            Check(Object.Equals(Json.Deserialize<Dictionary<string,object>>(receipt)["reason"],"deadline-100-minutes:at:create"),"host-stop-carries-last-engine-step");
            folder=Folder(root,"driver-step");value=TestSetup.Load(Secret(folder),Path.Combine(folder,"result.json"));
            value.NoteStep("deploy");value.Complete(false,"","engine-stop:at:create");
            receipt=File.ReadAllText(Path.Combine(folder,"result.json"));
            Check(Object.Equals(Json.Deserialize<Dictionary<string,object>>(receipt)["reason"],"engine-stop:at:create"),"driver-step-not-doubled");
            Console.WriteLine("PASS "+checks+"/"+checks+" native test-mode checks; network=0, browser=0");return 0;
        } catch {Console.Error.WriteLine("SETUP_TEST_NATIVE_FAILED");return 1;}
    }
}
