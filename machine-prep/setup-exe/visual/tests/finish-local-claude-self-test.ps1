[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output, [string]$Root=(Split-Path $PSScriptRoot -Parent))
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
# Run the Finish dispatch with an inert shell and a synthetic Start menu.
$from=$hostSource.IndexOf('                case "finish-open-local-claude":')
$to=$hostSource.IndexOf('                case "setup-open-folder":',$from)
$localProbe=@'
using System;
using System.Diagnostics;
using System.IO;
using System.Collections.Generic;
public sealed class FinishShortcutProbe {
    string programs;
    int launched, sent;
    bool fail;
    bool CanUseFinishedAddress(string operation) { return operation == "finish"; }
    void Send(object message) { sent++; }
    IDisposable Open(ProcessStartInfo info) {
        if (!info.UseShellExecute || info.Arguments != "" ||
            info.FileName != Path.Combine(programs,"Financial Brain","Financial Brain - open in Claude.lnk"))
            throw new Exception("WRONG_SHORTCUT");
        launched++;
        if (fail) throw new System.ComponentModel.Win32Exception();
        return null;
    }
    void Click(string operation) {
        var message=new Dictionary<string,object>{{"type","finish-open-local-claude"},{"operation",operation}};
        switch ((string)message["type"]) {
            /* DISPATCH */
        }
    }
    public static bool Run(string directory) {
        var p=new FinishShortcutProbe {programs=directory};
        p.Click("finish");
        Directory.CreateDirectory(Path.Combine(directory,"Financial Brain"));
        File.WriteAllText(Path.Combine(directory,"Financial Brain","Financial Brain - open in Claude.lnk"),"fixture");
        p.Click("stale");
        if (p.launched!=0 || p.sent!=0) return false;
        p.fail=true; p.Click("finish");
        if (p.launched!=1 || p.sent!=0) return false;
        p.fail=false; p.Click("finish");
        return p.launched==2 && p.sent==1;
    }
}
'@
$dispatch=$hostSource.Substring($from,$to-$from).Replace('ControlJson.Fields(message, "type", "operation");','')
$dispatch=$dispatch.Replace('Environment.GetFolderPath(Environment.SpecialFolder.Programs)','this.programs').Replace('Process.Start(','Open(')
Add-Type -TypeDefinition $localProbe.Replace('/* DISPATCH */',$dispatch)
if (!([FinishShortcutProbe]::Run($Output))) { throw 'FINISH_SHORTCUT_DISPATCH' }
Write-Host 'PASS local shortcut dispatch, stale operation, missing shortcut and shell failure'
