# Windows PowerShell 5.1, -STA. No browser, Brain CLI, provider or credential helper.
# Compile the actual host sources with MAIN's already reviewed WebView2 SDK.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,
      [Parameter(Mandatory=$true)][string]$Output,
      [Parameter(Mandatory=$true)][string]$WebViewSdk)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw 'STA_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'AUDIT_OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:TEMP=$Output; $env:TMP=$Output; $env:BRAIN_NO_WRANGLER_LOGIN='1'
$Root=[IO.Path]::GetFullPath($Root)
$source=Join-Path $Root 'source/setup-exe'
$harness=@'
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
public static class InstallAuditHarness {
    private static int checks;
    private static void Pump(Task task) {
        var timer=System.Diagnostics.Stopwatch.StartNew();
        while (!task.IsCompleted && timer.ElapsedMilliseconds < 5000) { Application.DoEvents(); Thread.Sleep(1); }
        if (!task.IsCompleted) throw new Exception("BROWSER_LAUNCH_TIMEOUT");
        task.GetAwaiter().GetResult();
    }
    static void WaitBrowser(Func<bool> ready) {
        var timer=System.Diagnostics.Stopwatch.StartNew();
        while (!ready() && timer.ElapsedMilliseconds<5000) { Application.DoEvents(); Thread.Sleep(1); }
        if (!ready()) throw new Exception("BROWSER_UI_TIMEOUT");
    }


