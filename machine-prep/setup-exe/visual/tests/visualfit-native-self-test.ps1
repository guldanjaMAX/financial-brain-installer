# Offline Windows companion: compile the exact production arithmetic, no window,
# WebView, engine, browser, credentials or endpoint. Windows PowerShell 5.1.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
$source=Get-Content -LiteralPath (Join-Path $Root 'source/setup-exe/VisualHost.cs') -Raw -Encoding UTF8
$method=[regex]::Match($source,'internal static int InitialExtent\(int available, int preferred, int minimum, double scale\)\s*\{[^}]+\}')
if(-not $method.Success){throw 'VISUALFIT_PRODUCTION_EXTENT_MISSING'}
Add-Type -TypeDefinition ('using System; public static class VisualFitExtent { '+$method.Value.Replace('internal static','public static')+' }')
$count=0
foreach($scale in @(1.0,1.25,1.5,2.0,3.0)){
 foreach($row in @(@(4096,1120,380),@(2100,800,460),@(1024,1120,380),@(720,800,460),@(320,1120,380),@(400,800,460))){
  $available=[int]$row[0];$preferred=[int]$row[1];$minimum=[int]$row[2]
  $actual=[VisualFitExtent]::InitialExtent($available,$preferred,$minimum,$scale)
  $lower=[Math]::Min($available,[int][Math]::Round($minimum*$scale))
  $expected=[Math]::Max($lower,[Math]::Min([int][Math]::Floor($available*.9),[int][Math]::Round($preferred*$scale)))
  $count++
  if($actual -ne $expected -or $actual -lt $lower -or $actual -gt $available){throw 'VISUALFIT_EXTENT_INVALID'}
 }
}
if($count -ne 30 -or [VisualFitExtent]::InitialExtent(4096,1120,380,1.5) -ne 1680){throw 'VISUALFIT_DPI_CASES_NOT_REACHED'}
Write-Host ('SUMMARY '+$count+'/'+$count+' production C# extent decisions passed; no window or browser launched')
