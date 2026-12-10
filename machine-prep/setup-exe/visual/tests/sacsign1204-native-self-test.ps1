# Windows offline probes: no browser, CLI, credentials, signing or endpoint.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$source=Join-Path $Root 'source/setup-exe'
if(Test-Path -LiteralPath $Output){throw 'FIXTURE_OUTPUT_MUST_BE_FRESH'}
$null=New-Item -ItemType Directory -Path $Output
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$bundle=Join-Path $Output 'bundle'
$null=New-Item -ItemType Directory -Path $bundle
$fixture=Join-Path $Output 'fixture.cs'
[IO.File]::WriteAllText($fixture,'public static class UnsignedFixture { public static int Value() { return 1; } }')
& $csc /nologo /target:library ('/out:'+(Join-Path $bundle 'VisualHost.dll')) $fixture
if($LASTEXITCODE -ne 0){throw 'FIXTURE_PE_COMPILE_FAILED'}
. (Join-Path $source 'verify-bundle-signatures.ps1')
$script:Count=0
function Check($Pass,[string]$Name){if(-not $Pass){throw $Name};$script:Count++;Write-Host ('PASS '+$Name)}
# Exercise real Authenticode on a real, freshly compiled unsigned PE.
$script:SignatureCalls=0
function Get-BundlePeSignature([string]$Path){$script:SignatureCalls++;return Get-AuthenticodeSignature -LiteralPath $Path}
$caught='';try{$null=Assert-BundlePeSignatures $bundle}catch{$caught=$_.Exception.Message}
Check ($caught -ceq 'BUNDLE_PE_SIGNATURE_REQUIRED' -and $script:SignatureCalls -eq 1) 'unsigned-PE-rejected-at-reached-signature-decision'
# Synthetic positive signatures exercise policy without importing any certificates.
$script:Calls=New-Object 'System.Collections.Generic.List[string]'
$script:Blocked='';$script:OtherPublisher=$false;$script:Timestamp=$true
function Get-BundlePeSignature([string]$Path){
    $script:Calls.Add($Path)
    $subject=if($script:OtherPublisher -and [IO.Path]::GetFileName($Path) -ceq 'extra.exe'){'CN=Other Fixture'}else{'CN=Fixture Publisher'}
    return [pscustomobject]@{Status=$(if($Path -ceq $script:Blocked){'NotSigned'}else{'Valid'});SignerCertificate=[pscustomobject]@{Subject=$subject};TimeStamperCertificate=$(if($script:Timestamp){[pscustomobject]@{Subject='CN=Fixture Timestamp'}}else{$null})}
}
Check ((Assert-BundlePeSignatures $bundle -ExpectedPublisher 'CN=Fixture Publisher') -eq 1 -and $script:Calls.Count -eq 2) 'signed-control-reaches-enumeration'
$nested=Join-Path $bundle 'nested';$null=New-Item -ItemType Directory -Path $nested
foreach($name in @('extra.exe','payload.bin')) {
    $extra=Join-Path $nested $name
    Copy-Item -LiteralPath (Join-Path $bundle 'VisualHost.dll') -Destination $extra
    $script:Blocked=$extra;$script:Calls.Clear()
    $caught='';try{$null=Assert-BundlePeSignatures $bundle}catch{$caught=$_.Exception.Message}
    Check ($caught -ceq 'BUNDLE_PE_SIGNATURE_REQUIRED' -and $script:Calls.Contains($extra)) ('nested-unsigned-decision-reached-'+$name)
    $script:Blocked='';$script:Calls.Clear()
    Check ((Assert-BundlePeSignatures $bundle) -eq 2 -and $script:Calls.Contains($extra)) ('signed-control-'+$name)
    if($name -ceq 'extra.exe') {
        $script:OtherPublisher=$true;$script:Calls.Clear()
        $caught='';try{$null=Assert-BundlePeSignatures $bundle}catch{$caught=$_.Exception.Message}
        Check ($caught -ceq 'BUNDLE_PE_PUBLISHER_MISMATCH' -and $script:Calls.Contains($extra)) 'wrong-inner-publisher-decision-reached'
        $script:OtherPublisher=$false
    }
    Remove-Item -LiteralPath $extra
}
$script:Calls.Clear();$caught=''
try{$null=Assert-BundlePeSignatures $bundle -ExpectedPublisher 'CN=Other Fixture'}catch{$caught=$_.Exception.Message}
Check ($caught -ceq 'BUNDLE_PE_PUBLISHER_MISMATCH' -and $script:Calls.Count -eq 1) 'outer-publisher-mismatch-decision-reached'
$script:Timestamp=$false;$script:Calls.Clear();$caught=''
try{$null=Assert-BundlePeSignatures $bundle}catch{$caught=$_.Exception.Message}
Check ($caught -ceq 'BUNDLE_PE_SIGNATURE_REQUIRED' -and $script:Calls.Count -eq 1) 'missing-timestamp-decision-reached'
$harness=@'
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
internal sealed class PrivateFixtureException : Exception { internal PrivateFixtureException() : base("fixture-private-message") {} }
internal static class DiagnosticProbe {
    private static int checks;
    private static void Check(bool value, string name) { if (!value) throw new Exception(name); checks++; Console.WriteLine("PASS " + name); }
    public static int Main() {
        using (var log = new SetupLaunchLog(false)) {
            log.Add(SetupLaunchLog.Event.LauncherOpened);
            var cause = new COMException("fixture-private-message C:\\Users\\fixture-private", unchecked((int)0x80070005));
            log.AddSdkFailure(new TargetInvocationException(new TypeInitializationException("fixture-private-type", cause)));
            string[] lines = log.Tail();
            Check(lines.Length == 2 && lines.All(SetupLaunchLog.Valid), "diagnostic-decision-reached-and-valid");
            const string suffix = " SdkLoadFailed Type=COMException HResult=0x80070005";
            Check(lines[1].EndsWith(suffix, StringComparison.Ordinal), "wrapper-unwrapped-to-root-type-and-HResult");
            var envelope = new HelpEnvelope(new string('a',32), "owner@example.invalid", "0.4.36.2", "launcher", "sdk-load-failed", "fresh", 1, launcherLog: lines);
            Check(envelope.Note.Contains(suffix) && envelope.CopyText.Contains(suffix), "help-note-and-copy-retain-cause");
            string json = Encoding.UTF8.GetString(envelope.Encode());
            var decoded = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            var roundTrip = ((IEnumerable)decoded["launcherLog"]).Cast<string>().ToArray();
            var restored = new HelpEnvelope(new string('a',32), "owner@example.invalid", "0.4.36.2", "launcher", "sdk-load-failed", "fresh", 1, launcherLog: roundTrip);
            Check(roundTrip.Length == 2 && restored.Note.Contains(suffix), "encoded-help-envelope-round-trip-retains-cause");
            int posts = 0;
            var transport = new PinnedHelpTransport((uri, bytes, cancellation) => {
                posts++;
                var payload = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes));
                Check(((string)payload["note"]).Contains(suffix), "real-delivery-serialization-retains-cause-with-fake-post");
                return System.Threading.Tasks.Task.FromResult(Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new { ok = true, reference_id = envelope.Reference })));
            });
            transport.SendAsync(envelope.RequestId, envelope.Encode(), System.Threading.CancellationToken.None).GetAwaiter().GetResult();
            Check(posts == 1, "fake-post-decision-reached-once");
            Check(!json.Contains("fixture-private") && !envelope.CopyText.Contains("fixture-private"), "message-path-and-wrapper-type-remain-private");
            Check(!SetupLaunchLog.Valid(lines[1] + " C:\\Users\\fixture-private"), "diagnostic-path-suffix-rejected");
            Check(!SetupLaunchLog.Valid(lines[1].Replace("COMException", "PrivateFixtureException")), "unlisted-type-rejected");
            Check(!SetupLaunchLog.Valid(lines[1].Replace("0x80070005", "0x123")), "short-HResult-rejected");
            log.AddSdkFailure(new PrivateFixtureException());
            Check(log.Tail().Last().Contains("Type=Exception HResult=0x"), "custom-type-name-never-exposed");
            log.AddSdkFailure(new BadImageFormatException("fixture-private-message"));
            Check(log.Tail().Last().Contains("Type=BadImageFormatException HResult=0x8007000B"), "bad-image-negative-HResult-formatted-as-eight-hex-digits");
        }
        Console.WriteLine("SUMMARY " + checks + "/" + checks + " diagnostic checks passed");
        return 0;
    }
}
'@
$fixtureCs=Join-Path $Output 'diagnostic.cs';$exe=Join-Path $Output 'diagnostic.exe'
[IO.File]::WriteAllText($fixtureCs,$harness,(New-Object Text.UTF8Encoding($false)))
& $csc /nologo /target:exe /platform:x64 ('/out:'+$exe) /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll $fixtureCs (Join-Path $source 'SetupHelp.cs') (Join-Path $source 'NativeRecovery.cs')
if($LASTEXITCODE -ne 0){throw 'DIAGNOSTIC_FIXTURE_COMPILE_FAILED'}
& $exe
if($LASTEXITCODE -ne 0){throw 'DIAGNOSTIC_FIXTURE_FAILED'}
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' signature checks passed; 12/12 diagnostic checks passed')
