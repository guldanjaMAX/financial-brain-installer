# Readback only. Never starts Setup, WebView2, a browser, or an engine.
# Owner build: every TEST term absent (launcher bytes and every decompressed bundle member,
# UTF-8 and both UTF-16 alignments), no test-* engine hooks, no driver file, and the inherited
# 18p diagnostics still present (owner parity: they are not test-mode hooks and stay as 18p ships them).
# TEST build: every TEST term present, the driver present and the seven test-* engine hooks present.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[switch]$TestBuild)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
$bytes=[IO.File]::ReadAllBytes([IO.Path]::GetFullPath($Exe))
$assembly=[Reflection.Assembly]::Load($bytes)
$objects=New-Object 'System.Collections.Generic.List[byte[]]'
$objects.Add($bytes)
$zip=$assembly.GetManifestResourceStream('bundle.zip')
if (-not $zip) { throw 'TEST_BUILD_BUNDLE_MISSING' }
$driver=$false;$channel=$false;$plan=$null;$journeyFiles=0
$archive=[IO.Compression.ZipArchive]::new($zip,[IO.Compression.ZipArchiveMode]::Read)
try {
    foreach($entry in $archive.Entries) {
        if ($entry.FullName -ceq 'setup-test-driver.js') { $driver=$true }
        if ($entry.FullName -ceq 'setup-test-channel.js') { $channel=$true }
        if (@('setup-test-journey.js','setup-test-owner.js','setup-test-observe.mjs') -ccontains $entry.FullName) { $journeyFiles++ }
        $inputStream=$entry.Open();$copy=[IO.MemoryStream]::new()
        try { $inputStream.CopyTo($copy);$objects.Add($copy.ToArray()) }
        finally { $inputStream.Dispose();$copy.Dispose() }
        if ($entry.FullName -ceq 'engine-hooks.json') { $plan=[Text.Encoding]::UTF8.GetString($objects[$objects.Count-1]) | ConvertFrom-Json }
    }
} finally { $archive.Dispose();$zip.Dispose() }
if ($driver -ne [bool]$TestBuild) { throw 'TEST_BUILD_DRIVER_SEPARATION' }
if ($channel -ne [bool]$TestBuild) { throw 'TEST_BUILD_CHANNEL_SEPARATION' }
if ($journeyFiles -ne $(if($TestBuild){3}else{0})) { throw 'TEST_BUILD_JOURNEY_SEPARATION' }
if ($null -eq $plan) { throw 'TEST_BUILD_PLAN_MISSING' }
$testHooks=@(foreach($file in $plan.files.PSObject.Properties) { foreach($hook in @($file.Value.hooks)) { if ([string]$hook.id -clike 'test-*') { $hook.id } } })
if ($TestBuild -and $testHooks.Count -ne 9) { throw 'TEST_BUILD_PLAN_OVERLAY_MISSING' }
if (-not $TestBuild -and $testHooks.Count -ne 0) { throw 'TEST_BUILD_PLAN_SEPARATION' }
function Test-Term([string]$term) {
    foreach($object in $objects) {
        if ([Text.Encoding]::UTF8.GetString($object).Contains($term) -or
            [Text.Encoding]::Unicode.GetString($object).Contains($term) -or
            ($object.Length -gt 1 -and [Text.Encoding]::Unicode.GetString($object,1,$object.Length-1).Contains($term))) { return $true }
    }
    return $false
}
$terms=@('--test-autopilot','RunAutopilot','RunTest','TestSetup','testSession','setup-test-result','BRAIN_SETUP_TEST_AUTH','BRAIN_SETUP_TEST_BUNDLE','SetupTestDriver','test-client.zip','SetupTestChannel','TestChannel','FinancialBrainSetupTest')
foreach($term in $terms) { if ((Test-Term $term) -ne [bool]$TestBuild) { throw ('TEST_BUILD_STRING_SEPARATION '+$term) } }
# Positive controls: the scan can see strings at all, and 18p's inherited diagnostics are kept.
foreach($term in @('--render-screens','--test-native-recovery','hello-ack')) { if (-not (Test-Term $term)) { throw ('TEST_BUILD_SCAN_CONTROL '+$term) } }
Write-Host ('PASS compiled test separation: '+$objects.Count+' objects, '+$terms.Count+' terms, '+$testHooks.Count+' test hooks; test='+[bool]$TestBuild)
