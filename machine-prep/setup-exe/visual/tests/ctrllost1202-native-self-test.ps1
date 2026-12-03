param([string]$Root,[string]$Output)
# CTRLLOST-1202 native companion (Windows PowerShell 5.1 + .NET Framework csc).
# Part 1 executes the real kit client Invoke-SetupControlChild with a real child process.
# Part 2 compiles the real SetupBroker.cs and drives a real kit -> cli handoff over the pipe.
# Every case fails on the unpatched 18t sources.
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
$source=Join-Path (Resolve-Path $Root).Path 'source/setup-exe'
$Output=[IO.Path]::GetFullPath($Output)
$null=New-Item -ItemType Directory -Force -Path $Output
$script:Failed=0
function Check([string]$Name,[bool]$Value) { if (!$Value) { $script:Failed++ }; ('{0} {1}' -f $(if ($Value) {'PASS'} else {'FAIL'}),$Name) }

# ---- Part 1: kit client ----
. (Join-Path $source 'setup-control.ps1')
$script:Hosted=@(); $script:WireCalls=0; $script:ReconnectOk=$false
function Write-Host($Object) { $script:Hosted+=[string]$Object }
function ConvertTo-FirstFilesNativeArgument($Value) { return [string]$Value }
function Test-VisualSession { return $true }
function Get-SetupWire([int]$CancelledChild=0) {
    $script:WireCalls++
    if ($script:WireCalls -eq 1 -or $script:ReconnectOk) { return @{pipe=$null;run='r';lease='l';cancelledChild=$false} }
    Stop-SetupControl
}
function Send-SetupFrame($Pipe,$Message) { }
function Read-SetupFrame($Pipe,$Deadline) {
    # Dynamic scope: the caller's $child is the real started process.
    return [pscustomobject]@{v=2;type='producer-handoff-ack';run='r';lease='l';pid=$child.Id}
}
$powershell=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
function Invoke-Case([string[]]$StdErr,[int]$Exit,[bool]$ReconnectOk) {
    $script:Hosted=@(); $script:WireCalls=0; $script:ReconnectOk=$ReconnectOk
    $script:SetupWireFailed=$false; $script:SetupWire=$null; $script:NativeExit=$null
    $lines=($StdErr | ForEach-Object { "[Console]::Error.WriteLine('$_');" }) -join ' '
    $command=$lines+" [Console]::Out.Write('{}'); exit $Exit"
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $thrown=$null; $result=$null
    try { $result=Invoke-SetupControlChild $powershell @('-NoProfile','-NonInteractive','-EncodedCommand',$encoded) }
    catch { $thrown=$_.Exception.Message }
    return @{thrown=$thrown;result=$result;calls=$script:WireCalls;hosted=@($script:Hosted)}
}
$a=Invoke-Case @('Setup timing 0123456789abcdef 1 0 migrations 5 - - - running','Setup stop-code MIGRATION_STILL_APPLYING') 1 $false
Check 'product_code_raises_product_stop' ($a.thrown -ceq 'SETUP_PRODUCT_OPERATION_STOPPED')
Check 'product_code_does_not_reconnect' ($a.calls -eq 1)
Check 'product_code_tail_line' ($a.hosted -ccontains 'Engine product-stop migrations MIGRATION_STILL_APPLYING 1')
$b=Invoke-Case @('Setup stop-code INSTALLER_TRANSPORT_LOST') 1 $false
Check 'installer_code_keeps_reviewed_pause' ($b.thrown -ceq 'SETUP_CONTROL_PAUSED' -and $b.calls -eq 2)
Check 'installer_code_tail_line' ($b.hosted -ccontains 'Engine product-stop - INSTALLER_TRANSPORT_LOST 1')
$c=Invoke-Case @('Setup stop-code PRODUCT_FATAL') 1 $false
Check 'fallback_code_keeps_reviewed_pause' ($c.thrown -ceq 'SETUP_CONTROL_PAUSED' -and $c.calls -eq 2)
$d=Invoke-Case @() 1223 $true
Check 'google_cancel_1223_reconnects_no_tail' ($d.calls -eq 2 -and $null -eq $d.thrown -and
    @($d.hosted | Where-Object { $_ -like 'Engine product-stop*' }).Count -eq 0)
$e=Invoke-Case @('Setup stop-code MIGRATION_STILL_APPLYING') 0 $true
Check 'clean_exit_returns_output' ($null -eq $e.thrown -and $e.result -ceq '{}' -and $e.calls -eq 2 -and
    @($e.hosted | Where-Object { $_ -like 'Engine product-stop*' }).Count -eq 0)
$f=Invoke-Case @('Setup stop-code migration failed for my-brain') 1 $false
Check 'free_text_code_ignored' ($f.thrown -ceq 'SETUP_CONTROL_PAUSED' -and $f.hosted -ccontains 'Engine product-stop - - 1')
Remove-Item Function:\Write-Host

# ---- Part 2: broker ----
$harness=@'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Threading;

