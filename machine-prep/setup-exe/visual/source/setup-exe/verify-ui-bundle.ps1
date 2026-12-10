# Independent readback of signed or unsigned launcher resources, without starting the EXE.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$Exe,[Parameter(Mandatory=$true)][string]$SourceRoot,[switch]$TextOnly,[switch]$TestBuild,[string]$TestPlan='',[string]$UpdateBasePin='',[string]$EmbeddedOwnerKit='',[string]$EmbeddedEngine='')
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'engine-source.ps1')
$liveEngine=Assert-VisualEngineSource $PSScriptRoot
if ($EmbeddedOwnerKit) {
    if (-not $EmbeddedEngine -or $TestBuild -or $TextOnly -or $UpdateBasePin) { throw 'READBACK_EMBEDDED_OWNER_INPUTS' }
    $reviewed=Join-Path $SourceRoot 'embedded-owner'
    $pins=Get-Content -LiteralPath (Join-Path $reviewed 'owner-kit-pins.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ((Get-FileHash -LiteralPath $EmbeddedEngine -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pins.setup_sha256 -or
        (Get-FileHash -LiteralPath $EmbeddedOwnerKit -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pins.zip_sha256) {
        throw 'READBACK_EMBEDDED_OWNER_PIN'
    }
    $liveEngine=$EmbeddedEngine
}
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
$expected=@('anthropic-key-runner.mjs','bank-key-runner.mjs','bank-daily.mjs','ui/index.html','ui/app.css','ui/app.js','ui/setup-forms.js','ui/flow.json','setup-control.ps1','contracts/setup-control-v2.json','contracts/setup-catalog-v2.json','contracts/reference.cjs','contracts/vectors.json','setup.ps1','visual-bridge.ps1','update.ps1','engine-observer.ps1','engine-hooks.json','visual-numbered.ps1','engine/setup.ps1','VisualHost.dll','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')
$expected+=@('ui/media/claude-authorize-poster.png','ui/media/claude-authorize.webp','ui/media/claude-poster.png','ui/media/claude-wait-poster.png','ui/media/claude-wait.webp','ui/media/claude.webp','ui/media/download-warning-poster.png','ui/media/download-warning.webp','ui/media/google-poster.png','ui/media/google-wait-poster.png','ui/media/google-wait.webp','ui/media/google-warning-continue-poster.png','ui/media/google-warning-continue.webp','ui/media/google.webp','ui/media/passkey-poster.png','ui/media/passkey-wait-poster.png','ui/media/passkey-wait.webp','ui/media/passkey.webp','ui/media/plan-check-poster.png','ui/media/plan-check.webp','ui/media/plan-upgrade-poster.png','ui/media/plan-upgrade.webp','ui/media/ready-poster.png','ui/media/ready.webp','ui/media/windows-poster.png','ui/media/windows.webp','ui/popup-loops.js')
$expected+=@('ui/media/cloudflare-consent.png','ui/media/cloudflare-consent-poster.png')
$expected+=@('ui/media/cloudflare-signin.png','ui/media/cloudflare-signin-poster.png','ui/media/cloudflare-account.png','ui/media/cloudflare-account-poster.png','ui/media/anthropic-billing.png','ui/media/anthropic-billing-poster.png','ui/media/anthropic-api-keys.png','ui/media/anthropic-api-keys-poster.png')
if ($TestBuild) { $expected+='setup-test-driver.js' }
if ($TestBuild) { $expected+='setup-test-channel.js' }
if ($TestBuild) { $expected+=@('setup-test-journey.js','setup-test-owner.js','setup-test-observe.mjs') }
$actual=@($manifest.PSObject.Properties | ForEach-Object {$_.Name})
$expected+='install-update-bridge.ps1'
if ($UpdateBasePin) { $expected+='install-update-base.json' }
if ($EmbeddedOwnerKit) { $expected+='owner-client.zip' }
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
  $source=if(($name.StartsWith('ui/') -or $name.StartsWith('contracts/'))){Join-Path $SourceRoot $name}else{Join-Path $PSScriptRoot $name}
  if($TestBuild -and $name -ceq 'engine-hooks.json'){$source=$TestPlan}
  if($name -ceq 'install-update-base.json'){$source=$UpdateBasePin}
  if($name -ceq 'owner-client.zip'){$source=$EmbeddedOwnerKit}
  if($EmbeddedOwnerKit -and $name -ceq 'engine-hooks.json'){$source=Join-Path $reviewed 'engine-hooks.json'}
  if($EmbeddedOwnerKit -and $name -ceq 'engine/setup.ps1'){$source=$liveEngine}
  if($name -notmatch '\.dll$' -and (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -cne $hash){throw 'READBACK_SOURCE_HASH'}
 }
} finally {$archive.Dispose();$zip.Dispose()}
Write-Host ('PASS UI bundle allowlist and checksums: '+$expected.Count+' entries; embedded sources byte-equal')
