# Offline Windows 5.1: exact production policy classes and real shortcut overlay.
[CmdletBinding()]param([string]$Root='', [Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
Set-StrictMode -Version 2.0
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$Output=[IO.Path]::GetFullPath($Output)
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output
$env:APPDATA=$Output; $env:TEMP=$Output; $env:TMP=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path $Root 'source/setup-exe'
$provider=[IO.File]::ReadAllText((Join-Path $source 'ProviderSurface.cs'))
$launcher=[IO.File]::ReadAllText((Join-Path $source 'VisualLauncher.cs'))
$begin=$launcher.IndexOf('internal static class SetupInstanceControl')
$instances=$launcher.Substring($begin,$launcher.IndexOf('internal sealed class SetupLaunchLock',$begin)-$begin)
$harness=@'
public static class SetupStartProbe {
 static int count;
 static void Check(bool pass,string name) { if(!pass) throw new Exception(name); count++; Console.WriteLine("PASS "+name); }
 public static int Run(string root) {
  var now=new DateTime(2030,1,2,3,4,5,DateTimeKind.Utc);
  Check(SetupInstanceControl.ShouldStop(1,2,"user","user",now.AddSeconds(-1),now,"Financial Brain Setup","Financial Brain LLC"),"prior-product-reached");
  Check(!SetupInstanceControl.ShouldStop(2,2,"user","user",now.AddSeconds(-1),now,"Financial Brain Setup","Financial Brain LLC"),"never-self");
  Check(!SetupInstanceControl.ShouldStop(1,2,"other","user",now.AddSeconds(-1),now,"Financial Brain Setup","Financial Brain LLC"),"never-other-user");
  Check(!SetupInstanceControl.ShouldStop(1,2,null,"user",now.AddSeconds(-1),now,"Financial Brain Setup","Financial Brain LLC"),"unknown-owner-is-not-authority");
  Check(!SetupInstanceControl.ShouldStop(1,2,"user","user",now.AddSeconds(1),now,"Financial Brain Setup","Financial Brain LLC"),"never-newer-launch");
  Check(!SetupInstanceControl.ShouldStop(1,2,"user","user",now.AddSeconds(-1),now,"Other Setup","Financial Brain LLC"),"never-other-product");
  Check(!SetupInstanceControl.ShouldStop(1,2,"user","user",now.AddSeconds(-1),now,"Financial Brain Setup","Other Company"),"never-other-publisher");
  foreach(string name in new[]{"Dropbox","OneDrive","OneDrive - Example Org","Google Drive","iCloud Drive","iCloudDrive","Box"}) {
   string folder=Path.Combine(root,name); Directory.CreateDirectory(folder);
   string service=CloudSourcePolicy.RootService(folder);
   Check(service!=null,"root-decision-reached-"+name);
   int decisions=0; try {decisions++; CloudSourcePolicy.RequireSubfolder(folder); throw new Exception("ROOT_ACCEPTED");} catch(InvalidDataException) {Check(decisions==1,"root-refused-"+name);}
   string child=Path.Combine(folder,"Statements"); Directory.CreateDirectory(child);
   bool rejected=false; try { FolderSelection.Select(folder,1); } catch(InvalidDataException) { rejected=true; }
   Check(rejected,"real-selection-root-decision-"+name);
   Check(FolderSelection.Select(child,1).Revalidate()!=null,"real-selection-child-"+name);
   CloudSourcePolicy.RequireSubfolder(child); Check(CloudSourcePolicy.RootService(child)==null,"child-accepted-"+name);
   Check(!CloudSourcePolicy.CanSuggestDocuments(folder),"redirected-root-not-suggested-"+name);
   Check(!CloudSourcePolicy.CanSuggestDocuments(child),"redirected-documents-not-suggested-"+name);
  }
  var configured=new[]{new KeyValuePair<string,string>("Dropbox",Path.Combine(root,"custom-sync"))};
  Check(CloudSourcePolicy.RootService(Path.Combine(root,"custom-sync"),configured)=="Dropbox","custom-configured-root");
  Check(CloudSourcePolicy.RootService(Path.Combine(root,"custom-sync","child"),configured)==null,"custom-root-child");
  string custom=Path.Combine(root,"custom-sync"); Directory.CreateDirectory(custom);
  string oldOneDrive=Environment.GetEnvironmentVariable("OneDrive");
  try {
   Environment.SetEnvironmentVariable("OneDrive",custom);
   Check(CloudSourcePolicy.RootService(custom)=="OneDrive","real-relocated-onedrive-environment");
   Check(!CloudSourcePolicy.CanSuggestDocuments(Path.Combine(custom,"Documents")),"custom-cloud-documents-not-suggested");
  } finally { Environment.SetEnvironmentVariable("OneDrive",oldOneDrive); }
  string dropboxMetadata=Path.Combine(root,"Dropbox"); Directory.CreateDirectory(dropboxMetadata);
  string info=Path.Combine(dropboxMetadata,"info.json");
  File.WriteAllText(info,new JavaScriptSerializer().Serialize(new {personal=new {path=custom}}));
  Check(CloudSourcePolicy.RootService(custom)=="Dropbox","real-relocated-dropbox-metadata");
  File.Delete(info);
  foreach(uint flag in new uint[]{0x00400000,0x00001000,0x00040000})
   Check(CloudSourcePolicy.MostlyOnlineOnly(new uint[]{flag,flag,0}),"attribute-warning-"+flag);
  Check(!CloudSourcePolicy.MostlyOnlineOnly(new uint[]{0x1000,0}),"half-is-not-most");
  Check(!CloudSourcePolicy.MostlyOnlineOnly(new uint[0]),"empty-folder-no-warning");
  string local=Path.Combine(root,"local"); Directory.CreateDirectory(local); File.WriteAllText(Path.Combine(local,"fixture.txt"),"fixture");
  Check(!CloudSourcePolicy.MostlyOnlineOnly(local),"real-local-metadata-walk");
  Console.WriteLine("SUMMARY "+count+"/"+count+" policy checks passed"); return count;
 }
}
'@
$fixture=Join-Path $Output 'policies.cs'; $assembly=Join-Path $Output 'policies.dll'
$usings="using System; using System.IO; using System.Linq; using System.Collections.Generic; using System.Diagnostics; using System.Security.Principal; using System.Runtime.InteropServices; using Microsoft.Win32; using System.Web.Script.Serialization;`n"
[IO.File]::WriteAllText($fixture,$usings+$instances+$harness)
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$dependencies=@('ProviderSurface.cs','SetupBroker.cs','ConPtyEngine.cs') | ForEach-Object { Join-Path $source $_ }
& $csc /nologo /target:library ('/out:'+$assembly) /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll $fixture @dependencies
if($LASTEXITCODE -ne 0){throw 'POLICY_COMPILE_FAILED'}
$null=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($assembly))
$null=[SetupStartProbe]::Run($Output)
# Real overlay guard through the same PowerShell function the engine calls.
$env:BRAIN_SETUP_SESSION=$source
. (Join-Path $source 'engine-observer.ps1')
$steps=Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/steps.ps1')
$guard=$steps.Ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Assert-FirstFilesFolder'},$true)
Invoke-Expression $guard.Extent.Text
$script:Reached=New-Object 'System.Collections.Generic.List[string]'
function Assert-LocalPath([string]$Path,[switch]$AllowCloudDirectories){return $Path}
function Get-FirstFilesBlockedFolders{return @()}
$stopped=$false
try { $null=Assert-FirstFilesFolder (Join-Path $Output 'Dropbox') } catch { $stopped=$true }
if(!$stopped -or !$script:Reached.Contains('first-files-folder-guard')){throw 'ENGINE_ROOT_DECISION_NOT_REACHED'}
$accepted=Assert-FirstFilesFolder (Join-Path $Output 'Dropbox/Statements')
if(!$accepted){throw 'ENGINE_SUBFOLDER_NOT_ACCEPTED'}
# Companion kitpath test executes real shortcut function, preserving previous links.
Write-Host 'PASS engine guard reached and subfolder accepted'

# Exercise actual token ownership, product readback and Kill on one synthetic child only.
# Explicit candidates prevent this test from enumerating or stopping any host Setup.
$sleeper=Join-Path $Output 'earlier.cs'; $sleepExe=Join-Path $Output 'earlier.exe'
[IO.File]::WriteAllText($sleeper,'using System.Reflection; [assembly:AssemblyProduct("Financial Brain Setup")][assembly:AssemblyCompany("Financial Brain LLC")] public class Earlier { public static void Main(){System.Threading.Thread.Sleep(30000);} }')
& $csc /nologo /target:winexe ('/out:'+$sleepExe) $sleeper
if($LASTEXITCODE -ne 0){throw 'EARLIER_FIXTURE_COMPILE_FAILED'}
$stopper=Join-Path $Output 'stopper.cs'; $stopExe=Join-Path $Output 'stopper.exe'
[IO.File]::WriteAllText($stopper,$usings+$instances+' public class Stopper { public static void Main(string[] args) { SetupInstanceControl.StopEarlier(new[]{Process.GetCurrentProcess(),Process.GetProcessById(Int32.Parse(args[0]))}); } }')
& $csc /nologo /target:exe ('/out:'+$stopExe) $stopper
if($LASTEXITCODE -ne 0){throw 'STOPPER_FIXTURE_COMPILE_FAILED'}
$child=Start-Process -FilePath $sleepExe -PassThru
try {
    & $stopExe ([string]$child.Id)
    if($LASTEXITCODE -ne 0 -or !$child.WaitForExit(5000)){throw 'EARLIER_FIXTURE_NOT_STOPPED'}
    $log=Join-Path $env:LOCALAPPDATA 'FinancialBrainSetup/startup.log'
    if(!([IO.File]::ReadAllText($log).Contains('Earlier Financial Brain Setup closed.'))){throw 'EARLIER_FIXTURE_LOG_MISSING'}
    Write-Host 'PASS earlier same-user product stopped and logged through real process adapter'
} finally {
    if(!$child.HasExited){$child.Kill();$child.WaitForExit()}
    $child.Dispose()
}
