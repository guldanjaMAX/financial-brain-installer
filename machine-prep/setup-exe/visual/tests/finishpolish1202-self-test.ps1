# Offline Windows PowerShell 5.1: actual native methods, inert browser adapter.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'fixtures/native-source-block.ps1')
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FINISHPOLISH_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:APPDATA=Join-Path $Output 'roaming'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:LOCALAPPDATA,$env:APPDATA,$env:TEMP)) {
    $null=New-Item -ItemType Directory -Path $directory
}
$env:INSTALLER_REVIEW_ROOT=$Root
$node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
& $node --test --test-reporter=tap (Join-Path $Root 'tests/commonjs-self-test.cjs') (Join-Path $Root 'tests/finishpolish1202-self-test.cjs') (Join-Path $Root 'tests/nopasskey1202-self-test.cjs') (Join-Path $Root 'tests/browseropen1203-self-test.cjs') (Join-Path $Root 'tests/browseropen2-self-test.cjs')
if ($LASTEXITCODE -ne 0) { throw 'FINISHPOLISH_PAGE_SUITE_FAILED' }
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Reflection;
using System.Threading.Tasks;
using System.Threading;
public sealed class FinishPolishNativeProbe {
    string finishOperation="fixture-operation";
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool IsDisposed, recovering, finishedClaudeActive, reconnectOpening;
    bool finishClaudePending = false, finishGooglePending = false, bankSaving = false;
    object visiblePrompt, visibleOperation;
    int helpers;
    Task ReopenConnection(string operation, string provider) {
        if (operation!="fixture-operation" || provider!="passkey") throw new Exception("HELPER_BINDING");
        helpers++; return Task.FromResult(true);
    }
    sealed class Pump : SynchronizationContext {
        readonly Queue<Action> queue=new Queue<Action>();
        readonly AutoResetEvent ready=new AutoResetEvent(false);
        public override void Post(SendOrPostCallback callback, object state) {
            lock(queue) queue.Enqueue(()=>callback(state)); ready.Set();
        }
        public void Until(Func<bool> done) {
            while(!done()) {
                Action action=null; lock(queue) { if(queue.Count>0) action=queue.Dequeue(); }
                if(action!=null) action();
                else if(!ready.WaitOne(3000)) throw new Exception("ASYNC_DISPATCH_STALLED");
            }
        }
    }
    static Pump pump;
    List<object> sent=new List<object>();
    void Send(object value) { sent.Add(value); }
    static class Clipboard {
        internal static string text;
        internal static void SetText(string value) { text=value; }
        internal static bool ContainsText() { return text!=null; }
        internal static string GetText() { return text; }
        internal static void Clear() { text=null; }
    }
    sealed class Process : IDisposable {
        internal static int calls;
        internal static string failure;
        public static Process Start(ProcessStartInfo info) {
            calls++;
            if (info.FileName!="https://brain.example.invalid/" || !info.UseShellExecute || info.Arguments!="")
                throw new Exception("DEFAULT_BROWSER_TARGET_INVALID");
            if (failure=="win32") throw new System.ComponentModel.Win32Exception();
            if (failure=="invalid") throw new InvalidOperationException();
            return new Process();
        }
        public void Dispose() { }
    }
    /* ACTUAL_METHODS */
    /* ACTUAL_DISPATCH_HELPERS */
    public static int Run() {
        int checks=0; pump=new Pump(); SynchronizationContext.SetSynchronizationContext(pump);
        foreach (string mode in new[] {"done","stale","no-address","disposed","recovering","active","opening","prompt","operation"}) {
            var probe=new FinishPolishNativeProbe();
            Process.calls=0;Process.failure=mode;
            probe.IsDisposed=mode=="disposed";probe.recovering=mode=="recovering";
            probe.finishedClaudeActive=mode=="active";probe.reconnectOpening=mode=="opening";
            if (mode=="no-address") probe.finishAddress=null;
            if (mode=="prompt") probe.visiblePrompt=new object();
            if (mode=="operation") probe.visibleOperation=new object();
            probe.OpenFinishedBrain(mode=="stale"?"stale-operation":"fixture-operation");
            if(mode=="done") pump.Until(()=>probe.sent.Count==1);
            int expected=mode=="done"?1:0;
            if (probe.helpers!=0 || Process.calls!=expected) throw new Exception("CHECKED_HELPER_DECISION_"+mode);checks++;
            if (probe.sent.Count!=(mode=="stale"?0:1)) throw new Exception("ACK_COUNT_"+mode);checks++;
            if (probe.sent.Count>0) {
                var ack=probe.sent[0];var type=ack.GetType();
                if ((string)type.GetProperty("type").GetValue(ack,null)!="brain-open-result" ||
                    (string)type.GetProperty("operation").GetValue(ack,null)!="fixture-operation" ||
                    (string)type.GetProperty("outcome").GetValue(ack,null)!=(mode=="done"?"done":"failed"))
                    throw new Exception("BOUND_ACK_"+mode);
                checks++;
            }
            if (probe.finishOperation!="fixture-operation" || probe.finishedClaudeActive!=(mode=="active"))
                throw new Exception("FINISH_PRESERVED_"+mode);checks++;
            if (mode=="done") {
                probe.OpenFinishedBrain("fixture-operation"); pump.Until(()=>probe.sent.Count==2);
                if (probe.helpers!=0 || Process.calls!=2 || probe.sent.Count!=2) throw new Exception("REPEAT_OPEN");checks++;
            }
        }
        // The ordinary sign-in destination still uses the exact HTTPS default
        // browser launcher after the helper verifies a stored passkey receipt.
        foreach (string failure in new[]{"done","win32","invalid"}) {
            var probe=new FinishPolishNativeProbe(); Process.calls=0; Process.failure=failure;
            probe.OpenFinishedAddress(); pump.Until(()=>probe.sent.Count==1);
            if (Process.calls!=1) throw new Exception("DEFAULT_BROWSER_NOT_REACHED");checks++;
            string outcome=(string)probe.sent[0].GetType().GetProperty("outcome").GetValue(probe.sent[0],null);
            if (outcome!=(failure=="done"?"done":"failed")) throw new Exception("DEFAULT_BROWSER_RESULT");checks++;
        }
        return checks;
    }
}
'@
$methods=@(
    (Get-NativeSourceBlock $source '    private bool CanReconnect(')
    (Get-NativeSourceBlock $source '    private void OpenFinishedAddress(')
    (Get-NativeSourceBlock $source '    private void OpenFinishedBrain(')
) -join "`n"
$harness=$harness.Replace('/* ACTUAL_METHODS */',$methods)
$helperStart=$source.IndexOf('    private readonly Dictionary<string, BrowserDispatch> directBrowsers')
$helperEnd=$source.IndexOf('    private void CopyBrowserLink(', $helperStart)
if ($helperStart -lt 0 -or $helperEnd -le $helperStart) { throw 'BROWSEROPEN2_DISPATCH_SOURCE_MISSING' }
$harness=$harness.Replace('/* ACTUAL_DISPATCH_HELPERS */',$source.Substring($helperStart,$helperEnd-$helperStart))
$provider=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/ProviderSurface.cs'))
$dispatchStart=$provider.IndexOf('internal sealed class BrowserDispatch')
$dispatchEnd=$provider.IndexOf('internal sealed class FolderSelection', $dispatchStart)
if ($dispatchStart -lt 0 -or $dispatchEnd -le $dispatchStart) { throw 'BROWSEROPEN2_DISPATCH_SOURCE_MISSING' }
$harness=$harness+"`n"+$provider.Substring($dispatchStart,$dispatchEnd-$dispatchStart)
Add-Type -TypeDefinition $harness
$count=[FinishPolishNativeProbe]::Run()
if ($count -ne 42) { throw 'FINISHPOLISH_NATIVE_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' native assertions; actual native methods; no browser or endpoint')

& (Join-Path $Root 'tests/nopasskey1202-native-self-test.ps1') -Root $Root
if (-not $?) { throw 'NOPASSKEY_NATIVE_SUITE_FAILED' }

# Both probes compile BrowserDispatch, and Windows PowerShell retains loaded types.
& (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Root 'tests/browseropen1203-native-self-test.ps1') -Root $Root
if ($LASTEXITCODE -ne 0) { throw 'BROWSEROPEN_NATIVE_SUITE_FAILED' }

& (Join-Path $Root 'tests/browseropen2-copy-native-self-test.ps1') -Root $Root
if (-not $?) { throw 'BROWSEROPEN2_COPY_NATIVE_SUITE_FAILED' }
