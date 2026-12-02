# Offline Windows PowerShell 5.1. Actual broker methods, no browser or endpoint.
[CmdletBinding()]
param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root)
function Between([string]$Text,[string]$From,[string]$To) {
    $a=$Text.IndexOf($From);$b=$Text.IndexOf($To,$a+1)
    if ($a -lt 0 -or $b -le $a) { throw 'NOPASSKEY_NATIVE_SOURCE_MISSING' }
    return $Text.Substring($a,$b-$a)
}
$broker=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/SetupBroker.cs'))
$provider=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/ProviderSurface.cs'))
$fixture=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/nopasskey1202-native.cs'))
$fixture=$fixture.Replace('/* CONTROL_JSON */',(Between $broker 'internal static class ControlJson' 'internal static class ControlFrame'))
$fixture=$fixture.Replace('/* BIND_FINISHED */',(Between $broker '    internal void BindFinishedBrain(' '    private void ProjectJourney('))
$fixture=$fixture.Replace('/* REGISTER_BROWSER */',(Between $broker '    private TaskCompletionSource<VerifiedOperationResult> RegisterProductBrowser(' '    private async Task Navigate('))
$fixture=$fixture.Replace('/* VALID_HTTPS */',(Between $provider '    internal static bool ValidHttps(' "`n}`n`ninternal sealed class SetupForeground"))
Add-Type -TypeDefinition $fixture
$count=[NoPasskeyBrokerProbe]::Run()
if ($count -ne 29) { throw 'NOPASSKEY_NATIVE_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' offline broker decisions; no browser or endpoint')
