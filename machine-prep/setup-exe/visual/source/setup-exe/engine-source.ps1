# Build/readback only. Resolve the live text Setup from the repository layout.
Set-StrictMode -Version 2.0
function Assert-VisualEngineSource([string]$Source) {
    $live=[IO.Path]::GetFullPath((Join-Path $Source '..\..\..\setup.ps1'))
    $embedded=Join-Path $Source 'engine\setup.ps1'
    if (-not (Test-Path -LiteralPath $live -PathType Leaf) -or -not (Test-Path -LiteralPath $embedded -PathType Leaf)) { throw 'VISUAL_ENGINE_SOURCE_MISSING' }
    $hash=(Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash.ToLowerInvariant()
    if ((Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash.ToLowerInvariant() -cne $hash) { throw 'VISUAL_ENGINE_DRIFT' }
    $plan=Get-Content -LiteralPath (Join-Path $Source 'engine-hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($plan.files.'setup.ps1'.sha256 -cne $hash) { throw 'VISUAL_ENGINE_PIN' }
    return $live
}
