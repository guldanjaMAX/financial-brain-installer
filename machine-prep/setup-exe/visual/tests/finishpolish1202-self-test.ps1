# Offline Windows PowerShell 5.1: actual native methods, inert browser adapter.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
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
& $node --test --test-reporter=tap (Join-Path $Root 'tests/finishpolish1202-self-test.cjs')
if ($LASTEXITCODE -ne 0) { throw 'FINISHPOLISH_PAGE_SUITE_FAILED' }
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$start=$source.IndexOf('    private bool CanReconnect(')
$end=$source.IndexOf('    private async Task ReopenConnection(',$start)
if ($start -lt 0 -or $end -le $start) { throw 'FINISHPOLISH_NATIVE_SOURCE_MISSING' }
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Reflection;
public sealed class FinishPolishNativeProbe {
    string finishOperation="fixture-operation";
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool IsDisposed, recovering, finishedClaudeActive, finishClaudePending, finishGooglePending, reconnectOpening;
    object visiblePrompt, visibleOperation;
    List<object> sent=new List<object>();
    void Send(object value) { sent.Add(value); }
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
    public static int Run() {
        int checks=0;
        foreach (string mode in new[] {"done","win32","invalid","stale","no-address","disposed","recovering","active","opening","prompt","operation"}) {
            var probe=new FinishPolishNativeProbe();
            Process.calls=0;Process.failure=mode;
            probe.IsDisposed=mode=="disposed";probe.recovering=mode=="recovering";
            probe.finishedClaudeActive=mode=="active";probe.reconnectOpening=mode=="opening";
            if (mode=="no-address") probe.finishAddress=null;
            if (mode=="prompt") probe.visiblePrompt=new object();
            if (mode=="operation") probe.visibleOperation=new object();
            probe.OpenFinishedBrain(mode=="stale"?"stale-operation":"fixture-operation");
            int expected=(mode=="done" || mode=="win32" || mode=="invalid")?1:0;
            if (Process.calls!=expected) throw new Exception("BROWSER_DECISION_"+mode);checks++;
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
                probe.OpenFinishedBrain("fixture-operation");
                if (Process.calls!=2 || probe.sent.Count!=2) throw new Exception("REPEAT_OPEN");checks++;
            }
        }
        return checks;
    }
}
'@
$harness=$harness.Replace('/* ACTUAL_METHODS */',$source.Substring($start,$end-$start))
Add-Type -TypeDefinition $harness
$count=[FinishPolishNativeProbe]::Run()
if ($count -ne 44) { throw 'FINISHPOLISH_NATIVE_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' native assertions; actual native methods; no browser or endpoint')
