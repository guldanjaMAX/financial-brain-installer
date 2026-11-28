# Native offline trust-decision tests. No downloads, account tools or certificate writes.
[CmdletBinding()]param([string]$Root='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if(-not $Root){$Root=Split-Path $PSScriptRoot -Parent}
$source=if(Test-Path (Join-Path $Root 'source\setup-exe')){Join-Path $Root 'source\setup-exe'}else{Join-Path $Root 'machine-prep\setup-exe'}
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:HOME=Join-Path $Root ('home-sdk-'+[Guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $env:HOME
. (Join-Path $source 'verify-webview-sdk.ps1')
$script:Count=0;$script:SignatureCalls=0;$script:Status='Valid';$script:Publisher='Microsoft Corporation'
function Check($value,$name){if(-not $value){throw $name};$script:Count++;Write-Host ('PASS '+$name)}
function Get-WebViewSignatureIdentity([string]$Path){$script:SignatureCalls++;return @{status=$script:Status;publisher=$script:Publisher}}
$lockPath=Join-Path $Root 'webview2-sdk.lock.example.json'
if(-not (Test-Path -LiteralPath $lockPath)){$lockPath=Join-Path $Root 'dependencies/webview2-sdk.lock.json'}
$pins=Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
$pins.bytes=123;$pins.sha256=('a'*64)
foreach($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')){
 $p=Join-Path $env:HOME $name
 [IO.File]::WriteAllBytes($p,[Text.Encoding]::UTF8.GetBytes('fixture-'+$name))
 $pins.files.PSObject.Properties[$name].Value=(Get-FileHash $p -Algorithm SHA256).Hash.ToLowerInvariant()
}
Assert-ReviewedWebViewSdk $env:HOME $pins
Check ($script:SignatureCalls -eq 3) 'green-all-three-microsoft-signatures-reached'
foreach($arm in @('untrusted','wrong-publisher','wrong-hash','placeholder','wrong-version')){
 $copy=$pins | ConvertTo-Json -Depth 5 | ConvertFrom-Json
 $script:Status='Valid';$script:Publisher='Microsoft Corporation';$script:SignatureCalls=0
 $expected='SDK_MICROSOFT_SIGNATURE_REQUIRED';$expectedCalls=1
 switch($arm){
  'untrusted' {$script:Status='NotTrusted'}
  'wrong-publisher' {$script:Publisher='Fixture Publisher'}
  'wrong-hash' {$copy.files.'Microsoft.Web.WebView2.Core.dll'=('b'*64);$expected='SDK_DLL_HASH';$expectedCalls=0}
  'placeholder' {$copy.sha256='PIN_ME_PACKAGE_SHA256';$expected='SDK_LOCK_INVALID';$expectedCalls=0}
  'wrong-version' {$copy.version='1.0.0.0';$expected='SDK_IDENTITY_INVALID';$expectedCalls=0}
 }
 $caught='';try{Assert-ReviewedWebViewSdk $env:HOME $copy}catch{$caught=$_.Exception.Message}
 Check ($caught -ceq $expected -and $script:SignatureCalls -eq $expectedCalls) ('reject-at-reached-decision-'+$arm)
}
$script:Status='Valid';$script:Publisher='Microsoft Corporation';$script:SignatureCalls=0
Assert-ReviewedWebViewSdk $env:HOME $pins
Check ($script:SignatureCalls -eq 3) 'green-control-after-all-rejections'
Write-Host ('SUMMARY '+$script:Count+'/'+$script:Count+' passed')
