# Pure lock/hash decisions, reusable by offline fixtures. No transport or credential calls.
Set-StrictMode -Version 2.0
function Assert-WebViewPackageLock($Lock) {
 if($Lock.schema -ne 1 -or $Lock.package -cne 'Microsoft.Web.WebView2' -or $Lock.version -cne '1.0.4370.26'){throw 'SDK_IDENTITY_INVALID'}
 foreach($field in @('bytes','sha256','sha512','files')){
  if($null -eq $Lock.PSObject.Properties[$field]){throw 'SDK_PIN_ME_REQUIRED: complete reviewed WebView2 lock before CI'}
 }
 if([string]$Lock.bytes -cnotmatch '^[1-9][0-9]{0,8}$' -or $Lock.sha256 -cnotmatch '^[0-9a-f]{64}$' -or $Lock.sha512 -cnotmatch '^[A-Za-z0-9+/]{86}==$'){throw 'SDK_PIN_ME_REQUIRED: fill package bytes, SHA256 and PIN_ME_WEBVIEW2_SHA512 from NuGet catalog'}
 if([Convert]::FromBase64String($Lock.sha512).Length -ne 64){throw 'SDK_SHA512_FORMAT'}
 $expected='https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg'
 if($Lock.url -cne $expected){throw 'SDK_OFFICIAL_URL_REQUIRED'}
 foreach($name in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')){
  $pin=$Lock.files.PSObject.Properties[$name]
  if($null -eq $pin -or [string]$pin.Value -cnotmatch '^[0-9a-f]{64}$'){throw 'SDK_PIN_ME_REQUIRED: fill all three reviewed DLL hashes'}
 }
}
function Assert-WebViewPackageSha512([string]$Path,[string]$Expected) {
 $algorithm=[Security.Cryptography.SHA512]::Create();$stream=[IO.File]::OpenRead($Path)
 try{$actual=[Convert]::ToBase64String($algorithm.ComputeHash($stream))}finally{$stream.Dispose();$algorithm.Dispose()}
 if($actual -cne $Expected){throw 'SDK_PACKAGE_SHA512'}
}
