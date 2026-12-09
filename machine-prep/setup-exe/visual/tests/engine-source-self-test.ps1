# Native offline byte-drift probe. Only synthetic files are written or hashed.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'source/setup-exe/engine-source.ps1')
$scratch=Join-Path $Root ('home-engine-source-'+[Guid]::NewGuid().ToString('N'))
$env:HOME=$scratch;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$source=Join-Path $scratch 'setup-exe/visual/source/setup-exe'
$null=New-Item -ItemType Directory -Path (Join-Path $source 'engine') -Force
$env:BRAIN_LAUNCHCTL=Join-Path $scratch 'fixture-launchctl'
[IO.File]::WriteAllText($env:BRAIN_LAUNCHCTL,'fixture command is never invoked')
$fixtureKey=Join-Path $scratch 'fixture-admin-key.txt'
[IO.File]::WriteAllText($fixtureKey,('fixture-'+[Guid]::NewGuid().ToString('N')))
@{admin_key_file=$fixtureKey} | ConvertTo-Json | Set-Content (Join-Path $scratch 'fixture-config.json')
$live=[IO.Path]::GetFullPath((Join-Path $source '..\..\..\setup.ps1'))
$embedded=Join-Path $source 'engine/setup.ps1'
$plan=Join-Path $source 'engine-hooks.json'
$pins=Join-Path $source '../../owner-kit-pins.json'
$script:HashReads=0;$script:Count=0
function Get-FileHash {
    param([string]$LiteralPath,[string]$Algorithm)
    $script:HashReads++
    Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}
function Check-Source([string]$Expected,[string]$Name) {
    $script:HashReads=0;$code='OK';$actual=$null
    try { $actual=Assert-VisualEngineSource $source } catch { $code=$_.Exception.Message }
    if ($code -cne $Expected -or $script:HashReads -ne 2) { throw ('ENGINE_SOURCE_DECISION_'+$Name) }
    if ($Expected -ceq 'OK' -and $actual -cne $embedded) { throw 'ENGINE_SOURCE_WRONG_PATH' }
    $script:Count++;Write-Host ('PASS '+$Name)
}
try {
    [IO.File]::WriteAllText($live,'synthetic engine source')
    Copy-Item -LiteralPath $live -Destination $embedded
    $hash=(Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash.ToLowerInvariant()
    @{files=@{'setup.ps1'=@{sha256=$hash}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    @{legacy_setup_sha256=$hash;setup_sha256=$hash} | ConvertTo-Json | Set-Content $pins -Encoding UTF8
    Check-Source 'OK' 'separately-pinned-source-green'
    [IO.File]::WriteAllText($embedded,'synthetic altered source')
    Check-Source 'VISUAL_ENGINE_DRIFT' 'embedded-drift-reaches-two-real-hashes'
    Copy-Item -LiteralPath $live -Destination $embedded
    Check-Source 'OK' 'green-after-byte-drift'
    @{files=@{'setup.ps1'=@{sha256=('0'*64)}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'VISUAL_ENGINE_PIN' 'stale-pin-reaches-two-real-hashes'
    @{files=@{'setup.ps1'=@{sha256=$hash}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'OK' 'green-after-stale-pin'
    [IO.File]::WriteAllText($embedded,'synthetic distinct candidate source')
    $candidateHash=(Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash.ToLowerInvariant()
    @{legacy_setup_sha256=$hash;setup_sha256=$candidateHash} | ConvertTo-Json | Set-Content $pins -Encoding UTF8
    @{files=@{'setup.ps1'=@{sha256=$candidateHash}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'OK' 'distinct-candidate-green'
    [IO.File]::WriteAllText($live,'synthetic legacy drift')
    Check-Source 'VISUAL_ENGINE_DRIFT' 'legacy-drift-reaches-two-real-hashes'
    [IO.File]::WriteAllText($live,'synthetic engine source')
    Check-Source 'OK' 'green-after-legacy-drift'
} finally {
    # This directory contains only synthetic material created by this probe.
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
if ($script:Count -ne 8) { throw 'ENGINE_SOURCE_CHECK_COUNT' }
Write-Host 'SUMMARY 8/8 reached native decisions with two actual hashes and green controls'
