# Enter the pinned numbered engine when started by an explicit visual session.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Engine,[switch]$SetupConsent)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'visual-bridge.ps1')
. (Join-Path $PSScriptRoot 'engine-observer.ps1')
try {
    Assert-SetupControlLive
    . (Join-Path $PSScriptRoot 'install-update-bridge.ps1')
    $global:LASTEXITCODE=$null
    & (Get-VisualEngineScript $Engine) -SetupConsent:$SetupConsent
    if ($null -eq $global:LASTEXITCODE) { throw 'NUMBER_ONE_STOPPED' }
    exit $global:LASTEXITCODE
} catch {
    Write-VisualEngineFailure $_
    Show-VisualStop
    exit 1
}
