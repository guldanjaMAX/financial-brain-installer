# Independent readback of signed or unsigned launcher resources, without starting the EXE.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[Parameter(Mandatory=$true)][string]$SourceRoot,[switch]$TextOnly)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'engine-source.ps1')
$liveEngine=Assert-VisualEngineSource $PSScriptRoot
Add-Type -AssemblyName System.IO.Compression
$assembly=[Reflection.Assembly]::LoadFile([IO.Path]::GetFullPath($Exe))
function Hash-Stream($Stream) {
 $sha=[Security.Cryptography.SHA256]::Create()
 try { return ([BitConverter]::ToString($sha.ComputeHash($Stream))).Replace('-','').ToLowerInvariant() } finally {$sha.Dispose()}
}
$setup=$assembly.GetManifestResourceStream('setup.ps1')
if (-not $setup) {throw 'READBACK_SETUP_MISSING'}
try {if((Hash-Stream $setup) -cne (Get-FileHash -LiteralPath $liveEngine -Algorithm SHA256).Hash.ToLowerInvariant()){throw 'READBACK_SETUP_HASH'}}finally{$setup.Dispose()}
if($TextOnly){Write-Host 'PASS text setup resource byte-equal';return}
$meta=$assembly.GetManifestResourceStream('bundle.manifest.json')
if(-not $meta){throw 'READBACK_MANIFEST_MISSING'}
$reader=New-Object IO.StreamReader($meta,[Text.Encoding]::UTF8)
try {$manifest=$reader.ReadToEnd() | ConvertFrom-Json}finally{$reader.Dispose()}
$expected=@('ui/index.html','ui/app.css','ui/app.js','ui/flow.json','setup.ps1','visual-bridge.ps1','update.ps1','engine-observer.ps1','engine-hooks.json','visual-numbered.ps1','engine/setup.ps1','VisualHost.dll','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')
$actual=@($manifest.PSObject.Properties | ForEach-Object {$_.Name})
if($actual.Count -ne $expected.Count -or @(Compare-Object $expected $actual -CaseSensitive).Count -ne 0){throw 'READBACK_ALLOWLIST'}
$zip=$assembly.GetManifestResourceStream('bundle.zip')
if(-not $zip){throw 'READBACK_ZIP_MISSING'}
$archive=New-Object IO.Compression.ZipArchive($zip,[IO.Compression.ZipArchiveMode]::Read)
try {
 $seen=New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
 if($archive.Entries.Count -ne $expected.Count){throw 'READBACK_COUNT'}
 foreach($entry in $archive.Entries){
  $name=$entry.FullName
  if($expected -cnotcontains $name -or -not $seen.Add($name)){throw 'READBACK_PATH'}
  $stream=$entry.Open()
  try {$hash=Hash-Stream $stream}finally{$stream.Dispose()}
  if($hash -cne $manifest.PSObject.Properties[$name].Value){throw 'READBACK_MANIFEST_HASH'}
  $source=if($name.StartsWith('ui/')){Join-Path $SourceRoot $name}else{Join-Path $PSScriptRoot $name}
  if($name -notmatch '\.dll$' -and (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -cne $hash){throw 'READBACK_SOURCE_HASH'}
 }
} finally {$archive.Dispose();$zip.Dispose()}
Write-Host ('PASS UI bundle allowlist and checksums: '+$expected.Count+' entries; embedded sources byte-equal')