internal static class LostHarness
{
    private const string Build = "fixture-build";
    private static readonly string Run = new string('1',32), Catalog = new string('2',64);
    private static int failed;
    private static void Check(string name, bool value) { if (!value) failed++; Console.WriteLine((value ? "PASS " : "FAIL ") + name); }
    private static NamedPipeClientStream Connect(string name) { var p = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous); p.Connect(2500); return p; }
    private static Dictionary<string,object> Read(NamedPipeClientStream pipe)
    {
        using (var t = new CancellationTokenSource(2500)) using (t.Token.Register(pipe.Dispose)) return ControlFrame.Read(pipe, t.Token).GetAwaiter().GetResult();
    }
    private static void Write(NamedPipeClientStream pipe, Dictionary<string,object> frame)
    {
        using (var t = new CancellationTokenSource(2500)) using (t.Token.Register(pipe.Dispose)) ControlFrame.Write(pipe, frame, t.Token).GetAwaiter().GetResult();
    }
    private static string Handshake(NamedPipeClientStream pipe, string role)
    {
        Write(pipe, ControlJson.Obj("v", 2, "type", "hello", "run", Run, "build", Build, "catalog", Catalog, "producer", role));
        var ack = Read(pipe);
        if (!Object.Equals(ack["type"], "hello-ack")) throw new InvalidOperationException("FIXTURE_HELLO");
        return (string)ack["lease"];
    }
    private static Process Child(params string[] args)
    {
        return Process.Start(new ProcessStartInfo(typeof(LostHarness).Assembly.Location, String.Join(" ", args)) { UseShellExecute = false, CreateNoWindow = true });
    }
    // mode: exit (CLI ends without returning the lease), garbage (malformed frame, stays alive),
    // close (closes its pipe, stays alive 6 s), hostfirst (host pauses first, then the CLI exits).
    private static void Case(string mode, string expected)
    {
        using (var broker = new SetupBroker(Run, Build, Catalog, () => 10000))
        using (var paused = new ManualResetEvent(false)) {
            string reason = null;
            broker.Paused += r => { reason = r; paused.Set(); };
            string beginName = @"Local\ctrllost-" + Guid.NewGuid().ToString("N"), ackName = @"Local\ctrllost-" + Guid.NewGuid().ToString("N");
            using (var begin = new EventWaitHandle(false, EventResetMode.ManualReset, beginName))
            using (var ack = new EventWaitHandle(false, EventResetMode.ManualReset, ackName)) {
                broker.RegisterKit(ProcessIdentity.Read(Process.GetCurrentProcess().Id));
                broker.Start();
                using (var kit = Connect(broker.PipeName)) {
                    Handshake(kit, "kit");
                    using (var child = Child(mode, broker.PipeName, beginName, ackName)) {
                        try {
                            broker.RegisterHandoff(ProcessIdentity.Read(child.Id), "cli");
                            begin.Set();
                            bool held = ack.WaitOne(4000);
                            if (mode == "hostfirst") broker.Pause("owner-paused");
                            bool done = paused.WaitOne(6000);
                            Check(mode + "_pauses_as_" + expected, held && done && reason == expected);
                            if (mode == "exit") Check("exit_is_not_a_bad_receipt", !broker.InvalidReceipt);
                        } finally { if (!child.WaitForExit(8000)) child.Kill(); }
                    }
                }
            }
        }
    }
    public static int Main(string[] args)
    {
        if (args.Length == 4) {
            using (var begin = EventWaitHandle.OpenExisting(args[2])) using (var ack = EventWaitHandle.OpenExisting(args[3])) {
                if (!begin.WaitOne(5000)) return 2;
                var pipe = Connect(args[1]);
                Handshake(pipe, "cli");
                ack.Set();
                if (args[0] == "exit") return 1;
                if (args[0] == "garbage") { pipe.Write(new byte[] { 3, 0, 0, 0, 0x7b, 0x7b, 0x7b }, 0, 7); pipe.Flush(); Thread.Sleep(6000); return 0; }
                if (args[0] == "close") { pipe.Dispose(); Thread.Sleep(6000); return 0; }
                if (args[0] == "hostfirst") { Thread.Sleep(1500); return 1; }
                return 9;
            }
        }
        try {
            Case("exit", "engine-exited");
            Case("garbage", "control-lost");
            Case("close", "control-lost");
            Case("hostfirst", "owner-paused");
        } catch (Exception e) { Check("harness_" + e.GetType().Name, false); }
        return failed == 0 ? 0 : 1;
    }
}
'@
$cs=Join-Path $Output 'ctrllost-harness.cs'
$exe=Join-Path $Output 'ctrllost-harness.exe'
[IO.File]::WriteAllText($cs,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs') | ForEach-Object { Join-Path $source $_ }
$global:LASTEXITCODE=0
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $cs @sources
if ($global:LASTEXITCODE -ne 0) { 'FAIL broker_harness_compile'; exit 1 }
& $exe
if ($global:LASTEXITCODE -ne 0) { $script:Failed++ }
if ($script:Failed -ne 0) { exit 1 }
'PASS ctrllost1202 native'
exit 0
