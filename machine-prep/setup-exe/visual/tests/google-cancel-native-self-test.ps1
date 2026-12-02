# Offline Windows test: real broker, process handles, pipes and PowerShell child
# wrapper. All product helpers are fixtures; no browser, credential helper or
# provider request. Loopback listeners are bound/rebound, never contacted.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,
      [Parameter(Mandatory=$true)][string]$Kit,
      [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'GOOGLE_CANCEL_OUTPUT_MUST_BE_FRESH' }
$Root=[IO.Path]::GetFullPath($Root)
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$source=Join-Path $Root 'source/setup-exe'
$env:HOME=$Output;$env:USERPROFILE=$Output;$env:LOCALAPPDATA=$Output;$env:APPDATA=$Output
$env:TEMP=$Output;$env:TMP=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_SETUP_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
Copy-Item -LiteralPath (Join-Path $source 'setup-control.ps1') -Destination $Output
# Extract only the real argument quoting function, never execute the kit entry.
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Kit 'steps.ps1'),[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'GOOGLE_CANCEL_KIT_PARSE' }
$quote=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -ceq 'ConvertTo-FirstFilesNativeArgument'},$true)
if ($null -eq $quote) { throw 'GOOGLE_CANCEL_QUOTING_MISSING' }
$kitFixture=@'
param([string]$FixtureExe,[string]$Folder,[string]$Mode)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
try {
    if ([Console]::In.Read() -ne 49) { throw 'FIXTURE_START_BARRIER' }
    . (Join-Path (Split-Path $PSScriptRoot -Parent) 'setup-control.ps1')
    Assert-SetupControlLive
    $result=@(Invoke-SetupControlChild $FixtureExe @('child',$Folder,$Mode)) -join ''
    if ($script:NativeExit -ne 0) { throw 'FIXTURE_CHILD_EXIT' }
    [IO.File]::WriteAllText((Join-Path $Folder 'receipt.txt'),$result)
    Write-SetupStatus 'setup' 'verified' 'none' ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path -LiteralPath (Join-Path $Folder 'finished.txt'))) {
        if ($clock.ElapsedMilliseconds -gt 5000) { throw 'FIXTURE_FINISH_TIMEOUT' }
        Start-Sleep -Milliseconds 10
    }
    exit 0
} catch { [Console]::Error.WriteLine('FIXTURE_KIT_FAILED');exit 1 }
'@
$kitFixture=$kitFixture.Replace('Set-StrictMode -Version 2.0',($quote.Extent.Text+"`r`nSet-StrictMode -Version 2.0"))
[IO.File]::WriteAllText((Join-Path $Output 'kit-template.ps1'),$kitFixture,[Text.UTF8Encoding]::new($false))
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;

