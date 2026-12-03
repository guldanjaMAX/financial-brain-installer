# Windows PowerShell 5.1. Compiled owner-parity proof for the SETUP_TEST port (adapted from solveB's
# compare-owner-build.ps1 for the solveA design). Builds the untouched 18p owner and the patched owner
# in separate processes and fresh folders, then shows the patched OWNER build equals 18p:
#   - the same bundle entries, every entry except VisualHost.dll byte-equal;
#   - VisualHost.dll byte-equal after zeroing the PE TimeDateStamp and the module MVID, including
#     its textual copy in the compiler-generated private implementation type;
#   - no TEST term in the owner host DLL or the owner launcher; same launcher file name and resource names.
# With -TestOverlay it also builds the TEST variant as a positive control (TEST terms present, TEST name).
# Does not sign, launch Setup, fetch dependencies or use any credential.
#   .\compare-owner-build.ps1 -Base <18p machine-prep\setup-exe> -Patched <patched machine-prep\setup-exe> `
#       -WebViewSdk <sdk> -DependencyPins <pins> -Out <new folder> [-TestOverlay <engine-hooks.test-overlay.json>]
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Base,[Parameter(Mandatory=$true)][string]$Patched,
      [Parameter(Mandatory=$true)][string]$WebViewSdk,[Parameter(Mandatory=$true)][string]$DependencyPins,
      [Parameter(Mandatory=$true)][string]$Out,[string]$TestOverlay='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Out) { throw 'OUT_MUST_BE_NEW' }
$null=New-Item -ItemType Directory -Path $Out
$powershell=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$failures=0
function Check([bool]$Ok,[string]$Name) { if ($Ok) { Write-Host ('PASS '+$Name) } else { $script:failures++; Write-Host ('FAIL '+$Name) } }
function Build([string]$Root,[string]$Name,[switch]$Test) {
    $arguments=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',(Join-Path $Root 'visual\source\setup-exe\build.ps1'),
        '-Destination',(Join-Path $Out $Name),'-WebViewSdk',$WebViewSdk,'-DependencyPins',$DependencyPins)
    if ($Test) { $arguments+=@('-TestBuild','-TestOverlay',$TestOverlay) }
    & $powershell @arguments *> (Join-Path $Out ($Name+'.log'))
    if ($LASTEXITCODE -ne 0) { throw ('BUILD_FAILED '+$Name) }
}
function Normalized([string]$Path) {
    $bytes=[IO.File]::ReadAllBytes($Path)
    $moduleId=([Reflection.Assembly]::Load($bytes)).ManifestModule.ModuleVersionId
    $pe=[BitConverter]::ToInt32($bytes,0x3c)
    for ($i=0; $i -lt 4; $i++) { $bytes[$pe+8+$i]=0 }
    $mvid=$moduleId.ToByteArray()
    for ($i=0; $i -le $bytes.Length-16; $i++) {
        $match=$true; for ($j=0; $j -lt 16; $j++) { if ($bytes[$i+$j] -ne $mvid[$j]) { $match=$false; break } }
        if ($match) { for ($j=0; $j -lt 16; $j++) { $bytes[$i+$j]=0 } }
    }
    # Legacy csc also names its static data holder with this same GUID in ASCII.
    $prefix='<PrivateImplementationDetails>{'
    $guid=$moduleId.ToString('D').ToUpperInvariant()
    $nameOffset=[Text.Encoding]::ASCII.GetString($bytes).IndexOf($prefix+$guid+'}',[StringComparison]::Ordinal)
    if ($nameOffset -ge 0) { [Array]::Clear($bytes,$nameOffset+$prefix.Length,$guid.Length) }
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($bytes)) } finally { $sha.Dispose() }
}
# The solveA TEST-only terms (same list as verify-test-separation.ps1, plus the final-lane additions).
$terms=@('--test-autopilot','RunAutopilot','RunTest','TestSetup','testSession','setup-test-result','BRAIN_SETUP_TEST_AUTH',
    'BRAIN_SETUP_TEST_BUNDLE','SetupTestDriver','test-client.zip','deadline-100-minutes','NoteStep',
    'SetupTestChannel','TestChannel','FinancialBrainSetupTest','setup-test-channel.js')
function Markers([string]$Path) {
    $latin=[Text.Encoding]::GetEncoding(28591); $text=$latin.GetString([IO.File]::ReadAllBytes($Path)); $found=@()
    foreach ($m in $terms) {
        if ($text.Contains($m) -or $text.Contains($latin.GetString([Text.Encoding]::Unicode.GetBytes($m)))) { $found+=$m }
    }
    return ,$found
}
Build $Base 'base-owner'
Build $Patched 'owner'
$version=[string]((Get-Content -LiteralPath (Join-Path $Patched 'visual\ui\flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
$baseManifest=Get-Content -LiteralPath (Join-Path $Out 'base-owner\bundle.manifest.json') -Raw | ConvertFrom-Json
$manifest=Get-Content -LiteralPath (Join-Path $Out 'owner\bundle.manifest.json') -Raw | ConvertFrom-Json
$names=@($baseManifest.PSObject.Properties | ForEach-Object Name); $other=@($manifest.PSObject.Properties | ForEach-Object Name)
Check (@(Compare-Object $names $other -CaseSensitive).Count -eq 0) 'owner: same bundle entries as 18p'
$differ=@($names | Where-Object { $_ -cne 'VisualHost.dll' -and $baseManifest.$_ -cne $manifest.$_ })
Check ($differ.Count -eq 0) ('owner: every bundle entry except VisualHost.dll is byte-equal to 18p'+$(if($differ.Count){' (differ: '+($differ -join ',')+')'}else{''}))
$baseDll=Join-Path $Out 'base-owner\bundle\VisualHost.dll'; $ownerDll=Join-Path $Out 'owner\bundle\VisualHost.dll'
Check ((Normalized $baseDll) -ceq (Normalized $ownerDll)) 'owner VisualHost.dll equals 18p after zeroing PE timestamp and MVID'
$ownerExe=Join-Path $Out ('owner\FinancialBrainSetup-'+$version+'.exe')
Check (Test-Path -LiteralPath $ownerExe) 'owner file name unchanged'
Check ((Markers $ownerDll).Count -eq 0) 'owner VisualHost.dll carries no TEST term'
Check ((Markers $ownerExe).Count -eq 0) 'owner launcher carries no TEST term'
$a=[Reflection.Assembly]::LoadFile((Join-Path $Out ('base-owner\FinancialBrainSetup-'+$version+'.exe')))
$b=[Reflection.Assembly]::LoadFile($ownerExe)
Check ((@($a.GetManifestResourceNames()) -join ',') -ceq (@($b.GetManifestResourceNames()) -join ',')) 'owner launcher resource names equal 18p'
if ($TestOverlay) {
    Build $Patched 'test' -Test
    $testDll=Join-Path $Out 'test\bundle\VisualHost.dll'
    Check ((Markers $testDll).Count -ge 8) ('TEST VisualHost.dll carries the TEST terms (positive control: '+(Markers $testDll).Count+')')
    Check (Test-Path -LiteralPath (Join-Path $Out ('test\FinancialBrainSetup-TEST-'+$version+'.exe'))) 'TEST file name carries TEST'
} else { Write-Host 'SKIP TEST positive control (no -TestOverlay)' }
if ($failures) { Write-Host ('FAIL '+$failures+' owner-parity check(s)'); exit 1 }
Write-Host 'PASS compiled owner parity'
