# Launch the checked visual entry with the production ConPTY and broker.
# Supply the published, pinned kit ZIP locally. The engine verifies its usual pins.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Bundle,
    [Parameter(Mandatory=$true)][string]$KitZip,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Root
)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
# Keep the existing offline fixture independent of this PC's proxy/PAC settings.
$env:BRAIN_SETUP_PROXY='direct'
if (-not $Root) { $Root=Split-Path $PSScriptRoot -Parent }
. (Join-Path $Root 'ci/child-process.ps1')
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'ENGINE_STARTUP_OUTPUT_MUST_BE_FRESH' }
$Bundle=(Resolve-Path -LiteralPath $Bundle).Path
$KitZip=(Resolve-Path -LiteralPath $KitZip).Path
$Output=(New-Item -ItemType Directory -Path $Output).FullName
$run=Join-Path $Output 'bundle'
Copy-Item -LiteralPath $Bundle -Destination $run -Recurse
if (Test-Path -LiteralPath (Join-Path $run 'events.jsonl')) { throw 'ENGINE_STARTUP_BUNDLE_HAS_PROGRESS' }
$source=Join-Path $Root 'source/setup-exe'
$compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$testExe=Join-Path $Output 'EngineStartupTest.exe'
$files=@('SetupOnboarding.cs','SetupBroker.cs','ConPtyEngine.cs','ProviderSurface.cs') | ForEach-Object { Join-Path $source $_ }
& $compiler /nologo /platform:x64 ('/out:'+$testExe) /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll @files (Join-Path $PSScriptRoot 'fixtures/engine-startup-host.cs')
if ($LASTEXITCODE -ne 0) { throw 'ENGINE_STARTUP_HOST_COMPILE' }
$toolDir=(New-Item -ItemType Directory -Path (Join-Path $Output 'tools')).FullName
$tool=Join-Path $toolDir 'node.exe'
& $compiler /nologo /platform:x64 ('/out:'+$tool) (Join-Path $PSScriptRoot 'fixtures/engine-startup-tool.cs')
if ($LASTEXITCODE -ne 0) { throw 'ENGINE_STARTUP_TOOL_COMPILE' }
Copy-Item -LiteralPath $tool -Destination (Join-Path $toolDir 'git.exe')
foreach ($name in @('USERPROFILE','HOME','LOCALAPPDATA','APPDATA','TEMP','TMP')) {
    $dir=(New-Item -ItemType Directory -Path (Join-Path $Output $name)).FullName
    [Environment]::SetEnvironmentVariable($name,$dir,'Process')
}
$claudeDir=(New-Item -ItemType Directory -Path (Join-Path $env:USERPROFILE '.local/bin') -Force).FullName
Copy-Item -LiteralPath $tool -Destination (Join-Path $claudeDir 'claude.exe')
$gitDir=(New-Item -ItemType Directory -Path (Join-Path $env:LOCALAPPDATA 'Programs/Git/cmd') -Force).FullName
Copy-Item -LiteralPath (Join-Path $toolDir 'git.exe') -Destination $gitDir

# Test-only hooks replace external downloads, PATH discovery and local WMI reads.
# The two entry scripts, platform guard, checked ZIP handoff and control functions run normally.
$planPath=Join-Path $run 'engine-hooks.json'
$plan=Get-Content -LiteralPath $planPath -Raw -Encoding UTF8 | ConvertFrom-Json
function Add-FixtureHook([string]$File,[string]$Id,[string]$Kind,[string]$Anchor,[string]$Code) {
    $plan.files.PSObject.Properties[$File].Value.hooks+=@{id=$Id;kind=$Kind;anchor=$Anchor;code=$Code;count=1}
}
Add-FixtureHook 'setup.ps1' 'fixture-path' 'forward' '    $env:Path=($parts | Where-Object { $_ }) -join '';''' '    $env:Path=$env:BRAIN_SETUP_TEST_TOOLS+'';''+[Environment]::SystemDirectory'
Add-FixtureHook 'setup.ps1' 'fixture-download' 'forward' '    Save-Https $Url $Destination $Hosts' '    if ($Url -cne $script:BundleUrl) { throw ''STARTUP_EXTERNAL_DOWNLOAD'' }; Copy-Item -LiteralPath $env:BRAIN_SETUP_TEST_KIT -Destination $Destination'
Add-FixtureHook 'setup.ps1' 'fixture-no-claude-install' 'after' 'function Install-Claude {' '    throw ''STARTUP_EXTERNAL_INSTALL'''
Add-FixtureHook 'start.ps1' 'fixture-windows' 'forward' '    $os = Get-CimInstance -ClassName Win32_OperatingSystem' '    $os = [pscustomobject]@{Version=[Environment]::OSVersion.Version.ToString()}'
Add-FixtureHook 'start.ps1' 'fixture-processor' 'forward' '    $processors = @(Get-CimInstance -ClassName Win32_Processor)' '    $processors = @([pscustomobject]@{Architecture=9})'
$plan | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $planPath -Encoding UTF8

$stdout=Join-Path $Output 'stdout.txt'
$stderr=Join-Path $Output 'stderr.txt'
$arguments=(@($run,$KitZip,$toolDir) | ForEach-Object { '"'+$_+'"' }) -join ' '
$code=Invoke-CiChild $testExe $arguments 100000 $stdout $stderr
Get-Content -LiteralPath $stdout
if ($code -ne 0) { Get-Content -LiteralPath $stderr; throw 'REAL_ENGINE_STARTUP_FAILED' }
