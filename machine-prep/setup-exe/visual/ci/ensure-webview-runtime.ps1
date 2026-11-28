# CI runner only. Separate SDK and Runtime inputs; never modifies an owner machine.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Sdk,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class RuntimeLoaderPath {
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] public static extern bool SetDllDirectory(string path);
}
'@
if(-not [RuntimeLoaderPath]::SetDllDirectory($Sdk)){throw 'CI_RUNTIME_LOADER_PATH'}
Add-Type -Path (Join-Path $Sdk 'Microsoft.Web.WebView2.Core.dll')
function Get-RuntimeVersion {
 try{return [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::GetAvailableBrowserVersionString()}catch{return ''}
}
$version=Get-RuntimeVersion;$installed=$false
if(-not $version){
 $lock=Get-Content (Join-Path $Root 'ci/runtime-installer.lock.example.json') -Raw | ConvertFrom-Json
 if($lock.schema -ne 1 -or $lock.architecture -cne 'x64'){throw 'CI_RUNTIME_IDENTITY_INVALID'}
 if($lock.sha256 -cnotmatch '^[0-9a-f]{64}$' -or [string]$lock.bytes -cnotmatch '^[1-9][0-9]{0,8}$'){throw 'CI_RUNTIME_PIN_ME_REQUIRED: runner has no WebView2 Runtime; pin reviewed official x64 standalone installer URL, size and SHA256'}
 $url=[Uri]$lock.url
 if($url.Scheme -cne 'https' -or $url.DnsSafeHost -cne 'msedge.sf.dl.delivery.mp.microsoft.com' -or $url.UserInfo -or $url.Query -or $url.Fragment -or -not $url.AbsolutePath.StartsWith('/filestreamingservice/files/')){throw 'CI_RUNTIME_OFFICIAL_URL_REQUIRED'}
 . (Join-Path $Root 'source/setup-exe/setup.ps1') -FunctionsOnly
 $installer=Join-Path $Output 'runtime-installer.exe'
 Get-VerifiedDownload $lock.url $installer $lock.sha256 ([long]$lock.bytes) @('msedge.sf.dl.delivery.mp.microsoft.com')
 $sig=Get-AuthenticodeSignature -LiteralPath $installer
 if($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -cne 'Microsoft Corporation'){throw 'CI_RUNTIME_MICROSOFT_SIGNATURE_REQUIRED'}
 $process=Start-Process -FilePath $installer -ArgumentList '/silent /install' -PassThru
 try{if(-not $process.WaitForExit(180000)){$process.Kill();throw 'CI_RUNTIME_OWN_INSTALLER_TIMEOUT'};$process.WaitForExit();if($process.ExitCode -ne 0){throw 'CI_RUNTIME_INSTALL_RED'}}finally{$process.Dispose()}
 $installed=$true;$version=Get-RuntimeVersion
 if(-not $version){throw 'CI_RUNTIME_STILL_MISSING'}
}
[ordered]@{schema=1;version=$version;installedOnRunner=$installed} | ConvertTo-Json | Set-Content (Join-Path $Output 'runtime-receipt.json') -Encoding UTF8
Write-Host ('PASS WebView2 Runtime '+$version)
