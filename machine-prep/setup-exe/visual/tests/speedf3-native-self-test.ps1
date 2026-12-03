# Offline Windows PS 5.1; all process, npm, proxy and credential boundaries doubled.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Root,[Parameter(Mandatory=$true)][string]$Output)
Set-StrictMode -Version 2.0
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'POWERSHELL_51_REQUIRED' }
if (Test-Path -LiteralPath $Output) { throw 'OUTPUT_MUST_BE_FRESH' }
$Output=[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($Output)).FullName
$env:HOME=$Output; $env:USERPROFILE=$Output; $env:LOCALAPPDATA=$Output; $env:APPDATA=$Output
$env:BRAIN_NO_WRANGLER_LOGIN='1'; $env:BRAIN_SETUP_PROXY='direct'; $env:BRAIN_SETUP_SESSION=$null
$source=Join-Path ([IO.Path]::GetFullPath($Root)) 'source/setup-exe'
. (Join-Path $source 'engine/setup.ps1') -FunctionsOnly
. (Join-Path $source 'visual-bridge.ps1')
$script:checks=0; $script:control=0; $script:proxy=0; $script:nodeChecks=0; $script:keyring=0
function Check($Ok,[string]$Name) { if (-not $Ok) { throw $Name }; $script:checks++; Write-Host ('PASS '+$Name) }
function Assert-SetupControlLive { $script:control++; $null=$script:joined.Set() }
$env:BRAIN_SETUP_RUNTIME_JOIN='Local\FinancialBrainSetup-Runtime-fixture-'+[Guid]::NewGuid().ToString('N')
$script:joined=[Threading.EventWaitHandle]::new($true,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_RUNTIME_JOIN)
$ready=[Threading.EventWaitHandle]::new($true,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_RUNTIME_JOIN+'-ready')
$stop=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_RUNTIME_JOIN+'-stop')
$node=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$env:BRAIN_SETUP_RUNTIME_JOIN+'-node')
try {
    Check ((Join-VisualRuntimePreparation) -and -not $stop.WaitOne(0)) 'completed helper is reused without cancellation'
    $null=$ready.Reset()
    Check (-not (Join-VisualRuntimePreparation)) 'failed completed helper requests serial fallback'
    $null=$script:joined.Reset()
    Check ((-not (Join-VisualRuntimePreparation)) -and $stop.WaitOne(0) -and $script:control -eq 1 -and $script:joined.WaitOne(0)) 'unfinished helper is stopped and joined before fallback'
    Signal-VisualRuntimeNodeReady
    Check ($node.WaitOne(0)) 'real Node handoff signals the waiting helper'
    # No native executable is called. Typed dispatch still uses the real wrapper.
    Add-Type -TypeDefinition @'
public static class SetupClaudeProcess {
    public static int Calls;
    public static bool Result = true;
    public static bool WarmWranglerCache(string npx, int timeout) {
        if (npx != "fixture-npx" || timeout != 540000) throw new System.Exception("PIN_DISPATCH");
        Calls++; return Result;
    }
}
'@
    function Enter-VisualRuntimeMutex { $m=[Threading.Mutex]::new(); $null=$m.WaitOne(); return $m }
    function Import-VisualClaudeProcess { }
    function Write-VisualWorkEvent { }
    function Get-Command { param($Name,$CommandType,$ErrorAction) [pscustomobject]@{Source='fixture-npx'} }
    Initialize-VisualWranglerCache
    Check ([SetupClaudeProcess]::Calls -eq 1) 'failed helper reaches original serial Wrangler fetch'
    $null=$ready.Set()
    Initialize-VisualWranglerCache
    Check ([SetupClaudeProcess]::Calls -eq 1) 'ready helper skips only the serial warmup'
    function Refresh-Path { }
    function Get-NodeState { $script:nodeChecks++; @{Ready=$true} }
    function Initialize-SetupProxy { $script:proxy++ }
    function Assert-SetupProxyNode { $script:proxy++ }
    function Initialize-VisualWranglerKeyring { $script:keyring++ }
    Invoke-VisualRuntimePreparation
    Check ($script:nodeChecks -eq 1 -and $script:proxy -eq 2 -and $script:keyring -eq 1 -and [SetupClaudeProcess]::Calls -eq 2) 'worker reaches proxy checks and both original fetch paths'
    [SetupClaudeProcess]::Result=$false; $caught=$false
    try { Invoke-VisualRuntimePreparation } catch { $caught=$_.Exception.Message -ceq 'RUNTIME_WARM_FAILED' }
    Check ($caught -and [SetupClaudeProcess]::Calls -eq 3 -and $script:keyring -eq 1) 'failed Wrangler fetch cannot publish runtime ready'
} finally {
    foreach ($handle in @($script:joined,$ready,$stop,$node)) { $handle.Dispose() }
    $env:BRAIN_SETUP_RUNTIME_JOIN=$null
}
Write-Host ('SUMMARY '+$script:checks+'/'+$script:checks+' native bridge decisions; Windows owned-job lifecycle still requires host proof')
