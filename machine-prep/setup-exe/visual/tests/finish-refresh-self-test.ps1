# Offline Windows PowerShell 5.1. No browser, endpoint, credential helper or real CLI.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Output,
    [string]$Root=(Split-Path $PSScriptRoot -Parent),
    [string]$Kit=(Join-Path $PSScriptRoot 'fixtures/engine'))
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'fixtures/native-source-block.ps1')
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
$Output=[IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'FINISH_REFRESH_OUTPUT_MUST_BE_FRESH' }
$null=New-Item -ItemType Directory -Path $Output
$env:HOME=Join-Path $Output 'home';$env:USERPROFILE=$env:HOME
$env:LOCALAPPDATA=Join-Path $Output 'local';$env:BRAIN_NO_WRANGLER_LOGIN='1'
$null=New-Item -ItemType Directory -Path $env:HOME
$null=New-Item -ItemType Directory -Path $env:LOCALAPPDATA
$broker=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/SetupBroker.cs'))
$hostSource=[IO.File]::ReadAllText((Join-Path $Root 'source/setup-exe/VisualHost.cs'))
function Between([string]$Text,[string]$From,[string]$To) {
    $a=$Text.IndexOf($From);$b=$Text.IndexOf($To,$a+1)
    if ($a -lt 0 -or $b -le $a) { throw 'FINISH_REFRESH_SOURCE_MISSING' }
    return $Text.Substring($a,$b-$a)
}
$native=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'fixtures/finish-refresh-native.cs'))
$native=$native.Replace('/* CONTROL_JSON */',(Get-NativeSourceBlock $broker 'internal static class ControlJson'))
$native=$native.Replace('/* PROJECT_JOURNEY */',(Get-NativeSourceBlock $broker '    private void ProjectJourney('))
$native=$native.Replace('/* STOP_CHECKS */',(Get-NativeSourceBlock $hostSource '    private bool RequestFinishCheckStop('))
$native=$native.Replace('/* CAN_RECONNECT */',(Get-NativeSourceBlock $hostSource '    private bool CanReconnect('))
$native=$native.Replace('/* REOPEN_CONNECTION */',(Get-NativeSourceBlock $hostSource '    private async Task ReopenConnection('))
Add-Type -TypeDefinition $native
$brokerChecks=[FinishRefreshNativeProbe]::RunBroker()
$stopChecks=[FinishStopNativeProbe]::Run($Output)
if ($brokerChecks -ne 13 -or $stopChecks -ne 5) { throw 'FINISH_REFRESH_NATIVE_COUNT' }
[FinishStopNativeProbe]::CheckRefreshDuringOwnedPrompt($Output)
Write-Host 'PASS a Finish refresh denied by an active answer prompt returns without waiting for the engine'

# Execute the actual kit follow-up adapter with an inert product boundary.
$source=[IO.File]::ReadAllText((Join-Path $Kit 'steps.ps1'))
Invoke-Expression (Between $source 'function Invoke-SetupFinishChecks(' 'function Invoke-FinishedSetupFlow(')
$script:Reached=New-Object 'System.Collections.Generic.List[string]'
$script:ProductCalls=0;$script:ActualInput=$null
function Get-SetupField($Value,[string]$Name) { if ($Value.ContainsKey($Name)) { return $Value[$Name] };return $null }
function Invoke-InstallerKitOperation([string]$Operation,$InputData) {
    if ($Operation -cne 'finish-checks') { throw 'UNEXPECTED_PRODUCT_OPERATION' }
    $script:ProductCalls++;$script:ActualInput=$InputData
}
$identity=@{accountId=('a'*32);manifestIdentity=('b'*64)}
Invoke-SetupFinishChecks @{status='verified'} $identity
if ($script:ProductCalls -ne 0 -or $script:Reached.Count -ne 0) { throw 'FINISH_REFRESH_UNNEEDED_CHECK' }
$check=@{operation=('2'*32);files='loading';connection='verified';answerReceipt=$null;fileScope=$null}
Invoke-SetupFinishChecks @{finishCheck=$check} $identity
if ($script:ProductCalls -ne 1 -or $script:Reached.Count -ne 1 -or $script:Reached[0] -cne 'finish-checks' -or
    $script:ActualInput.identity -ne $identity -or $script:ActualInput.finishCheck -ne $check) { throw 'FINISH_REFRESH_KIT_BINDING' }
$pins=Get-Content -LiteralPath (Join-Path $Root 'source/setup-exe/engine-hooks.json') -Raw | ConvertFrom-Json
if ((Get-FileHash -LiteralPath (Join-Path $Kit 'steps.ps1') -Algorithm SHA256).Hash.ToLowerInvariant() -cne
    $pins.files.'steps.ps1'.sha256) { throw 'FINISH_REFRESH_KIT_PIN' }
Write-Host ('SUMMARY 21/21 offline decisions; broker 13, stop 5, kit/pin 3; no external process')
