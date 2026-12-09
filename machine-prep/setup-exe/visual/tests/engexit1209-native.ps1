# MAIN: Windows PowerShell 5.1. Offline compiler/parser/journal/help transport test; no window or browser.
[CmdletBinding()]param([string]$Root=(Split-Path $PSScriptRoot -Parent), [Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$null=New-Item -ItemType Directory -Force -Path $Output
$source=Join-Path $Root 'source/setup-exe'
$harness=@'
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
internal static class Engexit1209Harness {
    private static int count;
    private static void Check(bool value, string label) {
        if (!value) throw new Exception(label);
        count++; Console.WriteLine("PASS " + label);
    }
    public static int Main(string[] args) {
        const string frame = "Setup cloudflare vectorize create 1 403 10000 http";
        Check(SetupCloudflareFacts.Valid(frame), "real-response-validator-reached");
        foreach (string bad in new[] {frame + " private", frame.Replace("vectorize", "private"), frame.Replace("403", "999"),
            frame.Replace("10000", "private"), frame.Replace(" 1 ", " 4 "), frame.Replace("10000", "-1")})
            Check(!SetupCloudflareFacts.Valid(bad), "private-or-unbounded-frame-denied");
        var tail = new EngineOutputTail();
        string input = frame + "\nSYNTHETIC_PRIVATE\n";
        tail.Append(input.ToCharArray(), input.Length);
        Check(tail.Tail().SequenceEqual(new[] {frame, "[engine output redacted]"}), "terminal-sanitizer-keeps-only-response-class");
        var artifact = new Guid("11111111-1111-1111-1111-111111111111");
        var journal = new SetupStopJournal(args[0], artifact, args[0]);
        journal.Stage("create"); journal.Cloudflare(frame);
        journal.Cloudflare("Setup cloudflare vectorize readback 1 200 - ok"); journal.EngineExit(-1073741510);
        var stop = journal.Stop(SetupStop.Create("create", "creation-readback"));
        Check(stop.EngineExitCode == -1073741510 && stop.Line.Contains(frame), "actual-journal-retains-native-exit-and-response");
        var reopened = new SetupStopJournal(args[0], artifact, args[0]).Previous();
        Check(reopened != null && reopened.Line == stop.Line, "actual-journal-reopens-exact-facts");
        var note = new HelpEnvelope(new string('2',32), "owner@example.invalid", "1.2.3.4", "create", "engine-exited", "incomplete-remote-write", 1,
            stop: reopened);
        var decoded = HelpEnvelope.Decode(note.Encode());
        Check(decoded.Note == note.Note && decoded.Note.Contains(frame) && decoded.Note.Contains("-1073741510"), "real-help-envelope-roundtrip");
        int sends = 0;
        var transport = new PinnedHelpTransport((uri, bytes, token) => {
            sends++;
            var json = new JavaScriptSerializer();
            var payload = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes));
            string text = (string)payload["note"];
            Check(text.Contains(frame) && text.Contains("Engine exit code -1073741510") && !text.Contains("SYNTHETIC_PRIVATE"),
                "actual-final-post-retains-facts-with-no-private-response");
            return Task.FromResult(Encoding.UTF8.GetBytes(json.Serialize(new {ok=true, reference_id=payload["reference_id"]})));
        });
        var result = transport.SendAsync(note.RequestId, note.Encode(), CancellationToken.None).GetAwaiter().GetResult();
        Check(sends == 1 && result.Length > 0, "injected-transport-reached-once");
        journal.Clear();
        Check(new SetupStopJournal(args[0], artifact, args[0]).Previous() == null, "success-clears-prior-diagnostic");
        string blockedRoot = Path.Combine(args[0], "blocked-record");
        Directory.CreateDirectory(blockedRoot);
        var unwritable = new SetupStopJournal(blockedRoot, artifact, blockedRoot);
        unwritable.Stop(SetupStop.Create("prepare", "setup-interrupted"));
        string recordDirectory = Path.Combine(blockedRoot, "FinancialBrainSetup");
        Directory.Move(recordDirectory, recordDirectory + ".saved");
        File.WriteAllText(recordDirectory, "synthetic write barrier");
        unwritable.Cloudflare(frame); unwritable.EngineExit(77);
        var currentStop = unwritable.Stop(SetupStop.Create("create", "creation-readback"));
        Check(unwritable.Failed && currentStop.Check == "creation-readback" && currentStop.EngineExitCode == 77 &&
            currentStop.Line.Contains(frame) && File.Exists(recordDirectory), "real-write-failure-retains-current-help-facts");
        Console.WriteLine("SUMMARY " + count + "/15 offline native checks passed");
        return count == 15 ? 0 : 1;
    }
}
'@
$fixture=Join-Path $Output 'engexit1209.cs'
$exe=Join-Path $Output 'engexit1209.exe'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Web.Extensions.dll $fixture (Join-Path $source 'SetupHelp.cs')
if ($LASTEXITCODE -ne 0) { throw 'ENGEXIT1209_COMPILE_FAILED' }
& $exe $Output
if ($LASTEXITCODE -ne 0) { throw 'ENGEXIT1209_NATIVE_FAILED' }
. (Join-Path $source 'setup-control.ps1')
$script:Relayed=New-Object 'System.Collections.Generic.List[string]'
function Write-Host([string]$Object) { $script:Relayed.Add($Object) }
try {
    Write-SetupTimingLine 'Setup cloudflare vectorize create 1 403 10000 http'
    Write-SetupTimingLine 'Setup cloudflare vectorize create 1 403 10000 http SYNTHETIC_PRIVATE'
    Write-SetupTimingLine 'Setup stop-code SETUP_METADATA_INDEX_WAIT'
    Write-SetupTimingLine 'Setup stop-code SETUP_METADATA_INDEX_WAIT SYNTHETIC_PRIVATE'
    Write-SetupTimingLine 'Cloudflare is still preparing search filters, 4 of 6 ready, this can take a few minutes'
    if ($script:Relayed.Count -ne 4 -or $script:Relayed[1] -cne 'Setup stop-code SETUP_METADATA_INDEX_WAIT' -or
        $script:Relayed[2] -cne 'Engine stop create metadata-index-wait -' -or
        $script:Relayed[3] -cne 'Cloudflare is still preparing search filters, 4 of 6 ready, this can take a few minutes') {
        throw 'ENGEXIT1209_RELAY_FILTER_FAILED'
    }
} finally { Remove-Item Function:\Write-Host }
Write-Host 'SUMMARY 4/4 real PowerShell relay checks passed'
