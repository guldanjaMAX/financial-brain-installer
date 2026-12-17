# Windows PowerShell 5.1. A TEMP alias must not change a package-relative path.
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../../owner-kit-source/start.ps1') -FunctionsOnly
# Use a one-file tar in place of the release archive. Keep real extraction and hashing.
function Test-PackageArchive([string]$Tar,[string]$Archive) {}
$previous=$env:TEMP
$fixture=New-Item -ItemType Directory -Path (Join-Path $previous ([guid]::NewGuid().ToString('N')))
try {
    $root=$fixture.FullName
    $null=New-Item -ItemType Directory -Path "$root\package"
    Set-Content -LiteralPath "$root\package\file.txt" -Value 'original'
    $tar="$env:SystemRoot\System32\tar.exe"
    $archive="$root\sample.tar"
    & $tar -cf $archive -C $root package
    if ($LASTEXITCODE) { throw 'FIXTURE_TAR' }
    # Reproduce a length difference even when 8.3 names are disabled.
    $env:TEMP="$root\."
    Test-ExpandedPackage $tar $archive $root
    Set-Content -LiteralPath "$root\package\file.txt" -Value 'modified'
    try { Test-ExpandedPackage $tar $archive $root; throw 'CHANGED_FILE_ACCEPTED' }
    catch { if ($_.Exception.Message -cne 'CHECKSUM_MISMATCH') { throw } }
    Write-Output 'PASS equivalent TEMP spelling accepted and changed file rejected'
} finally {
    $env:TEMP=$previous
    if ($fixture.Parent.FullName -eq (Get-Item -LiteralPath $previous).FullName -and $fixture.Name -match '^[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $fixture.FullName -Recurse -Force
    }
}
