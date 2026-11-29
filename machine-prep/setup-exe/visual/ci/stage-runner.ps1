# Shared by the coordinator and real-child regression tests. Caller owns output/results.
function Run-Stage([string]$Name,[string]$Script,[string[]]$Parameters,[int]$Timeout=120000){
 $log=Join-Path $Output ($Name+'.log');$err=Join-Path $Output ($Name+'.stderr.log')
 $status='FAIL';$code=-1
 try {
  $arguments=@('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$Script)+$Parameters
  $quoted=@(foreach($value in $arguments){if($value.Contains('"')){throw 'CI_ARGUMENT_QUOTE'};'"'+$value+'"'})
  $code=Invoke-CiChild $powershell ($quoted -join ' ') $Timeout $log $err
  if($code -eq 0){$status='PASS'}
 } catch { $_.Exception.Message | Add-Content -Encoding UTF8 $err }
 $script:Results.Add([pscustomobject]@{stage=$Name;status=$status;exitCode=$code;log=($Name+'.log')})
 Write-Host ($status+' '+$Name)
 return $status -ceq 'PASS'
}
