# MAIN Windows offline check: compiles the actual parser; never starts Setup or a browser.
[CmdletBinding()]param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$source=Join-Path $Root 'source/setup-exe/SetupHelp.cs'
$text=[IO.File]::ReadAllText($source)
$parser=[regex]::Match($text,'(?s)internal static class SetupCreationTiming\b.*?(?=\r?\ninternal sealed class EngineOutputTail)').Value
if (!$parser) { throw 'TIMING_PARSER_NOT_FOUND' }
$harness=@'
public static class CreationTimingProbe {
    public static bool Accept(string line) { return SetupCreationTiming.Parse(line) != null; }
    public static bool Fields(string line) {
        var r = SetupCreationTiming.Parse(line);
        return r != null && r.Count == 10 && (long)r["span"] == 2 && (long)r["parent"] == 1 &&
            (long)r["items"] == 3 && (long)r["elapsedMs"] == 120000 &&
            (long)r["startMs"] == 1800000000000 && (long)r["endMs"] == 1800000120000 &&
            (string)r["step"] == "first-files-load" && (string)r["status"] == "done";
    }
}
'@
Add-Type -TypeDefinition ("using System; using System.Collections.Generic; using System.Globalization; using System.Text.RegularExpressions;`n"+$parser+"`n"+$harness)
$script:Checks=0
function Check([bool]$value,[string]$name) {
    if (!$value) { throw $name }
    $script:Checks++;Write-Host ('PASS '+$name)
}
$steps=@('verify','storage','d1','r2','vectorize','vectorize-metadata','migrations','migration',
    'deployment','worker-build','worker-upload','index-schedule','secrets','secret-write','readiness',
    'worker-inventory','writer-pause','first-files-load','first-index')
foreach ($step in $steps) {
    Check ([CreationTimingProbe]::Accept("Setup timing 4444444444444444 1 0 $step 1800000000000 - - - running")) ($step+'-start')
    Check ([CreationTimingProbe]::Accept("Setup timing 4444444444444444 1 0 $step 1800000000000 1800000120000 120000 1 done")) ($step+'-end')
}
$valid='Setup timing 4444444444444444 2 1 first-files-load 1800000000000 1800000120000 120000 3 done'
Check ([CreationTimingProbe]::Fields($valid)) 'all-content-free-fields-read-back'
$invalid=@(
    ($valid+' SYNTHETIC_PRIVATE'),
    $valid.Replace('first-files-load','SYNTHETIC_PRIVATE'),
    $valid.Replace(' 2 1 ',' 2 2 '),
    $valid.Replace(' 2 1 ',' 100001 0 '),
    $valid.Replace(' 3 done',' 2147483648 done'),
    $valid.Replace(' 3 done',' -3 done'),
    $valid.Replace('120000 3 done','- 3 done'),
    $valid.Replace('done','running'),
    $valid.Replace('done','verified'),
    'Setup timing 4444444444444444 1 0 d1 1800000000000 - 1 1 running',
    'Setup timing 4444444444444444 1 0 d1 1800000000000 - - 1 done',
    ('x'*129)
)
foreach ($line in $invalid) { Check (-not [CreationTimingProbe]::Accept($line)) 'untrusted-line-rejected' }
if ($script:Checks -ne 51) { throw 'CREATION_TIMING_NATIVE_COUNT' }
# Exercise the real PowerShell relay with completed async reads and a partial live read.
. (Join-Path $Root 'source/setup-exe/setup-control.ps1')
$script:Relayed=New-Object 'System.Collections.Generic.List[string]'
function Write-Host([string]$Object) { $script:Relayed.Add($Object) }
$payload=@($valid,'SYNTHETIC_PRIVATE',($valid+' SYNTHETIC_PRIVATE'),($valid.Replace('done','running')))
$reader=[IO.StringReader]::new(($payload -join "`n")+"`n")
try {
    $pending=$reader.ReadLineAsync()
    $child=[pscustomobject]@{StandardError=$reader}
    $output=@(Receive-SetupTimingLines $child ([ref]$pending) -Finish)
    if ($output.Count -ne 0 -or $null -ne $pending -or $script:Relayed.Count -ne 2 -or
        $script:Relayed[0] -cne $valid -or $script:Relayed[1] -cne $valid.Replace('done','running')) { throw 'TIMING_RELAY_FILTER_OR_OUTPUT' }
    $script:Checks++
    $waiting=[Threading.Tasks.TaskCompletionSource[string]]::new()
    $pending=$waiting.Task
    Receive-SetupTimingLines $child ([ref]$pending)
    if ($pending.IsCompleted -or $script:Relayed.Count -ne 2) { throw 'TIMING_RELAY_LIVE_READ_BLOCKED' }
    $script:Checks++
} finally { $reader.Dispose(); Remove-Item Function:\Write-Host }
Write-Host ('SUMMARY '+$script:Checks+'/53 native offline checks passed')
