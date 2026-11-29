# Launch the exact original numbered engine with visual observers and inherited native console IO.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Engine,[switch]$SetupConsent)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'visual-bridge.ps1')
. (Join-Path $PSScriptRoot 'engine-observer.ps1')
try {
    & (Get-VisualEngineScript $Engine) -SetupConsent:$SetupConsent
    exit $LASTEXITCODE
} catch {
    . (Join-Path $PSScriptRoot 'engine\setup.ps1') -FunctionsOnly
    $script:Stage='numbered-visual-handoff'
    $script:Next='Keep this window open. Ask your installer to review the checked numbered setup files before continuing.'
    Show-VisualStop
    Write-StopNote
    exit 1
}
