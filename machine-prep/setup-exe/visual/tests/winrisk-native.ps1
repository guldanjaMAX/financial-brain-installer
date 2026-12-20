# Offline. Uses the same pinned SDK directory as ci/run-windows-ci.ps1.
[CmdletBinding()]param([Parameter(Mandatory=$true)][string]$WebViewSdk,
    [string]$Root)
if (!$Root) { $Root=Split-Path $PSScriptRoot -Parent }
$ErrorActionPreference='Stop'
$source=Join-Path $Root 'source/setup-exe'
$scratch=Join-Path $env:TEMP ('s11-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $scratch
$exe=Join-Path $scratch 'probe.exe'
$refs=@('/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
        '/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll')
foreach($name in 'Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll') {
    Copy-Item -LiteralPath (Join-Path $WebViewSdk $name) -Destination $scratch
    $refs+='/r:'+(Join-Path $scratch $name)
}
$files=@(Get-ChildItem -LiteralPath $source -Filter '*.cs' | ForEach-Object { $_.FullName })
$files+=Join-Path $PSScriptRoot 'fixtures/winrisk.cs'
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /platform:x64 /define:SETUP_TEST /main:RiskTests ('/out:'+$exe) @refs @files
if ($LASTEXITCODE) {throw 'NATIVE_COMPILE'}
& $exe $scratch
$failed=($LASTEXITCODE -ne 0)
function Check-Risk([string]$Name,[scriptblock]$Probe) {
    try { & $Probe; Write-Host "PASS $Name" }
    catch { Write-Host "FAIL $Name $($_.Exception.GetType().Name)"; $script:failed=$true }
}
Check-Risk 'npm' {
    . (Join-Path $source 'visual-bridge.ps1')
    $nodeDir=Join-Path $scratch 'selected node'
    $other=Join-Path $scratch 'stale'
    $null=New-Item -ItemType Directory -Path $nodeDir,$other
    $nodePath=Join-Path $nodeDir 'node.exe'
    $original=$env:PATH
    $env:PATH="$other;$nodeDir;$env:PATH"
    try { foreach($name in 'npm.cmd','npx.cmd') {
        [IO.File]::WriteAllText((Join-Path $other $name),'@exit /b 1')
        if ((Get-VisualNodeTool $nodePath $name).Source -ne (Join-Path $other $name)) { throw 'fallback' }
        [IO.File]::WriteAllText((Join-Path $nodeDir $name),'@exit /b 0')
        if ((Get-VisualNodeTool $nodePath $name).Source -ne (Join-Path $nodeDir $name)) { throw 'pair' }
    } } finally { $env:PATH=$original }
}
if ($failed) {throw 'RISK_CHECK_FAILED'}
