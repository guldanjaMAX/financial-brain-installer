# Windows PowerShell 5.1. Visual entrypoint; all engine decisions remain in the pinned source.
[CmdletBinding()]param([switch]$FunctionsOnly,[switch]$PrepareRuntimeOnly)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$engine=Join-Path $PSScriptRoot 'engine\setup.ps1'
if ($PrepareRuntimeOnly) {
    try {
        . $engine -FunctionsOnly
        Assert-Platform; Assert-SetupPins; Refresh-Path
        # The background entry has no visual lease and cannot approve anything.
        $env:BRAIN_SETUP_SESSION=$null
        $null=[Reflection.Assembly]::LoadFrom((Join-Path $PSScriptRoot 'VisualHost.dll'))
        . (Join-Path $PSScriptRoot 'visual-bridge.ps1')
        function Assert-LocalPath([string]$Path) { Assert-PlainPath $Path; return [IO.Path]::GetFullPath($Path) }
        Invoke-VisualRuntimePreparation
        exit 0
    } catch { exit 1 }
}
if ($FunctionsOnly) { . $engine -FunctionsOnly; return }
if (-not $env:BRAIN_SETUP_SESSION) { & $engine; exit $LASTEXITCODE }
. (Join-Path $PSScriptRoot 'visual-bridge.ps1')
. (Join-Path $PSScriptRoot 'engine-observer.ps1')
try {
    Assert-SetupControlLive
    $global:LASTEXITCODE=$null
    $finished=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436\SETUP-FINISHED.json'
    if ($env:BRAIN_SETUP_RECONNECT -cin @('claude','google','passkey','daily') -or (Test-Path -LiteralPath $finished)) {
        Write-VisualDiagnosticStage $(if ($env:BRAIN_SETUP_RECONNECT -ceq 'google') { 'google' } elseif ($env:BRAIN_SETUP_RECONNECT -ceq 'claude') { 'connection' } else { 'finish' })
        . $engine -FunctionsOnly
        Assert-Platform; Assert-SetupPins; Refresh-Path
        Initialize-SetupProxy
        # Match Get-ClientBundle's non-synced local destination.
        $kitRoot=Join-Path $env:LOCALAPPDATA 'FinancialBrain'
        $kit=Join-Path $kitRoot ('kit-'+$script:BundleSha256)
        Assert-PlainPath $kit
        $usePrevious=$false
        if (-not (Test-Path -LiteralPath $kit)) {
            $usePrevious=$true
        } elseif (-not (Test-Path -LiteralPath (Join-Path $kit 'steps.ps1') -PathType Leaf) -or
                  -not (Test-Path -LiteralPath (Join-Path $kit 'start.ps1') -PathType Leaf)) {
            $usePrevious=$true
        }
        if ($usePrevious) {
            # Existing owners keep the verified kit written by earlier Setup versions.
            $kitRoot=Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Financial Brain'
            $kit=Join-Path $kitRoot ('kit-'+$script:BundleSha256)
        }
        Assert-PlainPath $kit
        . (Get-VisualEngineScript (Join-Path $kit 'steps.ps1')) -StepsFunctionsOnly
        $script:Run=Assert-LocalPath (Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436')
        # Retain executable integrity checks; no preparation or saved-stage validator runs.
        Test-ClientFiles $script:Run -AllowRunFiles
        Assert-SetupRuntimeArchive $script:Run
        Test-ExpandedPackage (Join-Path $env:SystemRoot 'System32\tar.exe') (Join-Path $script:Run $script:RuntimePackageFilename) $script:Run
        Set-Location -LiteralPath $script:Run
        $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
        $script:Brain=Join-Path $script:Run 'package\brain.mjs'
        $script:Node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        Invoke-FinishedSetupFlow -ConnectClaude:($env:BRAIN_SETUP_RECONNECT -ceq 'claude') -ConnectGoogle:($env:BRAIN_SETUP_RECONNECT -ceq 'google') -OpenBrain:($env:BRAIN_SETUP_RECONNECT -ceq 'passkey') -RepairDaily:($env:BRAIN_SETUP_RECONNECT -ceq 'daily')
        $global:LASTEXITCODE=0
    } else {
        & (Get-VisualEngineScript $engine)
    }
    if ($global:LASTEXITCODE -ne 0) { throw 'VISUAL_ENGINE_STOPPED' }
    Write-SetupStatus 'setup' 'verified' 'none' ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    exit 0
}
catch {
    Write-VisualEngineFailure $_
    # The native host restores its checked Finish capability after this child drains.
    # Do not write a preparation stop note into an already-finished run.
    if ($env:BRAIN_SETUP_RECONNECT -cin @('claude','google','passkey','daily')) { Close-SetupControl; exit 1 }
    . $engine -FunctionsOnly
    $script:Stage='visual-handoff'
    $script:Next='Keep this window open. Ask your installer to review the checked visual setup files before continuing.'
    Show-VisualStop
    Write-StopNote
    exit 1
}
