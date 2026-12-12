# Disposable Windows runner only. Execute the signed candidate after trust checks.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'POWERSHELL_51_REQUIRED'}
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if(Test-Path -LiteralPath $Output){throw 'VISUAL_SMOKE_OUTPUT_MUST_BE_FRESH'}
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home-smoke'
$null=New-Item -ItemType Directory -Path $env:HOME
$env:BRAIN_NO_WRANGLER_LOGIN='1'
foreach($name in @('BRAIN_SETUP_SESSION','BRAIN_SETUP_PARENT_PID','WEBVIEW2_BROWSER_EXECUTABLE_FOLDER','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','WEBVIEW2_RELEASE_CHANNEL_PREFERENCE')){[Environment]::SetEnvironmentVariable($name,$null)}
. (Join-Path $Root 'ci/child-process.ps1')
. (Join-Path $Root 'ci/stage-runner.ps1')
$powershell=Join-Path $env:WINDIR 'System32/WindowsPowerShell/v1.0/powershell.exe'
$script:Results=New-Object 'System.Collections.Generic.List[object]'
function Block-VisualSmokeStage([string]$Name,[string]$Need){
    $script:Results.Add([pscustomobject]@{stage=$Name;status='FAIL';reason=('BLOCKED_'+$Need)})
    Write-Host ('FAIL '+$Name+' BLOCKED_'+$Need)
}
$required=@('signed-candidate','sdk-prepare','runtime-available','signed-render','runtime-missing-text-fallback','product-smoke')
$status='FAIL'
try {
    $trusted=Run-Stage 'signed-candidate' (Join-Path $Root 'ci/prepare-signed-smoke.ps1') @('-Root',$Root,'-Output',$Output) 600000
    $sdk=Join-Path $Output 'sdk';$prepared=$false;$runtime=$false;$rendered=$false
    if($trusted){
        $prepared=Run-Stage 'sdk-prepare' (Join-Path $Root 'source/setup-exe/prepare-webview-sdk.ps1') @('-LockFile',(Join-Path $Root 'webview2-sdk.lock.example.json'),'-Destination',$sdk) 600000
    }else{Block-VisualSmokeStage 'sdk-prepare' 'signed-candidate'}
    if($prepared){
        $runtime=Run-Stage 'runtime-available' (Join-Path $Root 'ci/ensure-webview-runtime.ps1') @('-Root',$Root,'-Sdk',$sdk,'-Output',$Output) 240000
    }else{Block-VisualSmokeStage 'runtime-available' 'sdk-prepare'}
    $exe=Join-Path $Output 'FinancialBrainSetup-Visual-0.4.48.12.exe'
    $screens=Join-Path $Output 'screens'
    if($runtime){
        $rendered=Run-Stage 'signed-render' (Join-Path $Root 'tests/render-mode-self-test.ps1') @('-Exe',$exe,'-Output',$screens,'-Root',$Root) 660000
    }else{Block-VisualSmokeStage 'signed-render' 'runtime-available'}
    if($rendered){
        $null=Run-Stage 'runtime-missing-text-fallback' (Join-Path $Root 'tests/fallback-self-test.ps1') @('-Exe',$exe,'-Output',(Join-Path $Output 'fallback'),'-RenderOutput',$screens)
    }else{Block-VisualSmokeStage 'runtime-missing-text-fallback' 'signed-render'}
    # Separate child avoids sharing functions, PATH and assembly loads with UI tests.
    # All 13 existing preparation stages apply to the visual setup engine.
    if($trusted){
        $null=Run-Stage 'product-smoke' (Join-Path $Root 'source/setup-exe/setup-exe-smoke.ps1') @('-ExpectedExeSha256',$env:EXE_SHA256,'-ExpectedExeBytes',$env:EXE_BYTES,'-ExePath',$exe) 5400000
    }else{Block-VisualSmokeStage 'product-smoke' 'signed-candidate'}
} catch {
    $script:Results.Add([pscustomobject]@{stage='coordinator';status='FAIL';reason='VISUAL_SMOKE_COORDINATOR'})
} finally {
    $rows=@($script:Results.ToArray());$actual=@($rows | ForEach-Object {$_.stage})
    if($rows.Count -eq $required.Count -and @(Compare-Object $required $actual -CaseSensitive).Count -eq 0 -and @($rows | Group-Object stage | Where-Object {$_.Count -ne 1}).Count -eq 0 -and @($rows | Where-Object {$_.status -cne 'PASS'}).Count -eq 0){$status='PASS'}
    [ordered]@{schema=1;status=$status;sourceSha=$env:GITHUB_SHA;releaseEvidence=$false;stages=$rows} | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $Output 'summary.json') -Encoding UTF8
    $lines=@(('Result: '+$status),'','| Stage | Result |','| --- | --- |')
    foreach($row in $rows){$lines+=('| '+$row.stage+' | '+$row.status+' |')}
    $lines+=@('','Expect 6 PASS stages here plus 13/13 product stages in product-smoke.log.','Missing-runtime fallback uses the same signed EXE after a real WebView2 green control.','Hosted elevated runner: UAC, standard-user setup and owner walkthrough remain host gates.')
    $lines | Set-Content (Join-Path $Output 'summary.md') -Encoding UTF8
    Write-Host ('SUMMARY visual stages='+$rows.Count+' result='+$status)
}
if($status -cne 'PASS'){exit 1}
exit 0
