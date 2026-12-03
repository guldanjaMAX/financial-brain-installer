# Actual copy/authorization methods with inert clipboard and local state. No browser.
[CmdletBinding()]
param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
function Between([string]$Text,[string]$From,[string]$To) {
    $a=$Text.IndexOf($From);$b=$Text.IndexOf($To,$a+1)
    if ($a -lt 0 -or $b -le $a) { throw 'BROWSEROPEN2_COPY_SOURCE_MISSING' }
    return $Text.Substring($a,$b-$a)
}
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$fixture=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/browseropen2-copy-native.cs'))
$fixture=$fixture.Replace('/* ACTUAL_CAN_RECONNECT */',(Between $source '    private bool CanReconnect(' '    private void OpenFinishedAddress('))
$fixture=$fixture.Replace('/* ACTUAL_FINISH_GUARD */',(Between $source '    private bool CanUseFinishedAddress(' '    private void CopyFinishedConnector('))
$fixture=$fixture.Replace('/* ACTUAL_COPY */',(Between $source '    private void CopyBrowserLink(' '    private static bool IsAnswerHelpLink('))
$constant=[regex]::Match($source,'    private const string ClaudeConnectorsPage = "[^"]+";')
if (-not $constant.Success) { throw 'BROWSEROPEN2_COPY_SOURCE_MISSING' }
$fixture=$fixture.Replace('/* ACTUAL_CLAUDE_PAGE */',$constant.Value)
Add-Type -TypeDefinition $fixture
$count=[BrowserOpen2CopyProbe]::Run()
if ($count -ne 65) { throw 'BROWSEROPEN2_COPY_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' actual native copy decisions; inert clipboard; no browser or endpoint')
