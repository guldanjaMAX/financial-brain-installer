$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'Run this test with Windows PowerShell 5.1.'
}

$repo=Split-Path $PSScriptRoot
$sources=@(
    (Join-Path $repo 'machine-prep/setup-exe/install-update-bridge.ps1'),
    (Join-Path $repo 'machine-prep/setup-exe/visual/source/setup-exe/install-update-bridge.ps1')
)
foreach ($source in @($PSCommandPath)+$sources) {
    $tokens=$null
    $parseErrors=$null
    $null=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
}
Write-Output 'PS 5.1 parse passed for both bridges and this fixture'

function ConvertFrom-SetupJson($Json) { ConvertFrom-Json -InputObject $Json }
function ConvertTo-FirstFilesNativeArgument([string]$Value) { '"'+$Value+'"' }
function Assert-PlainPath($Path) { if (-not (Test-Path -LiteralPath $Path)) { throw 'Missing test fixture' } }
function Get-SetupField($Record,$Key) { $Record.$Key }
function Write-SetupHeartbeat { }

$temp=Join-Path ([IO.Path]::GetTempPath()) ('code24-bridge-'+[guid]::NewGuid().ToString('N'))
$local=$env:LOCALAPPDATA
try {
    $env:LOCALAPPDATA=Join-Path $temp 'Local'
    $script:Run=Join-Path $env:LOCALAPPDATA 'FinancialBrainClient\0436'
    $script:Manifest=Join-Path $script:Run 'brain.manifest.json'
    $script:Node=(Get-Command node.exe -ErrorAction Stop).Source
    $adapter=Join-Path $script:Run 'package\scripts\run-approved-release-update.mjs'
    $null=[IO.Directory]::CreateDirectory((Split-Path $adapter))
    [IO.File]::WriteAllText($script:Manifest,'{}')
    [IO.File]::WriteAllText($adapter,@'
import { setTimeout } from 'node:timers/promises';
const mode = process.argv[2];
const step = process.env.BRAIN_SETUP_UPDATE_STEP;
const checkpoint = process.env.BRAIN_SETUP_UPDATE_CHECKPOINT;
if (mode === '--finish-before-first-load') {
  console.error(JSON.stringify({schemaVersion: 1, phase: 'verified'}));
  await setTimeout(250);
  console.log(JSON.stringify({step, checkpoint}));
} else {
  const code = step === 'update-before-finish' && checkpoint === 'verified'
    ? 'APPROVED_RELEASE_INCOMPLETE' : 'APPROVED_RELEASE_CONTRACT';
  console.log(JSON.stringify({schemaVersion: 1, status: 'incomplete', code}));
  process.exitCode = 1;
}
'@)
    foreach ($source in $sources) {
        . $source
        $script:SetupBasePin=@{runDirectory='0436';version='0.4.36';runtimeSha256=('a'*64);
            adapterSha256=(Get-FileHash -LiteralPath $adapter -Algorithm SHA256).Hash.ToLowerInvariant()}
        function Write-SetupUpdateProgress([string]$Phase,[string]$Version) { }
        $first=Invoke-SetupUpdateAdapter '--finish-before-first-load'
        if ($first.step -cne 'update-before-finish' -or $first.checkpoint) { throw 'Wrong initial evidence context' }
        $stop=$null
        try { $null=Invoke-SetupUpdateAdapter '--resolve' }
        catch { $stop=$_.Exception.Message }
        if ($stop -cne 'APPROVED_RELEASE_INCOMPLETE') { throw 'Wrong failure or missing verified checkpoint' }
        Write-Output ('Native bridge passed for '+$source.Substring($repo.Length+1).Replace('\','/'))
    }
} finally {
    $env:LOCALAPPDATA=$local
    if (Test-Path -LiteralPath $temp) {
        $resolved=(Resolve-Path -LiteralPath $temp).Path
        $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
        if ($resolved.StartsWith($tempRoot+'code24-bridge-',[StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
