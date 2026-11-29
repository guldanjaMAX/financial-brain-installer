# Offline native tests; every OS trust, transport and process boundary is replaced.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
$setupSource=if(Test-Path -LiteralPath (Join-Path $Root 'source\setup-exe')){Join-Path $Root 'source\setup-exe'}else{Join-Path $Root 'machine-prep\setup-exe'}
$env:HOME=Join-Path $root ('home-update-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
$env:BRAIN_NO_WRANGLER_LOGIN='1'
. (Join-Path $setupSource 'update.ps1') -FunctionsOnly
$script:Count=0;$script:Transport=0;$script:Signature=0;$script:Relaunch=0
function Check($v,$name) { if(-not $v){throw $name};$script:Count++;Write-Host ('PASS '+$name) }
function Reset { $script:Transport=0;$script:Signature=0;$script:Relaunch=0;$script:Offline=$false;$script:BadHash=$false;$script:BadSize=$false;$script:LaunchFailure=$false;$script:Facts=@{status='Valid';publisher='Financial Brain LLC';timestamp=$true;version='0.4.36.2'} }
$bytes=[Text.Encoding]::UTF8.GetBytes('fixture-executable-bytes')
$sha=[Security.Cryptography.SHA256]::Create()
try { $hash=([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
$script:Pointer=@{version='0.4.36.2';exe_url=('https://financialbrain.ai/download/FinancialBrainSetup-0.4.36.2-'+$hash.Substring(0,16)+'.exe');size=$bytes.Length;sha256=$hash}
function Get-LatestSetupPointer { $script:Transport++;if($script:Offline){throw 'FIXTURE_OFFLINE'};return [pscustomobject]$script:Pointer }
function Save-SetupUpdate([string]$Url,[string]$Destination,[long]$MaximumBytes) {
 $script:Transport++;[IO.File]::WriteAllBytes($Destination,$bytes)
 if($script:BadHash) { [IO.File]::WriteAllText($Destination,'fixture-executable-byteX') }
 if($script:BadSize) { [IO.File]::AppendAllText($Destination,'extra') }
}
function Get-SetupSignatureFacts([string]$Exe) { $script:Signature++;return $script:Facts }
function Start-SetupUpdate([string]$Exe) { $script:Relaunch++;if($script:LaunchFailure){throw 'FIXTURE_LAUNCH_STOP'};return $true }
Reset
Check ((Invoke-SetupUpdate '0.4.36.1' $env:HOME) -and $script:Transport -eq 2 -and $script:Signature -eq 1 -and $script:Relaunch -eq 1) 'newer-valid-relaunch-green-control'
foreach($kind in @('hash','size','signature','publisher','timestamp','version','offline','launch')) {
 Reset
 switch($kind) {
  hash {$script:BadHash=$true};size {$script:BadSize=$true};signature {$script:Facts.status='NotTrusted'}
  publisher {$script:Facts.publisher='Other Publisher'};timestamp {$script:Facts.timestamp=$false}
  version {$script:Facts.version='0.4.36.9'};offline {$script:Offline=$true};launch {$script:LaunchFailure=$true}
 }
 $result=Invoke-SetupUpdate '0.4.36.1' $env:HOME
 $reached=if($kind -eq 'offline'){$script:Transport -eq 1}elseif($kind -in @('hash','size')){$script:Transport -eq 2}elseif($kind -eq 'launch'){$script:Relaunch -eq 1}else{$script:Signature -eq 1}
 Check (-not $result -and $reached -and ($kind -eq 'launch' -or $script:Relaunch -eq 0)) ($kind+'-keeps-current-decision-reached')
}
foreach($version in @('0.4.36.2','0.4.36.3')) {
 Reset;Check (-not (Invoke-SetupUpdate $version $env:HOME) -and $script:Transport -eq 1 -and $script:Relaunch -eq 0) ('not-newer-'+$version)
}
$good=$script:Pointer.Clone()
foreach($kind in @('host','http','userinfo','query','path','digest','oversize','zero','version')) {
 Reset;$script:Pointer=$good.Clone()
 switch($kind) {
  host {$script:Pointer.exe_url=$script:Pointer.exe_url.Replace('financialbrain.ai','invalid.example')}
  http {$script:Pointer.exe_url=$script:Pointer.exe_url.Replace('https:','http:')}
  userinfo {$script:Pointer.exe_url='https://'+(@('fixture-user','fixture-value') -join ':')+'@financialbrain.ai/download/fixture.exe'}
  query {$script:Pointer.exe_url+='?fixture=1'};path {$script:Pointer.exe_url='https://financialbrain.ai/download/other.exe'}
  digest {$script:Pointer.sha256='invalid'};oversize {$script:Pointer.size=134217729};zero {$script:Pointer.size=0}
  version {$script:Pointer.version='latest'}
 }
 Check (-not (Invoke-SetupUpdate '0.4.36.1' $env:HOME) -and $script:Transport -eq 1 -and $script:Relaunch -eq 0) ('pointer-'+$kind+'-reached-and-keeps-current')
}
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
