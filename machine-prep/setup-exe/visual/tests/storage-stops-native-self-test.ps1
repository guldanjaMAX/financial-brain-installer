# Windows PowerShell 5.1. Offline native decisions; no application, browser, network or credential launch.
[CmdletBinding()]param([string]$Root='', [Parameter(Mandatory=$true)][string]$Output,
    [ValidateSet('all','s12','cloudflare-wait')][string]$Focus='all')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Path $Output -Force
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:TEMP=$Output; $env:TMP=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path $Root 'source/setup-exe'
$harness=@'
using System;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;
internal static class StorageStopTest {
    static int checks, calls;
    static void Check(bool ok,string label) { if(!ok) throw new Exception(label); checks++; }
    static SetupStop Failure(string folder,Exception error) {
        calls++; return SetupStorage.ForWriteFailure("prepare",folder,@"C:\Example\Setup.exe",error);
    }
    static EngineOutputTail Wire(string text) {
        var tail=new EngineOutputTail();
        foreach(char c in text) tail.Append(new[]{c},1);
        tail.Tail(); return tail;
    }
    static void LowTempSpace() {
        foreach (bool installProbeFails in new[] {true, false}) {
            var stop = SetupStorage.Check("launcher", @"T:\Temp", @"C:\AppData", @"C:\Setup.exe",
                path => {
                    if (path == @"T:\Temp") return 0L;
                    if (installProbeFails) throw new Win32Exception(5);
                    return Int64.MaxValue;
                }, path => { throw new Exception("wrote-before-checking-capacity"); },
                path => { throw new Win32Exception(3); });
            var page = RecoveryPage.For("engine-exited", stop, "fresh");
            Check(stop != null && page.Key == "disk-space" && page.Headline.Contains(@"T:\Temp") &&
                page.Headline.Contains("GB free") && page.Primary == "Try again", "low-temp-capacity-survives-unavailable-volume-readback");
        }
        Console.WriteLine("PASS s12 stop names the TEMP drive and free-space target");
    }
    static string ReadPublishedMarker(string path) {
        string record = null;
        Check(SpinWait.SpinUntil(() => {
            try {
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream)) {
                    reader.ReadLine();
                    record = reader.ReadLine();
                    return record != null;
                }
            } catch (IOException) { return false; }
        }, 5000), "work-boundary-published");
        return record;
    }
    static void CloudflareWait(string folder) {
        string marker = Path.Combine(folder, "FinancialBrainSetup", "interrupted-setup-v1.txt");
        var journal = new SetupStopJournal(folder, Guid.Empty, folder);
        journal.Stage("tools");
        Check(ReadPublishedMarker(marker) == "Engine stage tools", "healthy-tools-wait-must-not-publish-an-engine-stop");
        var reopened = new SetupStopJournal(folder, Guid.Empty, folder).Previous();
        Check(reopened != null && reopened.Step == "tools" && reopened.Check == "setup-interrupted",
            "next-host-recovers-interrupted-tools-boundary");
        journal.Stop(SetupStop.Create("tools", "broker-lease"));
        Check(ReadPublishedMarker(marker) == "Engine stop tools broker-lease -", "verified-stop-retains-stop-record");
        journal.Clear();
        Check(!File.Exists(marker), "successful-completion-clears-boundary");
        Console.WriteLine("PASS healthy tools wait emits no false Cloudflare interruption");
    }
    [STAThread] public static int Main(string[] args) {
        try {
            if (args[1] != "cloudflare-wait") LowTempSpace();
            if (args[1] != "s12") CloudflareWait(args[0]);
            if (args[1] != "all") return 0;
            foreach(int code in new[]{5,112,39,2,3,1260}) {
                int before=calls;
                var stop=Failure(@"C:\Example\Documents",new InvalidOperationException("wrapper",new Win32Exception(code)));
                Check(calls==before+1,"write-decision-reached");
                Check((stop!=null)==(code==5||code==112||code==39),"native-code-not-message");
                if(stop==null) continue;
                Check(stop.Check==(code==5?"folder-blocked":"disk-full"),"specific-cause");
                Check(SetupStop.Parse(stop.Line).Line==stop.Line,"canonical-roundtrip");
                Check(Wire(stop.WireDiagnostic+"\n").Stop.Line==stop.Line,"real-fragmented-conpty-path");
                Check(stop.WireDiagnostic.Split('\n').All(s=>s.Length<112),"bounded-wire");
                var page=RecoveryPage.For("engine-exited",stop,"fresh");
                Check(page.Key==stop.Check && page.Primary=="Try again","specific-page-through-engine-exit");
                if(code==5) Check(page.ItRequest.Contains(@"C:\Example\Setup.exe") && !page.ItRequest.Contains("powershell.exe"),"IT-gets-setup-exe");
                using(var form=new Form()) using(var panel=new RecoveryPagePanel(page)) {
                    form.AutoScaleMode=AutoScaleMode.None; form.ClientSize=new Size(390,844); form.ShowInTaskbar=false;
                    form.Controls.Add(panel); form.Show(); Application.DoEvents(); panel.PerformLayout();
                    Check(panel.Controls.Cast<Control>().Count(c=>c.Visible)>4,"visible-controls-reached-layout-decision");
                    Check(panel.Fits(),"390px-no-horizontal-overflow");
                    foreach(Control c in panel.Controls) if(c.Visible) Check(c.Font.Unit==GraphicsUnit.Pixel && c.Font.Size>=16,"16px-floor");
                    form.Close();
                }
            }
            string longFolder=@"C:\Example\"+new string('\u03a9',210);
            var longStop=Failure(longFolder,new UnauthorizedAccessException());
            Check(longStop!=null && Wire(longStop.WireDiagnostic+"\n").Stop.Line==longStop.Line,"long-unicode-folder-through-real-tail");
            Check(SetupStop.Parse(longStop.Line+" trailing")==null,"trailing-data-rejected-after-parser-reached");
            Check(SetupStop.Parse("Engine stop prepare folder-blocked -")==null,"missing-storage-data-rejected-after-parser-reached");
            foreach(float dpi in new[]{1f,1.25f,1.5f}) using(var form=new Form()) {
                form.AutoScaleMode=AutoScaleMode.None; form.ClientSize=new Size(390,844); form.ShowInTaskbar=false;
                int retries=0;
                var panel=(RecoveryPagePanel)NativeRecovery.AttachPanel(form,"claude-sign-in-failed",new SetupHelp(null),"fixture-build",false,false,
                    stop:longStop,retry:()=>retries++);
                panel.RenderScale=dpi; form.Show(); Application.DoEvents(); panel.PerformLayout();
                Check(panel.Page.Key=="folder-blocked" && panel.Instruction.Text==longStop.StorageAdvice,"specific-cause-survives-generic-reason");
                Check(panel.Controls.Cast<Control>().Count(c=>c.Visible)>4 && panel.Fits(),"long-path-390-layout-reached-"+dpi);
                foreach(Control c in panel.Controls) if(c.Visible) Check(c.Font.Unit==GraphicsUnit.Pixel && c.Font.Size>=16*dpi,"long-path-16px-floor");
                panel.Primary.PerformClick(); panel.Primary.PerformClick();
                Check(retries==1 && !panel.Primary.Enabled,"single-owner-retry-decision-reached");
                form.Close();
            }
            int count=calls;
            Check(Failure(@"C:\Example",new Exception("Access denied; disk full"))==null && calls==count+1,"untyped-text-reaches-generic");
            Check(SetupStorage.SpaceDeficit(true,59,59,20,40)==60,"shared-combined");
            Check(SetupStorage.SpaceDeficit(true,60,60,20,40)==0,"shared-boundary");
            Check(SetupStorage.SpaceDeficit(false,19,100,20,40)==20,"temp-budget");
            Check(SetupStorage.SpaceDeficit(false,20,39,20,40)==40,"install-budget");
            Check(SetupStorage.SpaceDeficit(false,20,40,20,40)==0,"separate-boundary");
            int freeCalls=0,writeCalls=0;
            var low=SetupStorage.Check("prepare",@"C:\Temp",@"D:\Install",@"C:\Example\Setup.exe",
                path=>{freeCalls++;return 0;},path=>{writeCalls++;},path=>path.Substring(0,3));
            Check(low!=null && low.Check=="disk-space" && freeCalls==2 && writeCalls==0,"preflight-before-write-reached-both-volumes");
            freeCalls=writeCalls=0;
            var blocked=SetupStorage.Check("prepare",@"C:\Temp",@"D:\Install",@"C:\Example\Setup.exe",
                path=>{freeCalls++;return Int64.MaxValue;},path=>{writeCalls++;throw new UnauthorizedAccessException();},path=>path.Substring(0,3));
            Check(blocked!=null && blocked.Check=="folder-blocked" && freeCalls==2 && writeCalls==1,"real-check-injected-write-denial");
            string primary=Path.Combine(args[0],"primary"), fallback=Path.Combine(args[0],"fallback");
            Directory.CreateDirectory(primary); Directory.CreateDirectory(fallback);
            // Occupy the primary journal directory with a file: a real failed write, no ACL changes.
            File.WriteAllText(Path.Combine(primary,"FinancialBrainSetup"),"synthetic obstruction");
            var journal=new SetupStopJournal(primary,Guid.Empty,fallback);
            journal.Stop(blocked);
            Check(!journal.Failed && File.Exists(Path.Combine(fallback,"FinancialBrainSetup","interrupted-setup-v1.txt")),"failed-primary-reached-writable-fallback");
            Check(new SetupStopJournal(primary,Guid.Empty,fallback).Previous().Line==blocked.Line,"fallback-recovered-after-reopen");
            journal.Clear();
            Check(!File.Exists(Path.Combine(fallback,"FinancialBrainSetup","interrupted-setup-v1.txt")),"clear-fallback-after-decision-reached");
            Console.WriteLine("PASS "+checks+" checks; "+calls+" classifier calls"); return 0;
        } catch(Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
'@
$files=@((Join-Path $source 'SetupHelp.cs'),(Join-Path $source 'NativeRecovery.cs'))
# Each file has its own using directives. Compile separate source files with csc.
$harnessPath=Join-Path $Output 'StorageStopTest.cs'
[IO.File]::WriteAllText($harnessPath,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe=Join-Path $Output 'storage-stop-test.exe'
& $csc /nologo /target:exe /main:StorageStopTest /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll ('/out:'+$exe) @files $harnessPath
if ($LASTEXITCODE -ne 0) { throw 'STORAGE_NATIVE_COMPILE_FAILED' }
& $exe $Output $Focus
if ($LASTEXITCODE -ne 0) { throw 'STORAGE_NATIVE_TEST_FAILED' }
if ($Focus -ne 'all') { return }

# Exercise the actual write boundary overlay in process; replace only the real write with a synthetic exception.
$null=[Reflection.Assembly]::LoadFrom($exe)
$env:BRAIN_SETUP_SESSION=$Output; $env:BRAIN_SETUP_EXE='C:\Example\Setup.exe'
$script:VisualDiagnosticStage='prepare'
function Import-VisualClaudeProcess { }
. (Join-Path $source 'engine-observer.ps1')
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $Output 'engine-hooks.json')
. (Get-VisualEngineScript (Join-Path $source 'engine/setup.ps1')) -FunctionsOnly
$definition=(Get-Command Get-WorkFolder).Definition
$anchor='$null=New-Item -ItemType Directory -Path $base -Force'
if (!$definition.Contains($anchor)) { throw 'STORAGE_REAL_WRITE_SITE_MISSING' }
$script:WriteCalls=0; $script:Captured=New-Object 'System.Collections.Generic.List[string]'
function Write-Host { param($Object) $script:Captured.Add([string]$Object) }
foreach ($failure in @("throw [UnauthorizedAccessException]::new('synthetic')", "throw [ComponentModel.Win32Exception]::new(112)")) {
    $script:Work=$null; $script:Captured.Clear(); $before=$script:WriteCalls; $caught=$false
    $probe=[scriptblock]::Create($definition.Replace($anchor,('$script:WriteCalls++; '+$failure)))
    try { & $probe } catch { $caught=$_.Exception.Message -ceq 'VISUAL_STORAGE_STOP' }
    if (!$caught -or $script:WriteCalls -ne $before+1 -or !$script:Captured.Count -or
        !$script:Captured[0].Contains('Engine blocked-end')) { throw 'STORAGE_REAL_OVERLAY_FAILED' }
}
Microsoft.PowerShell.Utility\Write-Host 'PASS 2/2 real write-overlay catches; no native tool, browser or endpoint launched.'
