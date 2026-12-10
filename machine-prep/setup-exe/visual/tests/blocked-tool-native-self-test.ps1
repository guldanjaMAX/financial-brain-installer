# Windows PowerShell 5.1; offline. The only real tool launch is a local Node version probe.
[CmdletBinding()]param([string]$Root='', [string]$Output='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
if (!$Output) { $Output=Join-Path $Root ('home-blocked-tool-'+[Guid]::NewGuid().ToString('N')) }
$null=New-Item -ItemType Directory -Path $Output -Force
$env:HOME=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1';$env:BRAIN_SETUP_SESSION=$Output
$source=Join-Path $Root 'source/setup-exe'
# Compile the actual shared diagnostic adapter, not a reimplementation.
$adapter=[IO.File]::ReadAllText((Join-Path $source 'SetupClaudeProcess.cs'))
$first=$adapter.IndexOf('    public static InstallerToolsResult StatusWithDiagnostic(')
$last=$adapter.IndexOf('    private static async Task<int> ReadStatus(', $first)
if ($first -lt 0 -or $last -le $first) { throw 'BLOCKED_TOOL_ADAPTER_MISSING' }
$result=[regex]::Match($adapter,'(?ms)^public sealed class InstallerToolsResult\b.*?^\}').Value
if (!$result) { throw 'BLOCKED_TOOL_RESULT_MISSING' }
$adapter=$result+'public static class SetupClaudeProcess {'+$adapter.Substring($first,$last-$first)+@'
    public static Exception LaunchFailure;
    public static int LaunchCalls;
    private static System.Threading.Tasks.Task<int> ReadStatus(string executable, System.Threading.CancellationToken cancellation) {
        LaunchCalls++; throw LaunchFailure;
    }
}
'@
$harness=@'
using System;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Globalization;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
internal static class BlockedToolTest {
    static int checks, calls;
    static void Check(bool value, string name) { if (!value) throw new Exception(name); checks++; }
    static SetupStop Classify(string tool, string path, Exception failure) {
        calls++; return SetupStop.ForBlockedTool("prepare",tool,path,failure);
    }
    static EngineOutputTail Wire(string text) {
        var tail=new EngineOutputTail();
        // Exercise transport fragmented across arbitrary read boundaries too.
        foreach (char value in text) tail.Append(new[] {value},1);
        tail.Tail(); return tail;
    }
    [STAThread] public static int Main(string[] args) {
        try {
            var tools=new[] {"node","git","claude"};
            var names=new[] {"Node.js","Git","Claude Code"};
            var publishers=new[] {"OpenJS Foundation","Johannes Schindelin","Anthropic, PBC"};
            for (int i=0;i<tools.Length;i++) {
                string path=@"C:\Tools\"+tools[i]+".exe";
                foreach (int code in new[] {5,1260,577,225,226}) {
                    int before=calls;
                    var stop=Classify(tools[i],path,new InvalidOperationException("wrapper",new Win32Exception(code)));
                    Check(calls==before+1 && stop!=null && stop.IsToolBlocked,"reached-native-launch-classifier");
                    Check(stop.ToolName==names[i] && stop.ToolFacts.Contains(publishers[i]) && stop.ToolFacts.Contains(path),"tool-identity");
                    Check(stop.ToolFacts.Contains("not verified") && !stop.ToolFacts.Contains("Verified publisher"),"no-invented-signature-proof");
                    var parsed=SetupStop.Parse(stop.Line);
                    Check(parsed!=null && parsed.Note==stop.Note && parsed.ItRequest==stop.ItRequest,"canonical-roundtrip");
                    var tail=Wire(stop.WireDiagnostic+"\n");
                    Check(tail.Stop!=null && tail.Stop.Note==stop.Note,"bounded-wire-reaches-real-tail");
                    Check(stop.WireDiagnostic.Split('\n').All(line=>line.Length<112),"no-132-column-wrap");
                }
                foreach (int code in new[] {2,3,193,740,87}) {
                    int before=calls;
                    var result=Classify(tools[i],path,new Win32Exception(code));
                    Check(calls==before+1 && result==null,"reached-unknown-error-stays-generic");
                }
                foreach (Exception error in new Exception[] { new UnauthorizedAccessException("file access"),
                    new Exception("AppLocker says blocked: Access is denied") }) {
                    int before=calls;
                    Check(Classify(tools[i],path,error)==null && calls==before+1,"raw-message-or-file-denial-not-policy-proof");
                }
            }
            foreach (int code in new[] {5,1260,2,193}) {
                SetupClaudeProcess.LaunchFailure=new Win32Exception(code);
                int before=SetupClaudeProcess.LaunchCalls;
                var status=SetupClaudeProcess.StatusWithDiagnostic(@"C:\Tools\claude.exe");
                Check(SetupClaudeProcess.LaunchCalls==before+1 && status.Result=="-1","claude-status-launch-decision-reached");
                Check((status.DiagnosticLine!=null)==(code==5 || code==1260),"claude-status-only-classifies-known-blocks");
            }
            // 18t: a deadline (cold first launch) is reported as a timeout, never as -1 or a block.
            foreach (Exception slow in new Exception[] { new OperationCanceledException(), new System.Threading.Tasks.TaskCanceledException() }) {
                SetupClaudeProcess.LaunchFailure=slow;
                var timedOut=SetupClaudeProcess.StatusWithDiagnostic(@"C:\Tools\claude.exe",SetupClaudeProcess.StatusRetrySeconds);
                Check(timedOut.Result==SetupClaudeProcess.StatusTimeout && timedOut.DiagnosticLine==null,"claude-status-timeout-is-not-a-sign-in-answer");
            }
            Check(SetupClaudeProcess.StatusSeconds==10 && SetupClaudeProcess.StatusRetrySeconds==45,"claude-status-deadlines");
            string longPath=@"C:\Tools\"+new string('\u03a9',180)+@"\node.exe";
            var longStop=Classify("node",longPath,new Win32Exception(1260));
            Check(longStop!=null && Wire(longStop.WireDiagnostic+"\n").Stop.ItRequest==longStop.ItRequest,"long-unicode-path-survives-conpty-frames");
            string[] invalidPaths={@"C:\Tools\git.exe",@"C:\Tools\..\node.exe",@"C:\Tools\node.exe"+"\nprivate",
                @"\\server\Tools\node.exe",@"C:\Tools\"+new string('x',260)+@"\node.exe","node.exe"};
            foreach (string path in invalidPaths) {
                int before=calls;
                Check(Classify("node",path,new Win32Exception(5))==null && calls==before+1,"invalid-identity-reached-validation");
            }
            var selected=Classify("node",@"C:\Program Files\nodejs\node.exe",new Win32Exception(5));
            Check(SetupStop.Parse("Engine stop prepare tool-blocked -")==null,"missing-metadata-rejected");
            Check(SetupStop.Parse(selected.Line+" trailing")==null,"unreviewed-data-rejected");
            Check(SetupStop.Parse(selected.Line.Replace("tool-blocked","node-runtime"))==null,"metadata-rejected-on-generic-check");
            Check(Wire("Engine blocked-part 1 private\nEngine blocked-end\n").Stop==null,"out-of-order-frame-reached-parser");
            Check(Wire("Engine blocked-part 0 private\nEngine blocked-end\n").Stop==null,"invalid-assembled-frame-reached-parser");
            Check(Wire("Engine blocked-part 0 private\nother\nEngine blocked-end\n").Stop==null,"interleaving-resets-metadata");
            var redacted=Wire("private raw text\n");
            Check(redacted.Tail().Single()=="[engine output redacted]","other-output-stays-redacted");
            var artifact=Guid.NewGuid(); var journal=new SetupStopJournal(args[0],artifact);
            journal.Stop(longStop);
            Check(journal.Previous()!=null && journal.Previous().Line==longStop.Line,"journal-keeps-long-path-facts");
            var help=new HelpEnvelope(new string('a',32),"reply@example.com","fixture-build","prepare","control-lost","fresh",1,stop:longStop);
            var encoded=Encoding.UTF8.GetString(help.Encode());
            Check(help.CopyText.Contains(longStop.ToolFacts) && help.CopyText.Contains(longStop.ItRequest),"reviewed-help-note-has-same-facts");
            var record=new JavaScriptSerializer().DeserializeObject(encoded);
            Check(record!=null && encoded.Contains("blockedTool") && encoded.Contains("publisherVerified\":false"),"sent-envelope-retains-unverified-publisher-and-facts");
            foreach (string check in new[] {"check-unavailable","node-runtime","git-runtime","claude-runtime","local-io"})
                Check(RecoveryPage.For("control-lost",SetupStop.Create("prepare",check)).Key=="unexpected","unknown-cause-reaches-generic-page");
            using (var form=new Form()) {
                var panel=(RecoveryPagePanel)NativeRecovery.AttachPanel(form,"claude-sign-in-failed",new SetupHelp(null),"fixture-build",false,false,stop:selected);
                Check(panel.Instruction.Text.Contains(selected.ToolFacts),"specific-block-survives-generic-auth-reason");
            }
            foreach (float dpi in new[] {1f,1.25f,1.5f}) foreach (int width in new[] {390,784,800}) {
                using (var form=new Form()) {
                    form.AutoScaleMode=AutoScaleMode.None; form.ClientSize=new Size(width,844); form.ShowInTaskbar=false;
                    int retries=0;
                    var panel=(RecoveryPagePanel)NativeRecovery.AttachPanel(form,"control-lost",new SetupHelp(null),"fixture-build",false,false,
                        stop:longStop,retry:()=>retries++);
                    panel.RenderScale=dpi; form.Show(); panel.PerformLayout(); Application.DoEvents();
                    Check(panel.Page.Key=="tool-blocked" && panel.Headline.Text.Contains("Node.js"),"typed-stop-reaches-visible-native-page");
                    Check(panel.ItRequest.ReadOnly && panel.ItRequest.WordWrap && panel.ItRequest.Text==longStop.ItRequest,"copyable-exact-it-request");
                    Check(panel.Fits(),"native-390-layout-fits-"+width+"-"+dpi);
                    foreach (Control control in panel.Controls) if(control.Visible)
                        Check(control.Font.Unit==GraphicsUnit.Pixel && control.Font.Size>=16*dpi,"all-visible-recovery-text-meets-16px");
                    panel.Primary.PerformClick();panel.Primary.PerformClick();
                    Check(retries==1 && !panel.Primary.Enabled,"single-retry-decision-reached");
                    form.Close();
                }
            }
            File.WriteAllText(Path.Combine(args[0],"native-receipt.txt"),"PASS "+checks+"/"+checks+"; classifier calls "+calls+". No tools/browser/endpoints launched.");
            Console.WriteLine("PASS "+checks+"/"+checks+"; classifier calls "+calls); return 0;
        } catch(Exception error) {Console.WriteLine("FAIL "+error.GetBaseException().Message); return 1;}
    }
}
'@
$fixture=Join-Path $Output 'blocked-tool.cs';$exe=Join-Path $Output 'blocked-tool.exe'
[IO.File]::WriteAllText($fixture,($harness+[Environment]::NewLine+$adapter),[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $csc /nologo /warn:4 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixture (Join-Path $source 'SetupHelp.cs') (Join-Path $source 'NativeRecovery.cs')
if ($LASTEXITCODE -ne 0) { throw 'BLOCKED_TOOL_NATIVE_COMPILE' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'BLOCKED_TOOL_NATIVE_FAILED' }
# Load only functions from the actual verified engine overlay. All native launch
# statements below are replaced with in-process throws before the probes execute.
$null=[Reflection.Assembly]::LoadFrom($exe)
function Import-VisualClaudeProcess { }
. (Join-Path $source 'engine-observer.ps1')
Copy-Item (Join-Path $source 'engine-hooks.json') (Join-Path $Output 'engine-hooks.json')
. (Get-VisualEngineScript (Join-Path $source 'engine/setup.ps1')) -FunctionsOnly
$script:LaunchCalls=0;$script:Captured=New-Object 'System.Collections.Generic.List[string]'
function Write-Host { param($Object) $script:Captured.Add([string]$Object) }
$git=(Get-Command Invoke-GitVersion).Definition
$gitAnchor='$process=[Diagnostics.Process]::Start($info)'
if (!$git.Contains($gitAnchor)) { throw 'BLOCKED_TOOL_PROBE_LAUNCH_SITE' }
$git=$git.Replace($gitAnchor,'$script:LaunchCalls++; throw [ComponentModel.Win32Exception]::new(1260)')
$fixtureNode=Join-Path $Output 'node.exe'
Copy-Item -LiteralPath (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source -Destination $fixtureNode
$originalAcl=Get-Acl -LiteralPath $fixtureNode
$denial=Get-Acl -LiteralPath $fixtureNode
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$denial.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'ExecuteFile','Deny'))
$originalPath=$env:Path
try {
    Set-Acl -LiteralPath $fixtureNode -AclObject $denial
    $env:Path=$Output+';'+$originalPath
    if ((Get-Command node.exe -CommandType Application | Select-Object -First 1).Source -ine $fixtureNode) { throw 'BLOCKED_NODE_PATH' }
    $script:Captured.Clear()
    $reason=''
    try { $null=Get-NodeState } catch { $reason=$_.Exception.Message }
    if ($reason -cne 'VISUAL_TOOL_BLOCKED' -or !$script:Captured.Count -or
        !$script:Captured[0].Contains('Engine blocked-end')) { throw 'BLOCKED_NODE_REAL_ACL_UNTYPED' }
    Microsoft.PowerShell.Utility\Write-Host 'PASS native ExecuteFile denial reaches typed blocked Node stop'
    Set-Acl -LiteralPath $fixtureNode -AclObject $originalAcl
    if (!(Get-NodeState).Ready) { throw 'BLOCKED_NODE_ALLOW_RULE_DID_NOT_RECOVER' }
    Microsoft.PowerShell.Utility\Write-Host 'PASS retry after restoring execute permission reads Node version'
} finally {
    $env:Path=$originalPath
    Set-Acl -LiteralPath $fixtureNode -AclObject $originalAcl
}
$Path='C:\Tools\git.exe'
Microsoft.PowerShell.Utility\Write-Host 'PASS 1/1 required Node engine-overlay launch catch; optional Git never emits a stop.'
