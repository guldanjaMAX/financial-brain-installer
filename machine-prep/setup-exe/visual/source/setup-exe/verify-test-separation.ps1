# Readback only. Never starts Setup, WebView2, a browser, or an engine.
# Owner build: every TEST term absent (launcher bytes and every decompressed bundle member,
# UTF-8 and both UTF-16 alignments), no test-* engine hooks, no driver file, and the inherited
# 18p diagnostics still present (owner parity: they are not test-mode hooks and stay as 18p ships them).
# TEST build: all TEST terms and drivers, five engine hooks, and the already
# rendered start.ps1 in the exact TEST client ZIP named by the compiled plan.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[switch]$TestBuild,[string]$TestClientZip='')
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
if (-not $TestBuild -and $testHooks.Count -ne 0) { throw 'TEST_BUILD_PLAN_SEPARATION' }
if ($TestBuild) {
    $expected=@('test-bundle-sha','test-bundle-bytes','test-runtime-sha','test-runtime-bytes','test-bundle-source')
    if (@(Compare-Object $expected $testHooks -CaseSensitive).Count -ne 0) { throw 'TEST_BUILD_PLAN_OVERLAY_MISSING' }
    $setupHooks=@($plan.files.'setup.ps1'.hooks | Where-Object { $_.id -clike 'test-*' })
    if ($setupHooks.Count -ne 5 -or @($setupHooks | Where-Object { $_.kind -cne 'forward' -or $_.count -ne 1 }).Count -ne 0) {
        throw 'TEST_BUILD_ENGINE_HOOK_SHAPE'
    }
    $shaHook=($setupHooks | Where-Object { $_.id -ceq 'test-bundle-sha' }).code
    $sizeHook=($setupHooks | Where-Object { $_.id -ceq 'test-bundle-bytes' }).code
    if (-not $TestClientZip) { throw 'TEST_BUILD_CLIENT_ZIP_MISSING' }
    $client=[IO.File]::Open([IO.Path]::GetFullPath($TestClientZip),'Open','Read','Read')
    $hasher=[Security.Cryptography.SHA256]::Create()
    try {
        $hash=([BitConverter]::ToString($hasher.ComputeHash($client))).Replace('-','').ToLowerInvariant()
        if ($shaHook -cne ('$script:BundleSha256 = '+"'"+$hash+"'") -or
            $sizeHook -cne ('$script:BundleBytes = '+$client.Length)) { throw 'TEST_BUILD_CLIENT_ZIP_PIN' }
        $client.Position=0
        $clientZip=[IO.Compression.ZipArchive]::new($client,[IO.Compression.ZipArchiveMode]::Read,$true)
        try {
            $start=@($clientZip.Entries | Where-Object FullName -CEQ 'start.ps1')
            if ($start.Count -ne 1) { throw 'TEST_BUILD_CLIENT_START_COUNT' }
            $startStream=$start[0].Open()
            try { $hash=([BitConverter]::ToString($hasher.ComputeHash($startStream))).Replace('-','').ToLowerInvariant() }
            finally { $startStream.Dispose() }
            if ($hash -cne $plan.files.'start.ps1'.sha256) { throw 'TEST_BUILD_CLIENT_START_PIN' }
        } finally { $clientZip.Dispose() }
    } finally { $hasher.Dispose(); $client.Dispose() }
}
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
