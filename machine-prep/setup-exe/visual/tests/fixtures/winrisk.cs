using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.ComponentModel;
using System.Threading;
using System.Threading.Tasks;

internal class RiskTests {
    static int failures;
    static string root;
    static void Check(string name, Func<bool> test) {
        try {
            if (!test()) throw new Exception();
            Console.WriteLine("PASS " + name);
        } catch (Exception e) {
            failures++;
            Console.WriteLine("FAIL " + name + " " + e.GetType().Name);
        }
    }
    static string Folder(string name) {
        return Directory.CreateDirectory(Path.Combine(root, name)).FullName;
    }
    [STAThread] public static int Main(string[] args) {
        root = args[0];
        Check("child", () => {
            var method = typeof(EngineSession).GetMethod("EnvironmentBlock", BindingFlags.NonPublic|BindingFlags.Static);
            Environment.SetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH","api-key-v1");
            Environment.SetEnvironmentVariable("CLOUDFLARE_ACCOUNT_ID",new string('a',32));
            Environment.SetEnvironmentVariable("CLOUDFLARE_API_TOKEN",new string('b',40));
            Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY","sk-ant-" + new string('c',40));
            try {
                Func<string,string> block = key => (string)method.Invoke(null, new object[] {
                    new Dictionary<string,string>{{key,root}} });
                var main = block("BRAIN_SETUP_SESSION");
                if (!main.Contains("CLOUDFLARE_API_TOKEN=") || !main.Contains("ANTHROPIC_API_KEY=")) return false;
                foreach (var key in new[]{"BRAIN_SETUP_WARM_NPX","BRAIN_SETUP_RUNTIME_JOIN","BRAIN_SETUP_CLAUDE_PREPARE"}) {
                    var helper = block(key);
                    if (helper.Contains("CLOUDFLARE_") || helper.Contains("ANTHROPIC_API_KEY=")) return false;
                }
                var doctor = block("BRAIN_SETUP_CLAUDE_EXE");
                return doctor.Contains("ANTHROPIC_API_KEY=") && doctor.Contains("BRAIN_SETUP_TEST_AUTH=") &&
                    !doctor.Contains("CLOUDFLARE_");
            } finally {
                foreach (var key in new[]{"BRAIN_SETUP_TEST_AUTH","CLOUDFLARE_ACCOUNT_ID","CLOUDFLARE_API_TOKEN","ANTHROPIC_API_KEY"})
                    Environment.SetEnvironmentVariable(key,null);
            }
        });
        Check("claude", () => {
            var bin = Folder("claude");
            var exe = Path.Combine(bin,"claude.exe");
            File.WriteAllText(exe,"synthetic");
            Environment.SetEnvironmentVariable("USERPROFILE",root);
            Environment.SetEnvironmentVariable("HOME","\"C:\\bad\"");
            Environment.SetEnvironmentVariable("PATH",bin);
            return SetupClaudeProcess.FindClaude() == exe;
        });
        Check("resume", () => {
            var hash = new string('f',64);
            var local = Folder("local");
            var docs = Folder("redirected documents");
            var partial = Folder(Path.Combine("local","FinancialBrain","kit-"+hash));
            File.WriteAllText(Path.Combine(partial,"start.ps1"),"");
            if (!FinishedSetupRerun.KitMissing(local,docs,hash)) return false;
            var previous = Folder(Path.Combine("redirected documents","Financial Brain","kit-"+hash));
            File.WriteAllText(Path.Combine(previous,"start.ps1"),"");
            File.WriteAllText(Path.Combine(previous,"steps.ps1"),"");
            return !FinishedSetupRerun.KitMissing(local,docs,hash);
        });
        Check("sleep", () => {
            var window = new ProbeWindow();
            var now = DateTimeOffset.UtcNow;
            var surface = new ProviderSurface(window, () => now);
            var op = Register(surface, now, false);
            var result = surface.OpenAsync(op);
            now = now.AddHours(2);
            surface.Authorize(op.Operation);
            surface.StartAsync(op).GetAwaiter().GetResult();
            return result.Wait(2000) && result.Result.Result == "expired" && window.opens == 0;
        });
        Check("cancel", () => {
            var surface = new ProviderSurface(new ProbeWindow(), () => DateTimeOffset.UtcNow);
            var op = Register(surface, DateTimeOffset.UtcNow, true);
            var result = surface.OpenAsync(op);
            surface.Authorize(op.Operation);
            surface.StartAsync(op).GetAwaiter().GetResult();
            if (!verifying.WaitOne(2000)) return false;
            return surface.Control(op.Operation,(string)op.Frame["request"],op.Binding,"cancel") &&
                result.Wait(2000) && result.Result.Result == "cancelled" && surface.CurrentView(op)==null;
        });
        Check("draft", () => {
            var local = Folder("draft-local");
            var dir = Folder(Path.Combine("draft-local","FinancialBrainSetup"));
            Environment.SetEnvironmentVariable("LOCALAPPDATA",local);
            var draft = ControlJson.Obj("schema",1,"build","old-build","choices",ControlJson.Obj("slug","old-name"),
                "folderPath",null,"folderIdentity",null,"checkpointDigest",null);
            draft["binding"] = ControlJson.Binding(draft);
            File.WriteAllBytes(Path.Combine(dir,"onboarding-choices-v1.json"),ControlJson.Bytes(draft));
            var current = new SetupOnboarding("current-build",new string('a',64));
            var old = new SetupOnboarding("old-build",new string('a',64));
            return old.RetryDraft()!=null && current.RetryDraft()==null && current.RetryWarning;
        });
        Check("kitwrite", () => {
            var local = Folder("kit-root");
            var kit = Path.Combine(local,"FinancialBrain");
            var stop = SetupStorage.Check("launcher",root,local,@"C:\Setup.exe", p=>10000000000L,
                p=>{ if(p==kit) throw new UnauthorizedAccessException(); },p=>"same");
            return stop!=null && stop.IsFolderBlocked && stop.StorageFolder==kit;
        });
        Check("capacity", () => {
            var local = Folder("denied");
            var stop = SetupStorage.Check("launcher",root,local,@"C:\Setup.exe",
                p=>{ if(p==local) throw new Win32Exception(5); return 10000000000L; },
                p=>{ if(p==local) throw new UnauthorizedAccessException(); },p=>"same");
            return stop!=null && stop.IsFolderBlocked && stop.StorageFolder==local;
        });
        Check("receipt", () => {
            var dir = Folder("tools");
            var status = typeof(SetupClaudeProcess).GetNestedType("ToolsStatus",BindingFlags.NonPublic);
            var constructor = new object[]{Path.Combine(dir,"manifest.json"),@"C:\node.exe",@"C:\brain.mjs"};
            using (var probe = (IDisposable)Activator.CreateInstance(status,BindingFlags.NonPublic|BindingFlags.Instance,null,constructor,null)) {
                var path = Path.Combine(dir,".financial-brain-bootstrap-status.json");
                Thread.Sleep(25);
                File.WriteAllText(path,"{\"schema_version\":2}");
                var handle = File.Open(path,FileMode.Open,FileAccess.Read,FileShare.None);
                var close = new Thread(()=>{ Thread.Sleep(80); handle.Dispose(); });
                close.Start();
                var value = status.GetMethod("Read",BindingFlags.NonPublic|BindingFlags.Instance).Invoke(probe,null);
                close.Join();
                return value != null;
            }
        });
        Check("journal", () => {
            var local = Folder("journal");
            var journal = new SetupStopJournal(local,Guid.NewGuid(),local);
            journal.Stage("prepare");
            journal.Stop(SetupStop.Create("prepare","setup-interrupted"));
            journal.Stage("tools");
            // Drain the late stage before checking the persisted reason.
            ((Task)typeof(SetupStopJournal).GetField("pendingWrite", BindingFlags.NonPublic|BindingFlags.Instance)
                .GetValue(journal)).Wait();
            return journal.Previous().Step=="prepare";
        });
        Check("update", () => {
            var method = typeof(Program).GetMethod("TryStartUpdater",BindingFlags.NonPublic|BindingFlags.Static);
            var start = new System.Diagnostics.ProcessStartInfo(Path.Combine(root,"absent.exe")) { UseShellExecute=false };
            return method!=null && method.Invoke(null,new object[]{start})==null;
        });
        Check("large", () => {
            string exe = @"C:\" + new string('a',150) + "\\" + new string('b',120) + "\\Setup.exe";
            var stop = SetupStop.Storage("launcher","disk-space",root,exe,8);
            return stop!=null && SetupStop.Parse(stop.Line)!=null &&
                !SetupStorage.ValidPath(exe) && SetupStop.Storage("launcher","disk-space",root,exe+"\n",8)==null;
        });
        return failures == 0 ? 0 : 1;
    }
    sealed class ProbeWindow : IProviderWindow {
        public int opens;
        public Task OpenAsync(Uri uri, ProviderCapability cap, CancellationToken token) {
            opens++;
            return Task.FromResult(true);
        }
        public void Finish(bool verified) {}
    }
    static ProviderOperation Register(ProviderSurface surface, DateTimeOffset now, bool throwing) {
        string id = Guid.NewGuid().ToString("N"), binding = new string('b',64);
        var op = new ProviderOperation(ControlJson.Obj("v",2,"type","operation-open","run",id,"lease",id,
            "seq",1,"request",id,"operation",id,"provider","cloudflare","mode","browser","binding",binding));
        surface.Register(new ProviderCapability(id,"cloudflare",binding,"browser",new Uri("https://example.invalid/"),
            null, now.AddMinutes(2), (request, token) => {
                if (throwing) {
                    token.Register(() => {throw new IOException();});
                    verifying.Set();
                }
                return new TaskCompletionSource<VerifiedOperationResult>().Task;
            }));
        return op;
    }
    static readonly ManualResetEvent verifying = new ManualResetEvent(false);
}
