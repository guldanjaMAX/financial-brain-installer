# Offline readback of the frozen prepared TEST launcher. Never launches it.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Exe)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
$launcher=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($Exe))
$archive=[IO.Compression.ZipArchive]::new($launcher.GetManifestResourceStream('bundle.zip'),
    [IO.Compression.ZipArchiveMode]::Read)
try {
    if ($null -ne $archive.GetEntry('install-update-base.json')) { throw 'RECUT_HAS_UPDATE_PIN' }
    $stream=$archive.GetEntry('VisualHost.dll').Open()
    $bytes=[IO.MemoryStream]::new()
    try {
        $stream.CopyTo($bytes)
        $hostAssembly=[Reflection.Assembly]::Load($bytes.ToArray())
    } finally { $stream.Dispose(); $bytes.Dispose() }
    $session=$hostAssembly.GetType('EngineSession',$true)
    $method=$session.GetMethod('EnvironmentBlock',[Reflection.BindingFlags]'Static,NonPublic')
    $block=[string]$method.Invoke($null,@($null))
    if ($block.Split([char]0) -cnotcontains 'BRAIN_SETUP_RUN_DIRECTORY=0445') {
        throw 'RECUT_ENGINE_LAYOUT_MISSING'
    }
} finally { $archive.Dispose() }
Write-Output 'PASS frozen no-pin TEST host forwards the prepared client layout'
