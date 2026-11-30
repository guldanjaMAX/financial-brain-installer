# Windows PowerShell 5.1. Visual entrypoint; all engine decisions remain in the pinned source.
[CmdletBinding()]param([switch]$FunctionsOnly)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$engine=Join-Path $PSScriptRoot 'engine\setup.ps1'
if ($FunctionsOnly) { . $engine -FunctionsOnly; return }
if (-not $env:BRAIN_SETUP_SESSION) { & $engine; exit $LASTEXITCODE }
. (Join-Path $PSScriptRoot 'visual-bridge.ps1')
. (Join-Path $PSScriptRoot 'engine-observer.ps1')
try {
    Assert-SetupControlLive
    $global:LASTEXITCODE=$null
    if ($env:BRAIN_SETUP_RECONNECT -cin @('claude','google')) {
        . $engine -FunctionsOnly
        Assert-Platform; Assert-SetupPins; Refresh-Path
        $kit=Join-Path $env:LOCALAPPDATA ('FinancialBrainSetup\0.4.36\kit-'+$script:BundleSha256)
        Assert-PlainPath $kit
        . (Get-VisualEngineScript (Join-Path $kit 'start.ps1')) -FunctionsOnly
        $run=Assert-LocalPath (Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436')
        Test-ClientFiles $run -AllowRunFiles
        $tar=Join-Path $env:SystemRoot 'System32\tar.exe'
        Test-ExpandedPackage $tar (Join-Path $run 'brain-installer-0.4.36.tgz') $run
        $steps=Get-VisualEngineScript (Join-Path $kit 'steps.ps1')
        $null=Write-VisualEvent 'kit' @('tools','kit')
        $global:LASTEXITCODE=$null
        & $steps
        if ($global:LASTEXITCODE -ne 0) { throw 'VISUAL_ENGINE_STOPPED' }
        $null=Write-VisualEvent 'launcher-done' -AllowPendingConnections
    } else {
        & (Get-VisualEngineScript $engine)
    }
    if ($global:LASTEXITCODE -ne 0) { throw 'VISUAL_ENGINE_STOPPED' }
    Write-SetupStatus 'setup' 'verified' 'none' ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    exit 0
}
catch {
    # Drift or adapter failure has no raw exception in the UI or help note.
    . $engine -FunctionsOnly
    $script:Stage='visual-handoff'
    $script:Next='Keep this window open. Ask your installer to review the checked visual setup files before continuing.'
    Show-VisualStop
    Write-StopNote
    exit 1
}
