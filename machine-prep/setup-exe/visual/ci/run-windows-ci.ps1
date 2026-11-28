# Windows PowerShell 5.1 CI coordinator. Test children are isolated; no setup CLI is invoked.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){throw 'POWERSHELL_51_REQUIRED'}
. (Join-Path $Root 'ci/result-policy.ps1')
$Root=[IO.Path]::GetFullPath($Root);$Output=[IO.Path]::GetFullPath($Output)
if(Test-Path -LiteralPath $Output){throw 'CI_OUTPUT_MUST_BE_FRESH'}
$null=New-Item -ItemType Directory -Path $Output
foreach($name in @('BRAIN_SETUP_SESSION','BRAIN_SETUP_PARENT_PID','WEBVIEW2_BROWSER_EXECUTABLE_FOLDER','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','WEBVIEW2_RELEASE_CHANNEL_PREFERENCE')){[Environment]::SetEnvironmentVariable($name,$null)}
$env:HOME=Join-Path $Output 'home-ci';$env:BRAIN_NO_WRANGLER_LOGIN='1'
$null=New-Item -ItemType Directory -Path $env:HOME
$powershell=Join-Path $env:WINDIR 'System32/WindowsPowerShell/v1.0/powershell.exe'
$script:Results=New-Object 'System.Collections.Generic.List[object]'
function Run-Stage([string]$Name,[string]$Script,[string[]]$Parameters,[int]$Timeout=120000){
 $log=Join-Path $Output ($Name+'.log');$err=Join-Path $Output ($Name+'.stderr.log')
 $status='FAIL';$code=-1;$process=$null
 try {
  # Fixed internal scripts/args only. Quote paths for Start-Process Windows command-line reconstruction.
  $arguments=@('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"'+$Script+'"'))
  foreach($value in $Parameters){if($value.Contains('"')){throw 'CI_ARGUMENT_QUOTE'};$arguments+=('"'+$value+'"')}
  $process=Start-Process -FilePath $powershell -ArgumentList $arguments -PassThru -RedirectStandardOutput $log -RedirectStandardError $err
  if(-not $process.WaitForExit($Timeout)){$process.Kill();$process.WaitForExit();throw 'CI_OWN_CHILD_TIMEOUT'}
  $process.WaitForExit();$code=$process.ExitCode
  if($code -eq 0){$status='PASS'}
 } catch { $_.Exception.Message | Add-Content -Encoding UTF8 $err }
 finally {if($process){$process.Dispose()}}
 $script:Results.Add([pscustomobject]@{stage=$Name;status=$status;exitCode=$code;log=($Name+'.log')})
 Write-Host ($status+' '+$Name)
 return $status -ceq 'PASS'
}
function Skip-Stage([string]$Name,[string]$Reason){$script:Results.Add([pscustomobject]@{stage=$Name;status='SKIP';reason=$Reason});Write-Host ('SKIP '+$Name+': '+$Reason)}
try {
 $null=Run-Stage 'parse-ps51' (Join-Path $Root 'tests/parser-self-test.ps1') @('-Root',$Root)
 foreach($test in @('protocol-self-test.ps1','update-self-test.ps1','engine-visual-self-test.ps1','sdk-self-test.ps1','package-lock-self-test.ps1','ci-policy-self-test.ps1')){
  $null=Run-Stage $test.Replace('.ps1','') (Join-Path $Root ('tests/'+$test)) @('-Root',$Root)
 }
 $null=Run-Stage 'original-self-test' (Join-Path $Root 'source/setup-exe/self-test.ps1') @()
 # TextOnly compiles this isolated visual launcher's legacy path, leaving the installed text build untouched.
 $null=Run-Stage 'text-compatibility-build' (Join-Path $Root 'source/setup-exe/build.ps1') @('-Destination',(Join-Path $Output 'text-build'),'-TextOnly')
 $sdk=Join-Path $Output 'sdk'
 $prepared=Run-Stage 'sdk-prepare' (Join-Path $Root 'source/setup-exe/prepare-webview-sdk.ps1') @('-LockFile',(Join-Path $Root 'webview2-sdk.lock.example.json'),'-Destination',$sdk)
 $runtimeReady=$false
 if($prepared){$runtimeReady=Run-Stage 'runtime-available' (Join-Path $Root 'ci/ensure-webview-runtime.ps1') @('-Root',$Root,'-Sdk',$sdk,'-Output',$Output) 240000}
 else{Skip-Stage 'runtime-available' 'SDK preparation failed'}
 $built=$false
 if($prepared){
  $built=Run-Stage 'visual-build-readback' (Join-Path $Root 'source/setup-exe/build.ps1') @('-Destination',(Join-Path $Output 'visual-build'),'-WebViewSdk',$sdk,'-DependencyPins',(Join-Path $Root 'webview2-sdk.lock.example.json'))
 }else{Skip-Stage 'visual-build-readback' 'SDK preparation failed; PIN_ME values must be reviewed and filled'}
 if($built){
  $version=(Get-Content (Join-Path $Root 'ui/flow.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $exe=Join-Path $Output ('visual-build/FinancialBrainSetup-'+$version+'.exe')
  $null=Run-Stage 'independent-resource-readback' (Join-Path $Root 'source/setup-exe/verify-ui-bundle.ps1') @('-Exe',$exe,'-SourceRoot',$Root)
  $screens=Join-Path $Output 'screens'
  $rendered=$false
  if($runtimeReady){$rendered=Run-Stage 'real-webview2-render' (Join-Path $Root 'tests/render-mode-self-test.ps1') @('-Exe',$exe,'-Output',$screens,'-Root',$Root) 660000}
  else{Skip-Stage 'real-webview2-render' 'WebView2 Runtime unavailable'}
  if($rendered){
   $null=Run-Stage 'runtime-missing-text-fallback' (Join-Path $Root 'tests/fallback-self-test.ps1') @('-Exe',$exe,'-Output',(Join-Path $Output 'fallback'),'-RenderOutput',$screens)
  }else{Skip-Stage 'runtime-missing-text-fallback' 'real-runtime green capture control did not pass'}
  [ordered]@{schema=1;version=$version;sha256=(Get-FileHash $exe -Algorithm SHA256).Hash.ToLowerInvariant();bytes=(Get-Item $exe).Length;unsigned=$true;releaseEvidence=$false;sourceSha=$env:GITHUB_SHA;runId=$env:GITHUB_RUN_ID} | ConvertTo-Json | Set-Content (Join-Path $Output 'build-identity.json') -Encoding UTF8
 }else{
  foreach($name in @('independent-resource-readback','real-webview2-render','runtime-missing-text-fallback')){Skip-Stage $name 'visual candidate was not built'}
 }
} catch {
 $script:Results.Add([pscustomobject]@{stage='coordinator';status='FAIL';reason=$_.Exception.Message})
} finally {
 $status=Get-CiVerdict $script:Results.ToArray()
 [ordered]@{schema=1;status=$status;sourceSha=$env:GITHUB_SHA;runId=$env:GITHUB_RUN_ID;psVersion=$PSVersionTable.PSVersion.ToString();compiler='Framework64/v4.0.30319/csc.exe';releaseEvidence=$false;stages=@($script:Results.ToArray())} | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $Output 'summary.json') -Encoding UTF8
 $lines=@(('Result: '+$status),'','Unsigned visual CI using synthetic fixtures. No signing, setup, account operations or release approval.','','| Stage | Result |','| --- | --- |')
 foreach($row in $script:Results){$lines+=('| '+$row.stage+' | '+$row.status+' |')}
 $lines+=@('','A skipped or missing stage makes the overall result FAIL. Expect 15 PASS stages and 99 real WebView2 PNGs.','The existing 13-stage product smoke remains a separate signed-candidate gate; it is not these 15 CI stages.')
 $lines | Set-Content (Join-Path $Output 'summary.md') -Encoding UTF8
}
if($status -cne 'PASS'){exit 1}
exit 0
