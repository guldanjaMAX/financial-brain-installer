# Windows offline only: fake clipboard delegates, fake child and real log/help sinks.
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output,[string]$Node='node.exe')
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'WINDOWS_POWERSHELL_51_REQUIRED' }
if ($env:BRAIN_NO_WRANGLER_LOGIN -cne '1' -or -not $env:HOME -or -not $env:USERPROFILE -or
    $env:HOME -cne $env:USERPROFILE) { throw 'SCRATCH_HOME_AND_NO_LOGIN_REQUIRED' }
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FRESH_OUTPUT_REQUIRED' }
$null=New-Item -ItemType Directory -Path $Output
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
$harness=@'
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;
internal static class MaskedKeyHarness {
    private static int failures, checks;
    private static void Check(string name, bool passed) {
        checks++; if (!passed) failures++;
        Console.WriteLine((passed ? "PASS " : "FAIL ") + name);
    }
    public static int Main(string[] args) {
        WindowsFormsSynchronizationContext.AutoInstall = false;
        string fake = "sk-ant-TESTONLY-" + new string('x',40);
        int reads = 0, clears = 0;
        string clipboard = fake;
        using (var key = new AnthropicClipboardKey(() => { reads++; return clipboard; }, () => { clears++; clipboard = null; })) {
            Check("focus_outside_screen_never_reads", key.Focus() == null && reads == 0);
            key.Blur(); key.Scope("fixture");
            Check("focus_once_detects", key.Focus() == true && reads == 1);
            Check("same_focus_never_rereads", key.Focus() == null && reads == 1);
            Check("stale_click_never_reads", key.Take("other",false) == null && reads == 1);
            Check("detected_click_uses_snapshot", key.Take("fixture",true) == fake && reads == 1);
            Check("snapshot_is_single_use", key.Take("fixture",true) == null && reads == 1);
            Check("explicit_click_reads_once", key.Take("fixture",false) == fake && reads == 2);
            key.Remember(fake); key.Scope(null); key.Saved();
            Check("success_clears_identical_clipboard", reads == 3 && clears == 1 && clipboard == null);
            key.Scope("fixture"); clipboard = fake; key.Remember(fake); clipboard = "other copied text"; key.Saved();
            Check("success_preserves_changed_clipboard", reads == 4 && clears == 1 && clipboard == "other copied text");
            key.Scope(null); key.Blur(); key.Focus();
            Check("hidden_screen_never_reads", reads == 4);
            key.Scope("fixture"); key.Blur(); clipboard = "wrong-prefix";
            Check("invalid_focus_reaches_read_without_detection", key.Focus() == false && reads == 5);
            key.Scope(null); Check("hidden_click_never_reads", key.Take("fixture",false) == null && reads == 5);
        }
        foreach (string invalid in new[] {"sk-ant-",fake+"\n",fake+" ","sk-ant-admin-"+new string('x',30),new string('x',2049)})
            Check("format_rejects_without_echo", !AnthropicClipboardKey.Valid(invalid));
        Check("format_accepts_fake_control", AnthropicClipboardKey.Valid(fake));
        // The real allowlist sinks are reached with a fake key; diagnostics still work.
        var tail = new EngineOutputTail();
        foreach (string line in new[] {fake, "Engine error "+fake, "Engine stage "+fake, "Engine stop "+fake}) {
            char[] chars = (line+"\n").ToCharArray(); tail.Append(chars,chars.Length); Array.Clear(chars,0,chars.Length);
        }
        Check("all_engine_tail_inputs_redacted", tail.Tail().Length == 4 && tail.Tail().All(line => !line.Contains(fake)));
        Check("launcher_sink_rejects_key", !SetupLaunchLog.Valid(fake));
        Check("stop_receipt_sink_rejects_key", SetupStop.Parse(fake) == null);
        Check("status_reason_sink_rejects_key", !ProviderOperation.KnownReason(fake));
        var note = new HelpEnvelope(new string('1',32),"owner@example.invalid","fixture-build","launcher","runtime-missing","unknown",1,
            new[] {fake},1,tail.Tail());
        Check("help_note_and_copy_sinks_clean", !note.Note.Contains(fake) && !note.CopyText.Contains(fake));
        var encoded = note.Encode();
        Check("help_upload_sink_clean", !Encoding.UTF8.GetString(encoded).Contains(fake)); Array.Clear(encoded,0,encoded.Length);
        Check("help_reply_sink_rejects_key", !HelpEnvelope.ValidReply(fake+"@example.invalid"));
        int heartbeats = 0;
        string status = SetupAnthropicKey.Run(args[0],args[1],"fixture-product","fixture-manifest",fake,() => heartbeats++);
        Check("real_stdin_child_verified_and_heartbeat_reached",status == "verified" && heartbeats > 0);
        Console.WriteLine("SUMMARY "+(checks-failures)+"/"+checks+" passed");
        return failures == 0 ? 0 : 1;
    }
}
'@
$fakeRunner=@'
let text=''; for await (const chunk of process.stdin) { text+=chunk.toString(); if(text.length>2048)process.exit(2); }
const fake='sk-ant-TESTONLY-'+'x'.repeat(40);
if(text!==fake||JSON.stringify(process.argv).includes(fake)||JSON.stringify(process.env).includes(fake))process.exit(2);
text=null;
// Stderr is deliberately sensitive and must be discarded by the real adapter.
process.stderr.write(fake);
setTimeout(()=>process.stdout.write('{"status":"configured","verified":true,"connectionRefreshRequired":true}'),800);
'@
$fixture=Join-Path $Output 'masked-key-harness.cs'
$runner=Join-Path $Output 'fake-key-runner.mjs'
[IO.File]::WriteAllText($fixture,$harness,[Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($runner,$fakeRunner,[Text.UTF8Encoding]::new($false))
$exe=Join-Path $Output 'masked-key-harness.exe'
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$sources=@('ConPtyEngine.cs','SetupBroker.cs','ProviderSurface.cs','SetupHelp.cs','NativeRecovery.cs','SetupAnthropicKey.cs') |
    ForEach-Object { Join-Path $source $_ }
& $csc /nologo /warn:0 /platform:x64 ('/out:'+$exe) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll $fixture @sources
if ($LASTEXITCODE -ne 0) { throw 'FIXTURE_COMPILE' }
& $exe $Node $runner
exit $LASTEXITCODE
