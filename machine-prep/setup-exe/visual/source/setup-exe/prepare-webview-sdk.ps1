# Build host only. No unpinned download. An owner-reviewed SDK lock must already be committed.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$LockFile,[Parameter(Mandatory=$true)][string]$Destination)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
$lock=Get-Content -LiteralPath $LockFile -Raw -Encoding UTF8 | ConvertFrom-Json
. (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'ci/webview-package-policy.ps1')
Assert-WebViewPackageLock $lock
if(Test-Path -LiteralPath $Destination){throw 'SDK_DESTINATION_EXISTS'}
$null=New-Item -ItemType Directory -Path $Destination
. (Join-Path $PSScriptRoot 'setup.ps1') -FunctionsOnly
$zip=Join-Path $Destination 'sdk.nupkg'
Get-VerifiedDownload $lock.url $zip $lock.sha256 ([long]$lock.bytes) @('api.nuget.org')
# SHA512 is NuGet catalog packageHash (base64); SHA256 and size were checked by transport.
Assert-WebViewPackageSha512 $zip $lock.sha512 # SDK_PACKAGE_SHA512 on mismatch
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=[IO.Compression.ZipFile]::OpenRead($zip)
$paths=@{'Microsoft.Web.WebView2.Core.dll'='lib/net462/Microsoft.Web.WebView2.Core.dll';'Microsoft.Web.WebView2.WinForms.dll'='lib/net462/Microsoft.Web.WebView2.WinForms.dll';'WebView2Loader.dll'='runtimes/win-x64/native/WebView2Loader.dll'}
try {
 foreach($name in $paths.Keys){
  $entry=@($archive.Entries | Where-Object {$_.FullName -ceq $paths[$name]})
  if($entry.Count -ne 1){throw 'SDK_ENTRY_INVALID'}
  $pin=$lock.files.PSObject.Properties[$name]
  if($null -eq $pin -or $pin.Value -cnotmatch '^[0-9a-f]{64}$'){throw 'SDK_DLL_PIN_REQUIRED'}
  $path=Join-Path $Destination $name
  $input=$entry[0].Open();$output=[IO.File]::Open($path,[IO.FileMode]::CreateNew)
  try{$input.CopyTo($output)}finally{$output.Dispose();$input.Dispose()}
  if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.Value){throw 'SDK_DLL_HASH'}
 }
} finally {$archive.Dispose()}
. (Join-Path $PSScriptRoot 'verify-webview-sdk.ps1')
Assert-ReviewedWebViewSdk $Destination $lock
Write-Host 'PASS reviewed WebView2 package, three DLL hashes and Microsoft signatures'
