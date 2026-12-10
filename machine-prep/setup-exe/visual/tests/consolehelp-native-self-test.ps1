# Offline Windows only. Real note functions and hidden fixture process, no Brain or browser.
[CmdletBinding()]param([string]$Root='', [string]$Kit='', [string]$Output='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
if (-not $Kit) { $Kit=Join-Path $Root 'tests\fixtures\engine' }
if (-not $Output) { $Output=Join-Path $Root ('home-consolehelp-'+[Guid]::NewGuid().ToString('N')) }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=Join-Path $Output 'local'
$env:APPDATA=$Output; $env:TEMP=$Output; $env:TMP=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'; $env:BRAIN_SETUP_PROXY='direct'
Remove-Item Env:BRAIN_SETUP_SESSION -ErrorAction SilentlyContinue
$script:checks=0
function Check([bool]$Value,[string]$Name) {
    $script:checks++
    if (-not $Value) { throw ('CONSOLEHELP_'+$Name) }
}
$desktop=Join-Path $Output 'Desktop'
$null=New-Item -ItemType Directory -Path $desktop
$old=Join-Path $desktop 'Financial Brain help note.txt'
[IO.File]::WriteAllText($old,'old fixture note')
# The AST is the real function source; only the selected definitions enter this test.
function Import-RealFunctions([string]$File,[string[]]$Names) {
    $tokens=$null; $errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($File,[ref]$tokens,[ref]$errors)
    Check ($errors.Count -eq 0) 'native-parser'
    foreach ($name in $Names) {
        $matches=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name},$true))
        Check ($matches.Count -eq 1) ('function-reached-'+$name)
        # Caller dot-sources the returned scriptblocks so their scope is the test's scope.
        [scriptblock]::Create($matches[0].Extent.Text)
    }
}
$setup=Join-Path (Split-Path $Root -Parent) 'setup.ps1'
foreach ($variant in @('setup','kit')) {
    $env:LOCALAPPDATA=Join-Path $Output $variant
    $file=if ($variant -ceq 'setup') { $setup } else { Join-Path $Kit 'start.ps1' }
    $guard=if ($variant -ceq 'setup') { 'Assert-PlainPath' } else { 'Assert-LocalPath' }
    foreach ($block in @(Import-RealFunctions $file @($guard,'Get-HelpNoteFolders','Save-VisibleHelpNote'))) { . $block }
    $expected=Join-Path $env:LOCALAPPDATA 'FinancialBrain\help'
    Check ((@(Get-HelpNoteFolders) -join ',') -ceq $expected) ('local-root-'+$variant)
    for ($i=1; $i -le 12; $i++) {
        $saved=Save-VisibleHelpNote @('fixture-note-'+$i)
        Check ($saved -ceq (Join-Path $expected 'Financial Brain help note.txt')) ('stable-note-'+$variant+'-'+$i)
    }
    Check (@(Get-ChildItem -LiteralPath $expected -File).Count -eq 6) ('bounded-history-'+$variant)
    Check (([IO.File]::ReadAllText($saved)).Trim() -ceq 'fixture-note-12') ('current-content-'+$variant)
    for ($i=1; $i -le 5; $i++) {
        $prior=Join-Path $expected ('Financial Brain help note.previous-'+$i+'.txt')
        Check (([IO.File]::ReadAllText($prior)).Trim() -ceq ('fixture-note-'+(12-$i))) ('ordered-history-'+$variant+'-'+$i)
    }
}
Check (([IO.File]::ReadAllText($old)) -ceq 'old fixture note') 'old-desktop-left-alone'
Check (@(Get-ChildItem -LiteralPath $desktop).Count -eq 1) 'no-desktop-addition'
# Preserve recovery decisions after moving the note away from the run folder.
foreach ($block in @(Import-RealFunctions (Join-Path $Kit 'start.ps1') @('Get-PreparationResumePath','Save-InstallerNote','Get-RunResume'))) { . $block }
$script:Run=Join-Path $Output 'run'; $null=New-Item -ItemType Directory -Path $script:Run
$script:Stage='early-screen'; $script:ResumeChecks=0
$note=Save-InstallerNote @('fixture stop')
$resume=Get-PreparationResumePath $script:Run
Check (Test-Path -LiteralPath $resume -PathType Leaf) 'resume-record-reached'
Check (@(Get-ChildItem -LiteralPath $script:Run).Count -eq 0) 'no-help-copy-in-run'
$script:integrityReached=0
function Test-ClientFiles {
    param([string]$Folder,[switch]$AllowRunFiles)
    $script:integrityReached++
    Check ($prepareAt -ceq 'early-screen') 'resume-stage-preserved'
    throw 'FIXTURE_INTEGRITY_REACHED'
}
try { $null=Get-RunResume $script:Run $script:Run; throw 'FIXTURE_EXPECTED_STOP' }
catch { if ($_.Exception.Message -cne 'FIXTURE_INTEGRITY_REACHED') { throw } }
Check ($script:integrityReached -eq 1 -and $script:ResumeChecks -eq 1) 'resumption-still-requires-integrity'
[IO.File]::WriteAllText($resume,'{"schema":1,"stage":"arbitrary"}')
try { $null=Get-RunResume $script:Run $script:Run; throw 'FIXTURE_EXPECTED_STOP' }
catch { if ($_.Exception.Message -cne 'RUN_FOLDER_EXISTS') { throw } }
Check ($script:integrityReached -eq 1 -and $script:ResumeChecks -eq 2) 'corrupt-resume-reached-and-rejected'
# A fixture node.exe records the actual argv and whether Windows allocated a console.
$childSource=@'
using System;
using System.IO;
using System.Runtime.InteropServices;
class FixtureNode {
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    static int Main(string[] args) {
        File.AppendAllText(Environment.GetEnvironmentVariable("FIXTURE_CALL_LOG"),
            String.Join("|",args) + "|console=" + (GetConsoleWindow() == IntPtr.Zero ? "hidden" : "visible") + "\n");
        if (args.Length == 6 && args[1] == "technician") {
            Console.Out.Write("{\"fixture\":true}");
            Console.Error.Write("fixture error stream, discarded");
            return args[4] == "ok" ? 0 : 7;
        }
        for (int i=0;i<128;i++) { Console.Out.Write(new string('o',4096)); Console.Error.Write(new string('e',4096)); }
        return args[2] == "zero" ? 0 : 7;
    }
}
'@
$cs=Join-Path $Output 'node.cs'; $exe=Join-Path $Output 'node.exe'
[IO.File]::WriteAllText($cs,$childSource)
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:exe /platform:x64 ('/out:'+$exe) $cs
if ($LASTEXITCODE -ne 0) { throw 'CONSOLEHELP_FIXTURE_COMPILE' }
foreach ($block in @(Import-RealFunctions (Join-Path $Kit 'steps.ps1') @('ConvertTo-FirstFilesNativeArgument','New-SetupReadOnlyStartInfo','Invoke-SetupBackgroundProcess','Invoke-HealthCommand','Invoke-SetupCapturedNode','Get-ProductPlan'))) { . $block }
$script:Node=$exe; $env:FIXTURE_CALL_LOG=Join-Path $Output 'calls.txt'
$script:argumentCalls=0; $script:fixtureExit='zero'
function Get-FirstFilesProcessArguments([string]$Mode,[string]$Folder,[double]$Seconds) {
    $script:argumentCalls++
    Check ($Mode -ceq 'health' -and $Folder -ceq '' -and $Seconds -eq 3.5) 'unchanged-health-arguments'
    return @('space argument','trailing\',$script:fixtureExit)
}
$start=New-SetupReadOnlyStartInfo @('space argument','trailing\','zero')
Check ($start.CreateNoWindow -and -not $start.UseShellExecute) 'hidden-start-info'
Check ($start.RedirectStandardOutput -and $start.RedirectStandardError) 'streams-still-discarded'
Check ($start.WorkingDirectory -ceq '') 'inherited-working-directory'
Check ($start.StandardOutputEncoding.CodePage -eq [Console]::OutputEncoding.CodePage) 'native-command-output-encoding-preserved'
Check ($start.EnvironmentVariables['BRAIN_NO_WRANGLER_LOGIN'] -ceq '1') 'inherited-environment'
Check (Invoke-HealthCommand 3.5) 'zero-is-healthy'
Check ($script:HealthExit -eq 0 -and $global:LASTEXITCODE -eq 0) 'zero-exit-preserved'
$script:fixtureExit='seven'
Check (-not (Invoke-HealthCommand 3.5)) 'nonzero-is-unhealthy'
Check ($script:HealthExit -eq 7 -and $global:LASTEXITCODE -eq 7) 'nonzero-exit-preserved'
Check ($script:argumentCalls -eq 2) 'both-decisions-reached'
$calls=@(Get-Content -LiteralPath $env:FIXTURE_CALL_LOG)
Check ($calls.Count -eq 2) 'both-real-launches-reached'
Check ($calls[0] -ceq 'space argument|trailing\|zero|console=hidden') 'real-hidden-zero-and-argv'
Check ($calls[1] -ceq 'space argument|trailing\|seven|console=hidden') 'real-hidden-nonzero-and-argv'
$script:Brain='fixture-brain'; $script:Manifest='fixture-manifest'
$plan=Get-ProductPlan 'ok'
Check ($plan.fixture -eq $true -and $script:NativeExit -eq 0) 'captured-plan-json-and-zero-exit'
try { $null=Get-ProductPlan 'bad'; throw 'FIXTURE_EXPECTED_STOP' }
catch { if ($_.Exception.Message -cne 'PLAN_FAILED') { throw } }
Check ($script:NativeExit -eq 7) 'plan-nonzero-still-stops'
$calls=@(Get-Content -LiteralPath $env:FIXTURE_CALL_LOG)
Check ($calls.Count -eq 4) 'both-plan-launches-reached'
Check ($calls[2] -ceq 'fixture-brain|technician|fixture-manifest|--intent|ok|--json|console=hidden') 'real-plan-hidden-and-exact-argv'
Check ($calls[3] -ceq 'fixture-brain|technician|fixture-manifest|--intent|bad|--json|console=hidden') 'real-failed-plan-hidden-and-exact-argv'
# Compile the actual compatibility launcher, but invoke only its local note helper.
$helpSource=@'
using System;
using System.IO;
using System.Reflection;
// The shell known-folder API ignores a process-only LOCALAPPDATA override.
// Resolve only this known folder to the fixture so the real launcher cannot write owner notes.
static class Environment {
    public static class SpecialFolder {
        public const System.Environment.SpecialFolder LocalApplicationData = System.Environment.SpecialFolder.LocalApplicationData;
        public const System.Environment.SpecialFolder Windows = System.Environment.SpecialFolder.Windows;
    }
    public static string GetFolderPath(System.Environment.SpecialFolder folder) {
        return folder == SpecialFolder.LocalApplicationData
            ? System.Environment.GetEnvironmentVariable("LOCALAPPDATA")
            : System.Environment.GetFolderPath(folder);
    }
}
class HelpProbe {
    static int Main() {
        var save = typeof(LegacyProgram).GetMethod("SaveHelpNote", BindingFlags.Static | BindingFlags.NonPublic);
        if (save == null) return 1;
        string path = null;
        for (int i=1;i<=12;i++) path=(string)save.Invoke(null,new object[] { new[] { "csharp-"+i } });
        string root=Path.Combine(System.Environment.GetEnvironmentVariable("LOCALAPPDATA"),"FinancialBrain","help");
        if (path != Path.Combine(root,"Financial Brain help note.txt")) return 2;
        if (Directory.GetFiles(root,"Financial Brain help note*.txt").Length != 6) return 3;
        if (File.ReadAllText(path).Trim() != "csharp-12") return 4;
        for (int i=1;i<=5;i++)
            if (File.ReadAllText(Path.Combine(root,"Financial Brain help note.previous-"+i+".txt")).Trim() != "csharp-"+(12-i)) return 5;
        return 0;
    }
}
'@
$helpCs=Join-Path $Output 'help.cs'; $helpExe=Join-Path $Output 'help.exe'
[IO.File]::WriteAllText($helpCs,$helpSource)
$launcher=Join-Path $Root 'source\setup-exe\FinancialBrainSetup.cs'
& $csc /nologo /define:TEXT_ONLY /main:HelpProbe /platform:x64 ('/out:'+$helpExe) $helpCs $launcher
if ($LASTEXITCODE -ne 0) { throw 'CONSOLEHELP_LAUNCHER_COMPILE' }
$env:LOCALAPPDATA=Join-Path $Output 'launcher'
& $helpExe
Check ($LASTEXITCODE -eq 0) 'real-launcher-shares-bounded-history'
Write-Host ('PASS '+$script:checks+'/'+$script:checks+' native console/help decisions including compiled launcher')
