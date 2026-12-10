# Offline Windows test of the actual visual entrypoint with local engine stubs.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
      [Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
if (Test-Path -LiteralPath $Output) { throw 'FRESH_OUTPUT_REQUIRED' }
$rootDir=[IO.Directory]::CreateDirectory($Output).FullName
$engine=[IO.Directory]::CreateDirectory((Join-Path $rootDir 'engine')).FullName
$source=Join-Path $Root 'source/setup-exe'
Copy-Item -LiteralPath (Join-Path $source 'setup.ps1') -Destination $rootDir
@'
param([switch]$FunctionsOnly)
$script:BundleSha256=''
$script:RuntimePackageFilename='synthetic.tgz'
function Assert-Platform {}
function Assert-SetupPins {}
function Refresh-Path {}
function Show-VisualStop {}
function Write-StopNote {}
if (-not $FunctionsOnly) { throw 'NUMBERED_FLOW_UNEXPECTED' }
'@ | Set-Content -LiteralPath (Join-Path $engine 'setup.ps1') -Encoding ASCII
@'
function Assert-SetupControlLive {}
function Close-SetupControl {}
function Initialize-SetupProxy {}
function Assert-PlainPath {}
function Get-VisualEngineScript($path) { return $path }
function Write-SetupStatus {}
'@ | Set-Content -LiteralPath (Join-Path $rootDir 'visual-bridge.ps1') -Encoding ASCII
@'
function Write-VisualDiagnosticStage {}
function Write-VisualEngineFailure($err) { [Console]::Error.WriteLine($err.ToString()) }
'@ | Set-Content -LiteralPath (Join-Path $rootDir 'engine-observer.ps1') -Encoding ASCII
@'
$script:SetupBasePin=if($env:LAYOUT_TEST_PIN) { @{runDirectory=$env:LAYOUT_TEST_PIN} } else { $null }
function Invoke-SetupUpdateBridge {}
'@ | Set-Content -LiteralPath (Join-Path $rootDir 'install-update-bridge.ps1') -Encoding ASCII
$env:LOCALAPPDATA=$rootDir
$env:BRAIN_SETUP_SESSION='synthetic-layout-test'
$kit=[IO.Directory]::CreateDirectory((Join-Path $rootDir 'FinancialBrain/kit-')).FullName
@'
param([switch]$StepsFunctionsOnly)
function Assert-LocalPath($path) {
    if ($path -cne (Join-Path $env:LOCALAPPDATA ('FinancialBrainClient\'+$env:LAYOUT_TEST_EXPECTED))) {
        throw 'WRONG_FINISHED_LAYOUT'
    }
    return $path
}
function Test-ClientFiles($path,[switch]$AllowRunFiles) {}
function Assert-SetupRuntimeArchive($path) {}
function Test-ExpandedPackage($tar,$archive,$path) {}
function Invoke-FinishedSetupFlow([switch]$ConnectClaude,[switch]$ConnectGoogle,[switch]$OpenBrain,[switch]$RepairDaily) {
    if ($ConnectClaude -ne ($env:BRAIN_SETUP_RECONNECT -ceq 'claude')) { throw 'WRONG_FINISHED_ACTION' }
    [Console]::WriteLine('FINISHED_LAYOUT_REACHED')
}
'@ | Set-Content -LiteralPath (Join-Path $kit 'steps.ps1') -Encoding ASCII
foreach ($layout in @('0436','0445')) {
    $run=[IO.Directory]::CreateDirectory((Join-Path $rootDir "FinancialBrainClient/$layout")).FullName
    [IO.File]::WriteAllText((Join-Path $run 'SETUP-FINISHED.json'),'{}')
}
$cases=@(
    @{Layout='0445';Pin='';Mode='claude';Expected='0445'},
    @{Layout='0445';Pin='';Mode='';Expected='0445'},
    @{Layout='';Pin='';Mode='refresh';Expected='0436'},
    @{Layout='0445';Pin='0436';Mode='';Expected='0436'}
)
foreach ($case in $cases) {
    $env:BRAIN_SETUP_RUN_DIRECTORY=$case.Layout
    $env:BRAIN_SETUP_RECONNECT=$case.Mode
    $env:LAYOUT_TEST_PIN=$case.Pin
    $env:LAYOUT_TEST_EXPECTED=$case.Expected
    $result=& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $rootDir 'setup.ps1')
    if ($LASTEXITCODE -or $result -cnotcontains 'FINISHED_LAYOUT_REACHED') {
        throw "FINISHED_LAYOUT_NOT_REACHED ($($case.Layout) / $($case.Mode))"
    }
}
Write-Output 'PASS prepared reconnect and resume, legacy refresh, and explicit pin precedence'
