# Offline Windows PowerShell 5.1. No browser, endpoint, real CLI, credential helper or UI.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Source,
      [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'fixtures/native-source-block.ps1')
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Source=[IO.Path]::GetFullPath($Source); $Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
foreach ($entry in @(Get-ChildItem Env: | Where-Object Name -Match '^(BRAIN_|WEBVIEW2_|CLOUDFLARE_|CF_|GOOGLE_|ANTHROPIC_|OPENAI_|WRANGLER_)')) {
    [Environment]::SetEnvironmentVariable($entry.Name,$null)
}
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:APPDATA=Join-Path $Output 'roaming'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($folder in @($env:HOME,$env:LOCALAPPDATA,$env:APPDATA,$env:TEMP)) { $null=New-Item -ItemType Directory -Path $folder }
$native=Join-Path $Source 'visual/source/setup-exe'
function Between([string]$Text,[string]$From,[string]$To) {
    $a=$Text.IndexOf($From);$b=$Text.IndexOf($To,$a+1)
    if ($a -lt 0 -or $b -le $a) { throw 'FINISHCRASH_SOURCE_ANCHOR_MISSING' }
    return $Text.Substring($a,$b-$a)
}
$launcher=[IO.File]::ReadAllText((Join-Path $native 'VisualLauncher.cs'))
$recovery=[IO.File]::ReadAllText((Join-Path $native 'NativeRecovery.cs'))
# Reproduce the actual missing-kit error before testing the new startup guard.
# Replace only the Known Folder boundary, keeping writer and reader statements.
$engine=[IO.File]::ReadAllText((Join-Path $native 'engine/setup.ps1'))
$entry=[IO.File]::ReadAllText((Join-Path $native 'setup.ps1'))
$script:BundleSha256=[regex]::Match($engine,'(?m)^\$script:BundleSha256 = ''([a-f0-9]{64})''').Groups[1].Value
if ($script:BundleSha256.Length -ne 64) { throw 'BUNDLE_PIN_ANCHOR_MISSING' }
$script:Documents=Join-Path $Output 'documents'
$null=New-Item -ItemType Directory -Path $script:Documents
Invoke-Expression (Between $engine 'function Assert-PlainPath(' 'function Assert-Platform')
$writer=Between $engine '    $root=Join-Path $env:LOCALAPPDATA ''FinancialBrain''' '    if (Test-Path -LiteralPath $kit)'
Invoke-Expression ($writer.Replace("[Environment]::GetFolderPath('MyDocuments')",'$script:Documents'))
$written=$kit
$finished=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436\SETUP-FINISHED.json'
$null=New-Item -ItemType Directory -Path (Split-Path $finished -Parent) -Force
[IO.File]::WriteAllText($finished,'{}')
$null=New-Item -ItemType Directory -Path $written
foreach ($name in @('steps.ps1','start.ps1')) {
    Copy-Item -LiteralPath (Join-Path $Source ('visual/tests/fixtures/engine/'+$name)) -Destination (Join-Path $written $name)
}
$env:BRAIN_SETUP_SESSION=$native
. (Join-Path $native 'engine-observer.ps1')
$readerStart=$entry.IndexOf('        $kitRoot=Join-Path')
if ($readerStart -lt 0) { $readerStart=$entry.IndexOf('        $kit=Join-Path') }
$readerEnd=$entry.IndexOf('        . (Get-VisualEngineScript',$readerStart)
if ($readerStart -lt 0 -or $readerEnd -le $readerStart) { throw 'READER_ANCHOR_MISSING' }
$reader=$entry.Substring($readerStart,$readerEnd-$readerStart)
Invoke-Expression ($reader.Replace("[Environment]::GetFolderPath('MyDocuments')",'$script:Documents'))
Write-Host 'LOADER_REACHED actual Get-VisualEngineScript with synthetic cached kit'
$block=Get-VisualEngineScript (Join-Path $kit 'steps.ps1')
if ($kit -cne $written -or $block -isnot [scriptblock]) { throw 'FINISHED_KIT_LOOKUP_FAILED' }
# The original source fails above in Get-FileHash on the nonexistent LocalAppData kit.
Write-Host 'PASS actual kit lookup and verified overlay; no script/product child executed'
$legacyKit=Join-Path (Join-Path $script:Documents 'Financial Brain') ('kit-'+$script:BundleSha256)
$null=New-Item -ItemType Directory -Path (Split-Path $legacyKit -Parent) -Force
Move-Item -LiteralPath $written -Destination $legacyKit
Invoke-Expression ($reader.Replace("[Environment]::GetFolderPath('MyDocuments')",'$script:Documents'))
$legacyBlock=Get-VisualEngineScript (Join-Path $kit 'steps.ps1')
if ($kit -cne $legacyKit -or $legacyBlock -isnot [scriptblock]) { throw 'LEGACY_FINISHED_KIT_LOOKUP_FAILED' }
Write-Host 'PASS actual legacy Documents loader and verified overlay; no script/product child executed'
$progress=Get-NativeSourceBlock $recovery 'internal static class NativeSetupProgress'
$rerun=Get-NativeSourceBlock $launcher 'internal static class FinishedSetupRerun'
# Compiles the actual candidate methods. UI methods compile but never run.
$code=@'
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Windows.Forms;
/* PROGRESS */
/* RERUN */
public static class FinishCrashProbe {
    static int checks;
    static void Check(bool value) { checks++; if (!value) throw new Exception("FINISHCRASH_ASSERT_"+checks); }
    static string RunPath(string local) { return Path.Combine(local,"FinancialBrainClient","0436"); }
    static string NewLocal(string output, string kind) {
        string local=Path.Combine(output,kind);Directory.CreateDirectory(local);return local;
    }
    static void OldFinish(string local) {
        string run=RunPath(local);Directory.CreateDirectory(run);
        File.WriteAllText(Path.Combine(run,"START-READY.txt"),"Preparation completed; this is not setup or release acceptance.");
        foreach(string name in new[]{"CREATE-DONE.txt","NUMBER-2-DONE.txt","GOOGLE-CONNECTED.txt","CLAUDE-CONNECTED.txt"})
            File.WriteAllText(Path.Combine(run,name),"This stage returned exit zero; live acceptance is separate.");
    }
    public static int Run(string output) {
        string fresh=NewLocal(output,"fresh");int prompts=0,archives=0,failures=0;
        bool stopped=FinishedSetupRerun.Offer(fresh,()=>{throw new Exception("FRESH_MUST_NOT_CHECK_KIT");},()=>{prompts++;return true;},()=>archives++,()=>failures++);
        Check(!stopped && NativeSetupProgress.Read(fresh)=="fresh");
        Check(prompts==0 && archives==0 && failures==0);
        foreach(string generation in new[]{"old","context-only","malformed-context"}) {
            string local=NewLocal(output,generation);
            if(generation=="old") OldFinish(local);
            else { Directory.CreateDirectory(RunPath(local));File.WriteAllText(Path.Combine(RunPath(local),"SETUP-FINISHED.json"),generation=="context-only"?"{}":"{"); }
            Check(FinishedSetupRerun.HasFinished(local));
            prompts=archives=failures=0;
            stopped=FinishedSetupRerun.Offer(local,()=>true,()=>{prompts++;return false;},()=>archives++,()=>failures++);
            Check(stopped && prompts==1 && archives==0 && failures==0);
            Check(Directory.Exists(RunPath(local)));
            stopped=FinishedSetupRerun.Offer(local,()=>true,()=>{prompts++;return true;},()=>{archives++;throw new IOException();},()=>failures++);
            Check(stopped && prompts==2 && archives==1 && failures==1);
            Check(Directory.Exists(RunPath(local)));
        }
        string success=NewLocal(output,"archive-success");OldFinish(success);
        string draft=Path.Combine(success,"FinancialBrainSetup","onboarding-choices-v1.json");
        Directory.CreateDirectory(Path.GetDirectoryName(draft));File.WriteAllText(draft,"synthetic draft");
        string unrelated=Path.Combine(success,"unrelated.txt");File.WriteAllText(unrelated,"keep");
        prompts=archives=failures=0;
        stopped=FinishedSetupRerun.Offer(success,()=>true,()=>{prompts++;return true;},()=>{archives++;FinishedSetupRerun.Archive(success);},()=>failures++);
        Check(!stopped && prompts==1 && archives==1 && failures==0);
        Check(!Directory.Exists(RunPath(success)) && !File.Exists(draft));
        Check(!FinishedSetupRerun.HasFinished(success) && NativeSetupProgress.Read(success)=="fresh");
        string[] backups=Directory.GetDirectories(Path.GetDirectoryName(RunPath(success)),"0436.saved-*");
        Check(backups.Length==1 && File.Exists(Path.Combine(backups[0],"NUMBER-2-DONE.txt")));
        string[] drafts=Directory.GetFiles(Path.GetDirectoryName(draft),"onboarding-choices-v1.json.saved-*");
        Check(drafts.Length==1 && File.ReadAllText(drafts[0])=="synthetic draft" && File.ReadAllText(unrelated)=="keep");
        string failed=NewLocal(output,"archive-failure");OldFinish(failed);
        string failedDraft=Path.Combine(failed,"FinancialBrainSetup","onboarding-choices-v1.json");
        Directory.CreateDirectory(Path.GetDirectoryName(failedDraft));File.WriteAllText(failedDraft,"synthetic draft");
        int directories=0,files=0;bool caught=false;
        try { FinishedSetupRerun.Archive(failed,(a,b)=>{directories++;throw new IOException();},(a,b)=>{files++;File.Move(a,b);}); }
        catch(IOException) { caught=true; }
        Check(caught && directories==1 && files==2); // reached failed move and rollback
        Check(Directory.Exists(RunPath(failed)) && File.ReadAllText(failedDraft)=="synthetic draft");
        Check(Directory.GetFiles(Path.GetDirectoryName(failedDraft),"*.saved-*").Length==0);
        string noDraft=NewLocal(output,"no-draft");OldFinish(noDraft);
        FinishedSetupRerun.Archive(noDraft);
        Check(!Directory.Exists(RunPath(noDraft)) && !FinishedSetupRerun.HasFinished(noDraft));
        // SETUP-FINISHED plus the exact local kit keeps the existing Finish route.
        string documents=Path.Combine(output,"redirected-documents"), digest=new string('a',64);
        string healthy=NewLocal(output,"healthy-context");
        string kit=Path.Combine(healthy,"FinancialBrain","kit-"+digest);
        Directory.CreateDirectory(kit);
        File.WriteAllText(Path.Combine(kit,"steps.ps1"),"fixture");
        File.WriteAllText(Path.Combine(kit,"start.ps1"),"fixture");
        Directory.CreateDirectory(RunPath(healthy));
        File.WriteAllText(Path.Combine(RunPath(healthy),"SETUP-FINISHED.json"),"{}");
        prompts=archives=failures=0;int decisions=0;
        stopped=FinishedSetupRerun.Offer(healthy,()=>{decisions++;return FinishedSetupRerun.KitMissing(healthy,documents,digest);},
            ()=>{prompts++;return true;},()=>archives++,()=>failures++);
        Check(!stopped && decisions==1 && prompts==0 && archives==0 && failures==0);
        foreach(string missing in new[]{"steps.ps1","start.ps1"}) {
            string file=Path.Combine(kit,missing);File.Move(file,file+".saved");
            prompts=archives=failures=decisions=0;
            stopped=FinishedSetupRerun.Offer(healthy,()=>{decisions++;return FinishedSetupRerun.KitMissing(healthy,documents,digest);},
                ()=>{prompts++;return false;},()=>archives++,()=>failures++);
            Check(stopped && decisions==1 && prompts==1 && archives==0 && failures==0);
            Check(File.Exists(Path.Combine(RunPath(healthy),"SETUP-FINISHED.json")));
            File.Move(file+".saved",file);
        }
        // Old owners have only the exact Documents kit. Do not offer archive/start-new.
        string legacy=NewLocal(output,"legacy-context");
        string legacyKit=Path.Combine(documents,"Financial Brain","kit-"+digest);
        Directory.CreateDirectory(legacyKit);
        foreach(string name in new[]{"start.ps1","steps.ps1"}) File.WriteAllText(Path.Combine(legacyKit,name),"fixture");
        Directory.CreateDirectory(RunPath(legacy));File.WriteAllText(Path.Combine(RunPath(legacy),"SETUP-FINISHED.json"),"{}");
        prompts=archives=failures=decisions=0;
        stopped=FinishedSetupRerun.Offer(legacy,()=>{decisions++;return FinishedSetupRerun.KitMissing(legacy,documents,digest);},
            ()=>{prompts++;return true;},()=>archives++,()=>failures++);
        Check(!stopped && decisions==1 && prompts==0 && archives==0 && failures==0);
        foreach(string missing in new[]{"start.ps1","steps.ps1"}) {
            string file=Path.Combine(legacyKit,missing);File.Move(file,file+".saved");
            Check(FinishedSetupRerun.KitMissing(legacy,documents,digest));File.Move(file+".saved",file);
        }
        Check(File.Exists(Path.Combine(RunPath(legacy),"SETUP-FINISHED.json")));
        // Entire current digest kit absent, including an upgrade with an old kit still present.
        string newDigest=new string('b',64);
        prompts=archives=failures=decisions=0;
        stopped=FinishedSetupRerun.Offer(healthy,()=>{decisions++;return FinishedSetupRerun.KitMissing(healthy,documents,newDigest);},
            ()=>{prompts++;return true;},()=>{archives++;FinishedSetupRerun.Archive(healthy);},()=>failures++);
        Check(!stopped && decisions==1 && prompts==1 && archives==1 && failures==0);
        Check(!Directory.Exists(RunPath(healthy)) && Directory.Exists(kit));
        // A failed kit inspection also stops calmly before any archive or engine dispatch.
        string unreadable=NewLocal(output,"unreadable-kit");OldFinish(unreadable);
        prompts=archives=failures=decisions=0;
        stopped=FinishedSetupRerun.Offer(unreadable,()=>{decisions++;throw new IOException();},
            ()=>{prompts++;return true;},()=>archives++,()=>failures++);
        Check(stopped && decisions==1 && prompts==0 && archives==0 && failures==1);
        return checks;
    }
}
'@
$code=$code.Replace('/* PROGRESS */',$progress).Replace('/* RERUN */',$rerun)
Add-Type -TypeDefinition $code -ReferencedAssemblies @('System.Windows.Forms','System.Drawing')
$count=[FinishCrashProbe]::Run($Output)
if ($count -ne 38) { throw 'FINISHCRASH_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' offline native assertions plus 2 actual loader probes; no UI or external process')
