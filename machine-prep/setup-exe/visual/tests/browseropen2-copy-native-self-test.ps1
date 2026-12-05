# Actual copy/authorization methods with inert clipboard and local state. No browser.
[CmdletBinding()]
param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'fixtures/native-source-block.ps1')
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$fixture=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/browseropen2-copy-native.cs'))
$fixture=$fixture.Replace('/* ACTUAL_CAN_RECONNECT */',(Get-NativeSourceBlock $source '    private bool CanReconnect('))
$fixture=$fixture.Replace('/* ACTUAL_FINISH_GUARD */',(Get-NativeSourceBlock $source '    private bool CanUseFinishedAddress('))
$fixture=$fixture.Replace('/* ACTUAL_COPY */',(Get-NativeSourceBlock $source '    private void CopyBrowserLink('))
$fixture=$fixture.Replace('/* ACTUAL_BANK_ENTRY */',(Get-NativeSourceBlock $source '    private void ShowBankKeys('))
$constant=[regex]::Match($source,'    private const string ClaudeConnectorsPage = "[^"]+";')
if (-not $constant.Success) { throw 'BROWSEROPEN2_COPY_SOURCE_MISSING' }
$fixture=$fixture.Replace('/* ACTUAL_CLAUDE_PAGE */',$constant.Value)
Add-Type -TypeDefinition $fixture
$count=[BrowserOpen2CopyProbe]::Run()
if ($count -ne 65) { throw 'BROWSEROPEN2_COPY_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' actual native copy decisions; inert clipboard; no browser or endpoint')
[BrowserOpen2CopyProbe]::CheckBankEntryDuringOwnedPrompt()
Write-Host 'PASS a blocked Finish bank entry returns unavailable without reading bank configuration'