internal static class GoogleCancelHarness {
    static readonly string Run = new string('1',32), Catalog = new string('2',64), Binding = new string('3',64);
    const string Build = "fixture-build";
    static int checks;
    static void Check(bool value, string label) { checks++; if (!value) throw new Exception(label); }
    static NamedPipeClientStream Connect(string name) {
        var p = new NamedPipeClientStream(".",name,PipeDirection.InOut,PipeOptions.Asynchronous);p.Connect(3000);return p;
    }
    static Dictionary<string,object> Read(NamedPipeClientStream pipe) {
        using(var timeout=new CancellationTokenSource(5000))
        using(timeout.Token.Register(pipe.Dispose)) return ControlFrame.Read(pipe,timeout.Token).GetAwaiter().GetResult();
    }
    static void Write(NamedPipeClientStream pipe,Dictionary<string,object> frame) {
        using(var timeout=new CancellationTokenSource(5000))
        using(timeout.Token.Register(pipe.Dispose)) ControlFrame.Write(pipe,frame,timeout.Token).GetAwaiter().GetResult();
    }
    static Dictionary<string,object> Frame(string type,string lease) { return ControlJson.Obj("v",2,"type",type,"run",Run,"lease",lease); }
    static void Until(Func<bool> ready,int limit,string label) {
        var clock=Stopwatch.StartNew();while(!ready()) { if(clock.ElapsedMilliseconds>limit) throw new Exception(label);Thread.Sleep(10); }
    }
    static ProcessStartInfo StartInfo(string exe,string arguments) {
        return new ProcessStartInfo(exe,arguments) { UseShellExecute=false,CreateNoWindow=true,
            WindowStyle=ProcessWindowStyle.Hidden,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true };
    }
    static int Child(string folder,string mode) {
        if(Console.In.Read()!=49) return 71;
        string counter=Path.Combine(folder,"attempts.txt");
        int attempt=File.Exists(counter)?Int32.Parse(File.ReadAllText(counter))+1:1;File.WriteAllText(counter,attempt.ToString());
        string provider=mode=="cloudflare"?"cloudflare":"google";
        using(var pipe=Connect(Environment.GetEnvironmentVariable("BRAIN_SETUP_CONTROL_PIPE"))) {
            Write(pipe,ControlJson.Obj("v",2,"type","hello","run",Run,"build",Build,"catalog",Catalog,"producer","cli"));
            var ack=Read(pipe);string lease=(string)ack["lease"];int seq=Convert.ToInt32(ack["nextSeq"]);
            // The next fixture operation re-presents the existing product choice.
            // The actual product CLI is deliberately absent from this offline test.
            if(attempt>1) {
                string choice=new string('7',32);
                Write(pipe,ControlJson.Obj("v",2,"type","prompt","run",Run,"lease",lease,"seq",seq,"request",choice,
                    "key","google.choice","revision",1,"binding",Binding,"context",ControlJson.Obj("manifestIdentity",Binding)));
                var reply=Read(pipe);var consumed=Frame("consumed",lease);consumed.Add("seq",seq);consumed.Add("request",choice);consumed.Add("outcome","accepted");
                Write(pipe,consumed);seq=Convert.ToInt32(Read(pipe)["nextSeq"]);
                if(Object.Equals(reply["action"],"later")) { Return(pipe,lease);Console.Write("pending");return 0; }
            }
            var listener=new TcpListener(IPAddress.Loopback,0);listener.ExclusiveAddressUse=true;listener.Start();
            try {
                if(attempt==1) File.WriteAllText(Path.Combine(folder,"owned.txt"),Process.GetCurrentProcess().Id+" "+((IPEndPoint)listener.LocalEndpoint).Port);
                string operation=(attempt==1?new string('4',32):new string('8',32)),request=(attempt==1?new string('5',32):new string('9',32));
                Write(pipe,ControlJson.Obj("v",2,"type","operation-open","run",Run,"lease",lease,"seq",seq,"request",request,
                    "operation",operation,"provider",provider,"binding",Binding,"mode","browser"));
                using(var nav=Connect(Environment.GetEnvironmentVariable("BRAIN_SETUP_PROVIDER_PIPE"))) {
                    Write(nav,ControlJson.Obj("v",2,"type","navigate","run",Run,"operation",operation,"provider",provider,
                        "uri",provider=="google"?"https://accounts.google.com/fixture":"https://dash.cloudflare.com/fixture"));Read(nav);
                }
                File.WriteAllText(Path.Combine(folder,"waiting.txt"),"reached");
                if(attempt==1 && provider=="google" && mode!="verified") {
                    // Reproduce F7: this owned producer will not consume native
                    // cancellation until its provider timeout. Broker must stop it.
                    Until(()=>File.Exists(Path.Combine(folder,"fixture-stop.txt")),30000,"fixture-provider-timeout");return 72;
                }
                var proof=ControlJson.Obj("v",2,"type","operation-result","run",Run,"lease",lease,"request",request,
                    "operation",operation,"binding",Binding,"result","verified","reason","none");
                if(provider!="cloudflare") Write(pipe,proof);
                var result=Read(pipe);var done=Frame("consumed",lease);done.Add("seq",seq);done.Add("request",request);
                done.Add("outcome",Object.Equals(result["result"],"verified")?"accepted":"declined");Write(pipe,done);Read(pipe);
                Return(pipe,lease);Console.Write(provider=="cloudflare"?"pending":"verified");return 0;
            } finally { listener.Stop(); }
        }
    }
    static void Return(NamedPipeClientStream pipe,string lease) { Write(pipe,Frame("producer-return",lease));Read(pipe); }
    sealed class Window : IProviderWindow {
        public Task OpenAsync(Uri uri,ProviderCapability capability,CancellationToken token) { return Task.FromResult(true); }
        public void Finish(bool verified) { }
    }
    static void Stop(ProcessIdentity identity) {
        var method=typeof(ProcessIdentity).GetMethod("StopOwned",BindingFlags.Instance|BindingFlags.NonPublic);
        if(method==null) throw new Exception("owned-stop-method-missing");
        method.Invoke(identity,null);
    }
    static void IdentityGuard(string exe) {
        using(var sentinel=Process.Start(StartInfo(exe,"idle"))) {
            try {
                var real=ProcessIdentity.Read(sentinel.Id);
                var constructor=typeof(ProcessIdentity).GetConstructors(BindingFlags.NonPublic|BindingFlags.Instance).Single();
                var wrong=(ProcessIdentity)constructor.Invoke(new object[]{real.Pid,real.Created+1,real.ParentPid});
                bool denied=false;try { Stop(wrong); } catch(TargetInvocationException error) { denied=error.InnerException is InvalidDataException; }
                Check(denied && !sentinel.HasExited,"creation-identity-decision-reached-and-denied");
                Stop(real);Check(sentinel.WaitForExit(1000),"matching-owned-handle-stops");
            } finally { if(!sentinel.HasExited) sentinel.Kill();sentinel.WaitForExit(3000); }
        }
    }
    static void Case(string exe,string output,string mode) {
        string folder=Path.Combine(output,mode);Directory.CreateDirectory(folder);
        string kitScript=Path.Combine(folder,"kit.ps1");File.Copy(Path.Combine(output,"kit-template.ps1"),kitScript);
        var surface=new ProviderSurface(new Window(),()=>DateTimeOffset.UtcNow);
        using(var broker=new SetupBroker(Run,Build,Catalog,()=>DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),surface))
        using(var sentinel=Process.Start(StartInfo(exe,"idle"))) {
            Process kit=null;
            int cancels=0,choices=0,oldSuccess=0,opens=0;ProviderOperation current=null;
            try {
                surface.Opening+=request=>{ current=request;Interlocked.Increment(ref opens);surface.Authorize(request.Operation); };
                broker.OperationAllowed=surface.CanOpen;
                broker.ControlChanged+=frame=>{
                    if(Object.Equals(frame["type"],"operation-result")) {
                        if(Object.Equals(frame["result"],"cancelled")) Interlocked.Increment(ref cancels);
                        if(Object.Equals(frame["operation"],new string('4',32)) && Object.Equals(frame["result"],"verified")) Interlocked.Increment(ref oldSuccess);
                    }
                };
                broker.Prompt+=prompt=>{
                    Interlocked.Increment(ref choices);
                    var reply=ControlJson.Parse(ControlJson.Utf8.GetString(ControlJson.Bytes(prompt.Frame)));reply.Remove("context");
                    reply["type"]="reply";reply.Add("action",mode=="later"?"later":"open");reply.Add("value",null);
                    if(!broker.Submit(new PromptReply(reply))) throw new Exception("choice-submit");
                };
                broker.Start();
                string ps=Path.Combine(Environment.GetEnvironmentVariable("WINDIR"),"System32/WindowsPowerShell/v1.0/powershell.exe");
                string arguments="-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "+EngineSession.QuoteArgument(kitScript)+" "+
                    EngineSession.QuoteArgument(exe)+" "+EngineSession.QuoteArgument(folder)+" "+mode;
                var info=StartInfo(ps,arguments);
                info.EnvironmentVariables["BRAIN_SETUP_SESSION"]=output;info.EnvironmentVariables["BRAIN_SETUP_CONTROL_PIPE"]=broker.PipeName;
                info.EnvironmentVariables["BRAIN_SETUP_CONTROL_RUN"]=Run;info.EnvironmentVariables["BRAIN_SETUP_CONTROL_BUILD"]=Build;
                info.EnvironmentVariables["BRAIN_SETUP_CONTROL_CATALOG"]=Catalog;info.EnvironmentVariables["BRAIN_SETUP_PROVIDER_PIPE"]=broker.NavigationPipeName;
                kit=Process.Start(info);var stdout=kit.StandardOutput.ReadToEndAsync();var stderr=kit.StandardError.ReadToEndAsync();
                broker.RegisterKit(ProcessIdentity.Read(kit.Id));kit.StandardInput.Write('1');kit.StandardInput.Close();
                Until(()=>File.Exists(Path.Combine(folder,"waiting.txt")),8000,"provider-wait-reached");
                Check(opens==1 && current!=null,"real-provider-open-reached");
                string[] owned=File.ReadAllText(Path.Combine(folder,"owned.txt")).Split(' ');
                var clock=Stopwatch.StartNew();
                if(mode!="verified") Check(surface.Control(current.Operation,(string)current.Frame["request"],current.Binding,"cancel"),"real-cancel-decision-reached");
                Until(()=>broker.Completed,mode=="verified"?8000:5000,"parent-lease-completed-within-seconds");
                File.WriteAllText(Path.Combine(folder,"finished.txt"),"done");
                Until(()=>kit.HasExited,mode=="verified"?8000:5000,"kit-return-within-seconds");
                Check(kit.ExitCode==0 && broker.PauseReason==null,"no-control-lost");
                Check(!sentinel.HasExited,"unrelated-process-preserved");
                if(mode=="later" || mode=="retry") {
                    Check(clock.ElapsedMilliseconds<5000 && cancels==1 && oldSuccess==0 && choices==1,"cancel-no-late-success-and-choice-reached");
                    Check(File.ReadAllText(Path.Combine(folder,"attempts.txt"))=="2","one-fresh-child-after-cancel");
                    var rebind=new TcpListener(IPAddress.Loopback,Int32.Parse(owned[1]));rebind.ExclusiveAddressUse=true;rebind.Start();rebind.Stop();checks++;
                    Check(File.ReadAllText(Path.Combine(folder,"receipt.txt"))==(mode=="later"?"pending":"verified"),"choice-result-is-honest");
                } else {
                    Check(File.ReadAllText(Path.Combine(folder,"attempts.txt"))=="1","other-provider-or-success-does-not-retry");
                    Check(mode=="verified"?oldSuccess==1:cancels==1,"normal-proof-or-other-provider-consumed");
                }
                Check(broker.Completed,"parent-lease-reclaimed-and-completed");
                stdout.GetAwaiter().GetResult();stderr.GetAwaiter().GetResult();
            } finally {
                File.WriteAllText(Path.Combine(folder,"fixture-stop.txt"),"stop");
                if(kit!=null) { if(!kit.HasExited) kit.Kill();kit.WaitForExit(3000);kit.Dispose(); }
                if(!sentinel.HasExited) sentinel.Kill();sentinel.WaitForExit(3000);
            }
        }
    }
    static int Main(string[] args) {
        try {
            if(args[0]=="idle") { Console.In.Read();return 0; }
            if(args[0]=="child") return Child(args[1],args[2]);
            string exe=Process.GetCurrentProcess().MainModule.FileName;
            foreach(string mode in new[]{"later","retry","verified","cloudflare"}) Case(exe,args[0],mode);
            IdentityGuard(exe);
            Console.WriteLine("PASS "+checks+"/"+checks+" native Google cancellation checks");return 0;
        } catch(Exception error) { Console.WriteLine("FAIL "+error.GetBaseException().Message+" after "+checks+" reached checks");return 1; }
    }
}
'@
$fixture=Join-Path $Output 'google-cancel-harness.cs'
$exe=Join-Path $Output 'google-cancel-harness.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixture @sources
if ($LASTEXITCODE -ne 0) { throw 'GOOGLE_CANCEL_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'GOOGLE_CANCEL_NATIVE_FAILED' }