    private static void Check(bool value, string name) {
        if (!value) throw new InvalidOperationException("FAIL " + name);
        checks++; Console.WriteLine("PASS " + name);
    }
    private static IEnumerable<Control> Below(Control root) {
        foreach (Control control in root.Controls) {
            yield return control;
            foreach (var child in Below(control)) yield return child;
        }
    }
    private static void Click(Button button) {
        typeof(Button).GetMethod("OnClick", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(button, new object[] { EventArgs.Empty });
    }
    private static void Click(LinkLabel link) {
        typeof(LinkLabel).GetMethod("OnLinkClicked", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(link,
            new object[] { new LinkLabelLinkClickedEventArgs(new LinkLabel.Link()) });
    }
    public static void Run(string root) {
        var tail = new EngineOutputTail();
        var diagnostic = "Engine error start.ps1:240 RUN_FOLDER_EXISTS\n".ToCharArray();
        tail.Append(diagnostic, diagnostic.Length);
        Check(tail.Tail().Single() == "Engine error start.ps1:240 RUN_FOLDER_EXISTS", "actual support tail retains fixed resume code");
        var privateLine = "synthetic private error must never escape\n".ToCharArray();
        tail.Append(privateLine, privateLine.Length);
        Check(tail.Tail().Last() == "[engine output redacted]", "actual support tail redacts unknown content");
        var onboarding = new SetupOnboarding("audit-fixture", new string('a', 64));
        Check(onboarding.RetryDraft() == null && !onboarding.Approved, "empty retry retains no approval");
        var original = ControlJson.Obj("schema", 2, "revision", 3, "displayName", "Sample Books", "slug", "sample-books",
            "ocr", false, "answerModel", "built-in", "folderSelection", ControlJson.Obj("mode", "selected", "selectionId", new string('b', 32)));
        typeof(SetupOnboarding).GetProperty("Choices", BindingFlags.Instance | BindingFlags.NonPublic).GetSetMethod(true).Invoke(onboarding, new object[] { original });
        var draft = onboarding.RetryDraft();
        Check(Object.Equals(draft["displayName"], "Sample Books") && Object.Equals(draft["answerModel"], "built-in"), "actual onboarding preserves text choices");
        Check(Object.Equals(draft["revision"], 1) && ControlJson.Enum(ControlJson.Object(draft["folderSelection"])["mode"], "selected") &&
            onboarding.RetryFolder == null, "invalid selected folder remains unresolved with a fresh revision");
        Check(draft.Count == 7 && !onboarding.Approved && !Object.ReferenceEquals(draft, original), "draft carries no authorization or original object");
        var cap = new ProviderCapability(new string('a', 32), "google", new string('b', 64), "browser",
            new Uri("https://accounts.google.com/"), null, new DateTimeOffset(2030,1,1,0,0,0,TimeSpan.Zero),
            (operation, token) => { throw new InvalidOperationException("PROOF_MUST_NOT_RUN"); });
        foreach (bool throws in new[] { false, true }) {
            using (var form = new Form()) {
                int attempts=0, cancelled=0;
                var window = new WebViewProviderWindow(form, root, action => action(), uri => {
                    attempts++; if (throws) throw new IOException("synthetic dispatch denial"); return attempts > 1;
                });
                window.Cancel = () => cancelled++;
                Pump(window.OpenAsync(new Uri("https://accounts.google.com/"), cap, CancellationToken.None));
                WaitBrowser(()=>Below(form).OfType<RecoveryPagePanel>().Any());
                Check(attempts == 1 && Below(form).OfType<Label>().Any(label => label.Text == "Your browser didn't open"), "failed dispatch reached and explained");
                var buttons=Below(form).OfType<Button>().ToArray();
                var links=Below(form).OfType<LinkLabel>().ToArray();
                Check(buttons.Length == 1 && buttons.Any(button => button.Text == "Open sign-in page") &&
                    links.Any(link => link.Text == "Copy sign-in link"), "fallback retains manual controls and one primary");
                Click(buttons.Single(button => button.Text == "Open sign-in page"));
                var reopened=System.Diagnostics.Stopwatch.StartNew();
                while (attempts < 2 && reopened.ElapsedMilliseconds < 5000) { Application.DoEvents(); Thread.Sleep(1); }
                Check(attempts == 2, "reopen reaches the injected launcher exactly once");
                Click(links.Single(link => link.Text == "Cancel sign-in"));
                Check(cancelled == 1, "cancel reaches the active owner without browser or proof");
            }
        }
        using (var form = new Form()) {
            int attempts=0;
            var window = new WebViewProviderWindow(form, root, action => action(), uri => { attempts++; return true; });
            Pump(window.OpenAsync(new Uri("https://accounts.google.com/"), cap, CancellationToken.None));
            WaitBrowser(()=>attempts==1);
            Check(attempts == 1 && form.Controls.Count == 0, "successful dispatch keeps the existing waiting page");
        }
        Console.WriteLine("NATIVE_CSHARP_CHECKS " + checks);
    }
}
'@
$harnessPath=Join-Path $Output 'InstallAuditHarness.cs'
[IO.File]::WriteAllText($harnessPath,$harness)
$names=@('VisualHost.cs','SetupOnboarding.cs','SetupPrework.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs','SyncFolders.cs','NativeRecovery.cs','SetupHelp.cs','SetupClaudeProcess.cs')
$paths=@($names | ForEach-Object { Join-Path $source $_ })+@($harnessPath)
$compiler=New-Object CodeDom.Compiler.CompilerParameters
$compiler.GenerateInMemory=$true
foreach ($name in @('System.dll','System.Core.dll','System.Web.Extensions.dll','System.Windows.Forms.dll','System.Drawing.dll',
    (Join-Path $WebViewSdk 'Microsoft.Web.WebView2.Core.dll'),(Join-Path $WebViewSdk 'Microsoft.Web.WebView2.WinForms.dll'))) {
    $null=$compiler.ReferencedAssemblies.Add($name)
}
$provider=New-Object Microsoft.CSharp.CSharpCodeProvider
try {
    $null=[Reflection.Assembly]::LoadFrom((Join-Path $WebViewSdk 'Microsoft.Web.WebView2.Core.dll'))
    $null=[Reflection.Assembly]::LoadFrom((Join-Path $WebViewSdk 'Microsoft.Web.WebView2.WinForms.dll'))
    $result=$provider.CompileAssemblyFromFile($compiler,$paths)
    if ($result.Errors.HasErrors) { throw 'AUDIT_HOST_COMPILE_FAILED' }
    $result.CompiledAssembly.GetType('InstallAuditHarness').GetMethod('Run').Invoke($null,@($Output))
} finally { $provider.Dispose() }
# Exercise the actual overlaid resume entry and actual failure formatter.
$env:BRAIN_SETUP_SESSION=Join-Path $Output 'session'
$null=[IO.Directory]::CreateDirectory($env:BRAIN_SETUP_SESSION)
Copy-Item -LiteralPath (Join-Path $source 'engine-hooks.json') -Destination $env:BRAIN_SETUP_SESSION
. (Join-Path $source 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/start.ps1')) -FunctionsOnly
$script:eventCount=0; $script:diagnostics=[Collections.Generic.List[string]]::new()
function Write-VisualEvent { $script:eventCount++ }
function Write-Host([string]$Object) { $script:diagnostics.Add($Object) }
$run=Join-Path $Output 'run'; $null=[IO.Directory]::CreateDirectory($run)
$script:VisualDiagnosticStage='prepare'
$caught=$false
try { Resume-Preparation $run $run { throw 'UNEXPECTED_CONTINUE' } }
catch { $caught=$_.Exception.Message -ceq 'RUN_FOLDER_EXISTS'; Write-VisualEngineFailure $_ }
if (-not $caught -or $script:eventCount -ne 1 -or $script:ResumeChecks -ne 1 -or
    -not ($script:diagnostics | Where-Object { $_ -cmatch '^Engine error (unknown|start.ps1):[0-9]+ RUN_FOLDER_EXISTS$' })) { throw 'FAIL_RESUME_GUARD_DIAGNOSTIC' }
Write-Output 'PASS resume event and ownership guard reached; exact fixed guard code retained'
$script:diagnostics.Clear()
try { throw 'synthetic private error must never escape' } catch { Write-VisualEngineFailure $_ }
if (($script:diagnostics -join '|') -match 'synthetic private' -or
    -not ($script:diagnostics | Where-Object { $_ -cmatch '^Engine error unknown:0 PowerShellError$' })) { throw 'FAIL_PRIVATE_DIAGNOSTIC' }
Write-Output 'PASS unknown errors remain redacted after diagnostic decision'
Write-Output 'SUMMARY 17/17 native checks passed'
