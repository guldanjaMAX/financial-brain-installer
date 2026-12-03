# Windows PowerShell 5.1. Actual BrowserDispatch, inert delegate; no browser/CLI/credentials.
[CmdletBinding()]
param([string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$source=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/ProviderSurface.cs'))
$a=$source.IndexOf('internal sealed class BrowserDispatch')
$b=$source.IndexOf('internal sealed class FolderSelection',$a)
if ($a -lt 0 -or $b -le $a) { throw 'BROWSER_DISPATCH_SOURCE_MISSING' }
$fixture=[IO.File]::ReadAllText((Join-Path $Root 'tests/fixtures/browseropen1203-native.cs'))
$fixture=$fixture.Replace('/* BROWSER_DISPATCH */',$source.Substring($a,$b-$a))
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
$a=$hostSource.IndexOf('    private async Task<bool> OpenBrowserAsync(')
$b=$hostSource.IndexOf('    private static async Task AwaitOpen(',$a)
if ($a -lt 0 -or $b -le $a) { throw 'BROWSER_WINDOW_SOURCE_MISSING' }
Add-Type -TypeDefinition $fixture.Replace('/* BROWSER_WINDOW_METHODS */',$hostSource.Substring($a,$b-$a))
$count=[BrowserDispatchProbe]::Run()
if ($count -ne 15) { throw 'BROWSER_DISPATCH_COUNT_INVALID' }
Write-Host ('SUMMARY '+$count+'/'+$count+' actual dispatch decisions; no browser or endpoint')
