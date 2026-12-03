# Offline PS 5.1. Real optional-Git and kit gates; no executable or endpoint runs.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Kit,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'; $env:BRAIN_SETUP_PROXY='direct'; $env:BRAIN_SETUP_SESSION=$null
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
. (Join-Path $source 'engine/setup.ps1') -FunctionsOnly
$script:checks=0; $script:gitChecks=0; $script:downloads=0; $script:handoffs=0; $script:mode='missing'
function Check($Ok,[string]$Name) { if (-not $Ok) { throw $Name }; $script:checks++; Write-Host ('PASS '+$Name) }
function Assert-Platform { }
function Assert-SetupPins { }
function Initialize-SetupProxy { }
function Refresh-Path { }
function Show-YesNo { $true }
function Get-NodeState { @{Ready=$true} }
function Ensure-ClaudeInstalled { }
function Ensure-ClaudeSignedIn { }
function Find-Claude { 'fixture-claude' }
function Get-ClientBundle { 'fixture-kit' }
function Open-NumberOne { $script:handoffs++ }
function Get-VerifiedDownload { $script:downloads++; throw 'FIXTURE_NETWORK_DENIED' }
function Test-Git {
    $script:gitChecks++
    if ($script:mode -ceq 'broken') { throw 'GIT_UNREADABLE' }
    return $script:mode -ceq 'existing'
}
foreach ($mode in @('missing','existing','broken')) {
    $script:mode=$mode
    Invoke-Setup
    Check ($script:gitChecks -eq $script:handoffs -and $script:downloads -eq 0) ('real handoff without Git install: '+$mode)
}
. (Join-Path $Kit 'start.ps1') -FunctionsOnly
$facts=[pscustomobject]@{WindowsMajor=10; X64=$true; Elevated=$false; NodeReady=$true; FreeBytes=3GB}
$result=Test-SystemFacts $facts
Check ($result.Ready -and $result.Reached.Count -eq 5 -and $result.Reached -cnotcontains 'git') 'kit reaches every required check with no Git fact'
$facts.NodeReady=$false; $result=Test-SystemFacts $facts
Check (-not $result.Ready -and $result.Reached -ccontains 'node' -and $result.Issues.Count -eq 1 -and $result.Issues[0].Id -ceq 'node') 'Node remains a blocking reached decision'
Write-Host ('SUMMARY '+$script:checks+'/'+$script:checks+' native decisions; Claude without Git is a separate F1 proof')
