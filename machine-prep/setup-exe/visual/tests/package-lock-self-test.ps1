[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
. (Join-Path $Root 'ci/webview-package-policy.ps1')
$script:Count=0;$script:Decisions=0
function Check($Value,$Name){if(-not $Value){throw $Name};$script:Count++;Write-Host ('PASS '+$Name)}
$pins=Get-Content (Join-Path $Root 'webview2-sdk.lock.example.json') -Raw | ConvertFrom-Json
$pins.bytes=11;$pins.sha256=('a'*64);$pins.sha512=[Convert]::ToBase64String((New-Object byte[] 64))
foreach($property in $pins.files.PSObject.Properties){$property.Value=('b'*64)}
$script:Decisions++;Assert-WebViewPackageLock $pins
Check ($script:Decisions -eq 1) 'valid-lock-green-decision'
foreach($arm in @('placeholder','missing-sha512','wrong-url','wrong-version','missing-dll','bad-sha512')){
 $copy=$pins | ConvertTo-Json -Depth 5 | ConvertFrom-Json;$expected='SDK_PIN_ME_REQUIRED*'
 switch($arm){
  'placeholder' {$copy.sha512='PIN_ME_WEBVIEW2_SHA512'}
  'missing-sha512' {$copy.PSObject.Properties.Remove('sha512')}
  'wrong-url' {$copy.url='https://example.invalid/fixture';$expected='SDK_OFFICIAL_URL_REQUIRED'}
  'wrong-version' {$copy.version='1.0.0.0';$expected='SDK_IDENTITY_INVALID'}
  'missing-dll' {$copy.files.PSObject.Properties.Remove('WebView2Loader.dll')}
  'bad-sha512' {$copy.sha512='not-base64'}
 }
 $before=$script:Decisions;$caught=''
 try{$script:Decisions++;Assert-WebViewPackageLock $copy}catch{$caught=$_.Exception.Message}
 Check ($script:Decisions -eq $before+1 -and $caught -clike $expected) ('lock-decision-'+$arm)
}
$fixture=Join-Path $Root ('home-package-'+[Guid]::NewGuid().ToString('N'));$null=New-Item -ItemType Directory $fixture
$file=Join-Path $fixture 'package.fixture';[IO.File]::WriteAllBytes($file,[Text.Encoding]::UTF8.GetBytes('fixture'))
$sha=[Security.Cryptography.SHA512]::Create();try{$good=[Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($file)))}finally{$sha.Dispose()}
Assert-WebViewPackageSha512 $file $good;Check $true 'package-hash-green-control'
$caught='';try{Assert-WebViewPackageSha512 $file $pins.sha512}catch{$caught=$_.Exception.Message}
Check ($caught -ceq 'SDK_PACKAGE_SHA512' -and (Test-Path $file)) 'bad-package-reaches-hash-decision'
Assert-WebViewPackageSha512 $file $good;Check $true 'package-hash-green-after-rejection'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
