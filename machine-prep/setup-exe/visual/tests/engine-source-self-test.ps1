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
    if ($Expected -ceq 'OK' -and $actual -cne $live) { throw 'ENGINE_SOURCE_WRONG_PATH' }
    $script:Count++;Write-Host ('PASS '+$Name)
}
try {
    [IO.File]::WriteAllText($live,'synthetic engine source')
    Copy-Item -LiteralPath $live -Destination $embedded
    $hash=(Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash.ToLowerInvariant()
    @{files=@{'setup.ps1'=@{sha256=$hash}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'OK' 'live-source-green'
    [IO.File]::WriteAllText($embedded,'synthetic altered source')
    Check-Source 'VISUAL_ENGINE_DRIFT' 'embedded-drift-reaches-two-real-hashes'
    Copy-Item -LiteralPath $live -Destination $embedded
    Check-Source 'OK' 'green-after-byte-drift'
    @{files=@{'setup.ps1'=@{sha256=('0'*64)}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'VISUAL_ENGINE_PIN' 'stale-pin-reaches-two-real-hashes'
    @{files=@{'setup.ps1'=@{sha256=$hash}}} | ConvertTo-Json -Depth 4 | Set-Content $plan -Encoding UTF8
    Check-Source 'OK' 'green-after-stale-pin'
} finally {
    # This directory contains only synthetic material created by this probe.
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
if ($script:Count -ne 5) { throw 'ENGINE_SOURCE_CHECK_COUNT' }
Write-Host 'SUMMARY 5/5 reached native decisions with two actual hashes and green controls'
