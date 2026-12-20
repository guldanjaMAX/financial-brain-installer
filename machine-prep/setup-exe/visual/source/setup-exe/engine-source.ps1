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
function Assert-EmbeddedOwner([string]$Directory) {
    $pins=Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../ci/owner-kit-pins.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $files=@{'owner-client.zip'=$pins.zip_sha256;'setup.ps1'=$pins.setup_sha256;'engine-hooks.json'=$pins.hooks_sha256}
    foreach ($key in $files.Keys) {
        $hash=(Get-FileHash -LiteralPath (Join-Path $Directory $key) -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -cne $files[$key]) { throw 'BUILD_EMBEDDED_OWNER_PIN' }
    }
    return (Join-Path $Directory 'setup.ps1')
}
