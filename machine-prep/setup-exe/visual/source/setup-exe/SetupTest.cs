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

// This file is a compiler input only for -TestBuild. No ambient input enables it.
internal sealed class TestSetup
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    internal static TestSetup Active;
    internal readonly string AccountId, Slug, BundlePath;
    private readonly string resultPath;
    private string cloudflare, anthropic;
    // Last engine progress step the host forwarded to the page (fixed vocabulary, never input text).
    private volatile string lastStep;
    internal bool Completed { get; private set; }
    private readonly object gate = new object();
    private TestSetup(string account, string slug, string token, string key, string result, string bundle)
    { AccountId=account; Slug=slug; cloudflare=token; anthropic=key; resultPath=result; BundlePath=bundle; }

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
                return new TestSetup(account,slug,token,key,output,bundle);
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
        values["CLOUDFLARE_API_TOKEN"]=token;
        values["CLOUDFLARE_ACCOUNT_ID"]=account;
        values["ANTHROPIC_API_KEY"]=key;
        values["BRAIN_SETUP_TEST_AUTH"]="api-key-v1";
        if (Active!=null) values["BRAIN_SETUP_TEST_BUNDLE"]=Active.BundlePath;
    }
    internal static void AddClaudeEnvironment(StringDictionary values)
    {
        string token,key,account;
        if (ForwardedCredentials(out token,out key,out account)) values["ANTHROPIC_API_KEY"]=key;
    }
    internal bool ContainsSecret(string text)
    {
        return text!=null && ((cloudflare!=null && text.Contains(cloudflare)) || (anthropic!=null && text.Contains(anthropic)));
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
    internal void Complete(bool pass, string text, string reason)
    {
        lock(gate) {
            if (Completed) return;
            if (ContainsSecret(text) || ContainsSecret(reason)) { pass=false; text=""; reason="secret-blocked"; }
            var result=new {schema=1,pass=pass,stoppedAt=pass?"answer.check":"failed",cardText=pass?text:null,
                reason=pass?null:StopCode(reason),matched=false,utc=DateTime.UtcNow.ToString("o")};
            // CreateNew prevents overwriting an earlier result or following a pre-existing link.
            using(var stream=new FileStream(resultPath,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using(var writer=new StreamWriter(stream,new UTF8Encoding(false))) writer.Write(Json.Serialize(result));
            Completed=true;
        }
    }
}
#endif
