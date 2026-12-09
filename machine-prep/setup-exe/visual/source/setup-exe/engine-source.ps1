# Build/readback only. Pin the C9 visual engine and preserve the working text engine.
Set-StrictMode -Version 2.0
function Assert-VisualEngineSource([string]$Source) {
    $live=[IO.Path]::GetFullPath((Join-Path $Source '..\..\..\setup.ps1'))
    $embedded=Join-Path $Source 'engine\setup.ps1'
    if (-not (Test-Path -LiteralPath $live -PathType Leaf) -or -not (Test-Path -LiteralPath $embedded -PathType Leaf)) { throw 'VISUAL_ENGINE_SOURCE_MISSING' }
    $pins=Get-Content -LiteralPath (Join-Path $Source '../../owner-kit-pins.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $legacyHash=(Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash.ToLowerInvariant()
    $hash=(Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($legacyHash -cne $pins.legacy_setup_sha256 -or $hash -cne $pins.setup_sha256) { throw 'VISUAL_ENGINE_DRIFT' }
    $plan=Get-Content -LiteralPath (Join-Path $Source 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($plan.files.'setup.ps1'.sha256 -cne $hash) { throw 'VISUAL_ENGINE_PIN' }
    return $embedded
}
