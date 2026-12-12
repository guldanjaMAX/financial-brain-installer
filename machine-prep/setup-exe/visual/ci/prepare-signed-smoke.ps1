# Verify the downloaded artifact before loading resources or executing its EXE.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'ci/signed-candidate-policy.ps1')
Assert-VisualIdentityInputs $env:EXE_SHA256 $env:EXE_BYTES $env:GITHUB_SHA $env:SIGNING_RUN_ID $env:SIGNING_RUN_ATTEMPT
if(-not $env:SIGNED_ARTIFACT_DIR){throw 'VISUAL_SMOKE_ARTIFACT_DIR'}
$names=@('FinancialBrainSetup-Visual-0.4.48.12.exe','FinancialBrainSetup-Visual-0.4.48.12.exe.sha256','setup-artifact.json')
$files=@(Get-ChildItem -LiteralPath $env:SIGNED_ARTIFACT_DIR -Force)
if($files.Count -ne 3){throw 'VISUAL_SMOKE_ARTIFACT_FILES'}
foreach($file in $files){
    if($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $names -cnotcontains $file.Name){throw 'VISUAL_SMOKE_ARTIFACT_FILES'}
}
$identity=Get-Content -LiteralPath (Join-Path $env:SIGNED_ARTIFACT_DIR 'setup-artifact.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$exe=Join-Path $Output $names[0]
Copy-Item -LiteralPath (Join-Path $env:SIGNED_ARTIFACT_DIR $names[0]) -Destination $exe
Confirm-VisualSignedFile $exe $identity $env:EXE_SHA256 $env:EXE_BYTES $env:GITHUB_SHA $env:SIGNING_RUN_ID $env:SIGNING_RUN_ATTEMPT {param($Path) Get-AuthenticodeSignature -LiteralPath $Path}
$sidecar=@(Get-Content -LiteralPath (Join-Path $env:SIGNED_ARTIFACT_DIR $names[1]) -Encoding ASCII)
if($sidecar.Count -ne 1 -or $sidecar[0] -cne ($env:EXE_SHA256+'  '+$names[0])){throw 'VISUAL_SMOKE_SIDECAR'}
$signtool=Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Recurse -Filter signtool.exe |
    Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName | Select-Object -Last 1
if(-not $signtool){throw 'VISUAL_SMOKE_SIGNTOOL_MISSING'}
& $signtool.FullName verify /pa /v $exe
if($LASTEXITCODE -ne 0){throw 'VISUAL_SMOKE_SIGNTOOL'}
& (Join-Path $Root 'source/setup-exe/verify-ui-bundle.ps1') -Exe $exe -SourceRoot $Root
if(-not $?){throw 'VISUAL_SMOKE_RESOURCE_READBACK'}
& (Join-Path $Root 'source/setup-exe/verify-test-separation.ps1') -Exe $exe
if(-not $?){throw 'VISUAL_SMOKE_OWNER_SEPARATION'}
[ordered]@{sha256=$env:EXE_SHA256;bytes=[long]$env:EXE_BYTES;source_sha=$env:GITHUB_SHA;run_id=$env:SIGNING_RUN_ID;run_attempt=$env:SIGNING_RUN_ATTEMPT;signature='Valid';timestamp_present=$true;releaseEvidence=$false} |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Output 'signed-candidate-receipt.json') -Encoding UTF8
Write-Host 'PASS exact artifact SHA256/bytes, signing run/attempt/source, Valid signature, exact publisher, timestamp, signtool and resource readback'
