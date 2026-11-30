[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'ci/result-policy.ps1')
$names=@('parse-ps51','protocol-self-test','update-self-test','engine-visual-self-test','sdk-self-test','package-lock-self-test','ci-policy-self-test','original-self-test','text-compatibility-build','sdk-prepare','runtime-available','visual-build-readback','independent-resource-readback','real-webview2-render','runtime-missing-text-fallback','zero-prework-native')
$good=@($names | ForEach-Object {[pscustomobject]@{stage=$_;status='PASS'}})
$count=0;$decisions=0
$decisions++;if((Get-CiVerdict $good) -cne 'PASS'){throw 'CI_VERDICT_GREEN'};$count++;Write-Host 'PASS full-stage-green-control'
foreach($arm in @('empty','missing','duplicate','unknown','skip','fail','lowercase')){
 $rows=@($good | ForEach-Object {[pscustomobject]@{stage=$_.stage;status=$_.status}})
 switch($arm){
  'empty' {$rows=@()}
  'missing' {$rows=$rows[0..($rows.Count-2)]}
  'duplicate' {$rows[14].stage=$rows[0].stage}
  'unknown' {$rows[14].stage='unreviewed-stage'}
  'skip' {$rows[14].status='SKIP'}
  'fail' {$rows[14].status='FAIL'}
  'lowercase' {$rows[14].status='pass'}
 }
 $before=$decisions;$decisions++;$result=Get-CiVerdict $rows
 if($result -cne 'FAIL' -or $decisions -ne $before+1){throw ('CI_VERDICT_DECISION_'+$arm)}
 $count++;Write-Host ('PASS reached-verdict-'+$arm)
}
$decisions++;if((Get-CiVerdict $good) -cne 'PASS'){throw 'CI_VERDICT_FINAL_GREEN'};$count++;Write-Host 'PASS full-stage-green-after-negatives'
foreach($name in $names){
 $rows=@($good | Where-Object {$_.stage -cne $name})
 $before=$decisions;$decisions++
 if((Get-CiVerdict $rows) -cne 'FAIL' -or $decisions -ne $before+1){throw 'CI_VERDICT_EVERY_STAGE_REQUIRED'}
 $count++;Write-Host ('PASS required-stage-'+$name)
}
Write-Host ('SUMMARY '+$count+'/'+$count+' passed')

& (Join-Path $Root 'tests/child-process-self-test.ps1') -Root $Root
if(-not $?){throw 'CI_CHILD_SELF_TEST_RED'}
