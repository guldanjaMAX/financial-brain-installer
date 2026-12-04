# Windows PowerShell 5.1: exact production broker and overlaid finished repair.
# All product/process boundaries are inert. No browser, credential helper or endpoint.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'DAILYFOLDER_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:BRAIN_NO_WRANGLER_LOGIN='1'
$null=New-Item -ItemType Directory -Path $env:HOME
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA
function Between([string]$Text,[string]$From,[string]$To) {
    $a=$Text.IndexOf($From);$b=$Text.IndexOf($To,$a+1)
    if ($a -lt 0 -or $b -le $a) { throw 'DAILYFOLDER_SOURCE_MISSING' }
    return $Text.Substring($a,$b-$a)
}
$broker=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/SetupBroker.cs'))
$native=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/dailyfolder2-native.cs'))
$native=$native.Replace('/* CONTROL_JSON */',(Between $broker 'internal static class ControlJson' 'internal static class ControlFrame'))
$native=$native.Replace('/* PROJECT_JOURNEY */',(Between $broker '    private void ProjectJourney(' '    private TaskCompletionSource<VerifiedOperationResult> RegisterProductBrowser('))
Add-Type -TypeDefinition $native
if ([DailyFolderNativeProbe]::RunDaily() -ne 6) { throw 'DAILYFOLDER_NATIVE_COUNT' }
$env:BRAIN_SETUP_SESSION=Join-Path $Root 'source/setup-exe'
. (Join-Path $env:BRAIN_SETUP_SESSION 'setup-control.ps1')
. (Join-Path $env:BRAIN_SETUP_SESSION 'engine-observer.ps1')
. (Get-VisualEngineScript (Join-Path $Root 'tests/fixtures/engine/steps.ps1')) -StepsFunctionsOnly
$script:Run=Join-Path $Output 'run';$null=New-Item -ItemType Directory -Path $script:Run
$script:Reached=New-Object 'System.Collections.Generic.List[string]'
$script:Calls=New-Object 'System.Collections.Generic.List[string]'
$script:Identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}
$script:Context=@{schema=1;identity=$script:Identity;hostname='brain.example.invalid';selectedFolder='C:\Business';revision=7}
[IO.File]::WriteAllText((Join-Path $script:Run 'SETUP-FINISHED.json'),'{}')
function Get-ProductPlan { return @{manifest=@{final_hostname='brain.example.invalid';final_hostname_invalid=$false;record_state='provisioned'}} }
function Read-FinishedSetupContext { return $script:Context }
function Get-SetupScopeDigest { return 'c'*64 }
function Invoke-InstallerKitOperation([string]$Operation,$InputData) {
    $script:Calls.Add($Operation)
    if ($Operation -ceq 'stage-status') { return @{status='pending'} }
    if ($Operation -cne 'journey' -or $InputData.repairDaily -isnot [bool] -or -not $InputData.repairDaily -or
        $InputData.selectedFolder -cne $script:Context.selectedFolder -or
        $InputData.identity -ne $script:Identity) { throw 'DAILYFOLDER_REPAIR_BINDING' }
    return @{status='pending';finishAllowed=$true;pendingItems=@('first-answer');manifestIdentity=$script:Identity.manifestIdentity}
}
function Start-Process { throw 'FORBIDDEN_PROCESS' }
function Invoke-BrainCommand { throw 'FORBIDDEN_CLI' }
function Invoke-SetupCommand { throw 'FORBIDDEN_SETUP' }
function Invoke-NumberedFlow { throw 'FORBIDDEN_CREATION' }
function Start-RemainingFirstFiles { throw 'FORBIDDEN_INGEST' }
$env:BRAIN_SETUP_RECONNECT='daily';$env:BRAIN_SETUP_RECONNECT_HOST=$script:Context.hostname
Invoke-FinishedSetupFlow -RepairDaily
if (($script:Calls -join ',') -cne 'stage-status,journey' -or -not $script:Reached.Contains('finished-entry')) { throw 'DAILYFOLDER_ACTUAL_REPAIR_NOT_REACHED' }
$before=$script:Calls.Count;$env:BRAIN_SETUP_RECONNECT_HOST='other.example.invalid';$caught=$false
try { Invoke-FinishedSetupFlow -RepairDaily } catch { $caught=$_.Exception.Message -ceq 'FINAL_HOST_UNPROVEN' }
if (-not $caught -or $script:Calls.Count -ne $before -or $script:Reached.Count -lt 3) { throw 'DAILYFOLDER_HOST_GATE_NOT_REACHED' }
Write-Host 'SUMMARY 8/8 daily broker/finished-route decisions; no external process'
# Replay the actual native capability + daily-only dispatch, including a
# completed journey. The old journey flag characterization above is separate.
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$reopen=Between $hostSource '    private async Task ReopenConnection(' '    private bool RequestFinishCheckStop('
$capability=Between $hostSource '    private bool CanReconnect(' '    private void OpenFinishedAddress('
$dispatch=@'
using System;
using System.Threading;
using System.Threading.Tasks;
public sealed class DailyDispatchProbe {
    string root="fixture",finishOperation="checked-operation";
    Uri finishAddress=new Uri("https://brain.example.invalid/");
    bool reconnectOpening,finishedClaudeRetry;
    bool IsDisposed=false,recovering=false,finishedClaudeActive=false,bankSaving=false,finishClaudePending=false,finishGooglePending=false;
    object visiblePrompt=null,visibleOperation=null;
    int fallbackExit,checks,stops,results;
    Task engineCycle=Task.FromResult(true);
    CancellationTokenSource closed=new CancellationTokenSource();
    sealed class Broker {internal bool Completed;}
    Broker broker;
    bool RequestFinishCheckStop(){stops++;return true;}
    Task StartEngine(string provider,string operation){throw new Exception("NO_JOURNEY_OR_REOPEN_ALLOWED");}
    void Send(object value){if(value.GetType().GetProperty("daily")!=null)results++;}
    static class SetupBankKeys {
        internal sealed class Receipt {internal object Daily=new {state="attention",nextRun=(string)null};}
        internal static int calls;
        internal static Receipt RepairDaily(string root,string host,CancellationToken cancellation){
            if(host!="brain.example.invalid")throw new Exception("HOST_BINDING");calls++;return new Receipt();
        }
    }
    /* CAPABILITY */
    /* REOPEN */
    public static int Run(){
        int count=0;
        foreach(bool verified in new[]{false,true}){
            var probe=new DailyDispatchProbe{broker=new Broker{Completed=verified},finishedClaudeRetry=verified,fallbackExit=verified?0:1};
            int before=SetupBankKeys.calls;
            probe.ReopenConnection("checked-operation","daily").GetAwaiter().GetResult();
            if(SetupBankKeys.calls!=before+1||probe.results!=1||probe.stops!=1||probe.reconnectOpening||probe.checks<2)throw new Exception("DAILY_DISPATCH_NOT_REACHED");count++;
            before=SetupBankKeys.calls;int checkedBefore=probe.checks;
            probe.ReopenConnection("stale-operation","daily").GetAwaiter().GetResult();
            if(SetupBankKeys.calls!=before||probe.checks!=checkedBefore+1)throw new Exception("STALE_CAPABILITY_DECISION");count++;
        }
        return count;
    }
}
'@
$capability=$capability.Replace('return !IsDisposed','checks++; return !IsDisposed')
Add-Type -TypeDefinition $dispatch.Replace('/* CAPABILITY */',$capability).Replace('/* REOPEN */',$reopen)
if([DailyDispatchProbe]::Run() -ne 4){throw 'DAILY_DISPATCH_COUNT'}
Write-Host 'SUMMARY 4/4 actual daily-only pending/completed native dispatch and stale-capability decisions'
