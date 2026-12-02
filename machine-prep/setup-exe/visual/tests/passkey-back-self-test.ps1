# Windows PowerShell 5.1: production page regression; no browser or setup CLI.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'PASSKEY_BACK_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:APPDATA=Join-Path $Output 'roaming'
$env:TEMP=Join-Path $Output 'temp';$env:TMP=$env:TEMP;$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach ($directory in @($env:HOME,$env:LOCALAPPDATA,$env:APPDATA,$env:TEMP)) {
    $null=New-Item -ItemType Directory -Path $directory
}
$env:INSTALLER_REVIEW_ROOT=$Root
$node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$env:RESUME_SOURCES_KIT=Join-Path $Root 'tests/fixtures/engine'
$env:INTEG18K_BASE_START=Join-Path $Root 'tests/fixtures/engine/start.ps1'
& $node --test --test-reporter=tap (Join-Path $Root 'tests/passkey-back-self-test.cjs') (Join-Path $Root 'tests/integ18l-self-test.cjs') (Join-Path $Root 'tests/later-connect-self-test.cjs') (Join-Path $Root 'tests/consolehelp-self-test.cjs') (Join-Path $Root 'tests/visualfit-self-test.cjs') (Join-Path $Root 'tests/integ18m-self-test.cjs')
if ($LASTEXITCODE -ne 0) { throw 'PASSKEY_BACK_PAGE_SUITE_FAILED' }
Write-Host 'PASS passkey return page regression; no browser, setup CLI, or endpoint'
