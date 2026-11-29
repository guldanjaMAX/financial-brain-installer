# Offline Windows regression: launch only fixed synthetic PowerShell children.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $Root 'ci/child-process.ps1')
. (Join-Path $Root 'ci/stage-runner.ps1')
$Output=Join-Path $Root ('home-child-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=$Output;$env:BRAIN_NO_WRANGLER_LOGIN='1'
$powershell=Join-Path $env:WINDIR 'System32/WindowsPowerShell/v1.0/powershell.exe'
$fixture=Join-Path $Output 'child fixture.ps1'
$decision=Join-Path $Output 'decisions.log'
@'
param([string]$Mode,[string]$Decision)
[IO.File]::AppendAllText($Decision,$Mode+"`n")
switch($Mode){
 'green' {Write-Host 'PASS fixture';exit 0}
 'red' {Write-Host 'FAIL fixture';exit 7}
 'misleading' {Write-Host 'PASS fixture';exit 7}
 'stderr' {[Console]::Error.WriteLine('fixture diagnostic');exit 0}
 'silent' {exit 0}
 'timeout' {Start-Sleep -Seconds 30;exit 0}
 default {exit 9}
}
'@ | Set-Content -LiteralPath $fixture -Encoding UTF8
$script:Results=New-Object 'System.Collections.Generic.List[object]'
$count=0
foreach($arm in @('green','red','misleading','stderr','silent','timeout','green')){
 $name='child-'+$count
 $timeout=if($arm -ceq 'timeout'){10000}else{30000}
 $pass=Run-Stage $name $fixture @('-Mode',$arm,'-Decision',$decision) $timeout
 $row=$script:Results[$count]
 $expected=if($arm -in @('red','misleading','timeout')){'FAIL'}else{'PASS'}
 $expectedCode=if($arm -ceq 'timeout'){-1}elseif($arm -in @('red','misleading')){7}else{0}
 # A negative requires its fixture decision, exact verdict and exact numeric exit.
 $calls=@(Get-Content -LiteralPath $decision)
 if($calls.Count -ne $count+1 -or $calls[-1] -cne $arm -or $row.status -cne $expected -or $row.exitCode -ne $expectedCode -or $pass -ne ($expected -ceq 'PASS')){throw ('CHILD_DECISION_'+$arm)}
 if($arm -ceq 'stderr' -and (Get-Content (Join-Path $Output ($name+'.stderr.log')) -Raw) -notmatch 'fixture diagnostic'){throw 'CHILD_STDERR_NOT_CAPTURED'}
 if($arm -ceq 'misleading' -and (Get-Content (Join-Path $Output ($name+'.log')) -Raw) -notmatch 'PASS fixture'){throw 'CHILD_STDOUT_NOT_CAPTURED'}
 if($arm -ceq 'timeout' -and (Get-Content (Join-Path $Output ($name+'.stderr.log')) -Raw) -notmatch 'CI_OWN_CHILD_TIMEOUT'){throw 'CHILD_TIMEOUT_NOT_REACHED'}
 $count++;Write-Host ('PASS child-reached-'+$arm)
}
Write-Host ('SUMMARY '+$count+'/'+$count+' child stages passed')
