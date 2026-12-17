param(
  [Parameter(Mandatory)][string]$Scratch,
  [switch]$ProvePackaged,
  [switch]$NativeClipboard,
  [ValidateSet('Late','Never','ClaimOnly','Stalled')][string]$Timing,
  [ValidateSet('Scheduler','WMI')][string]$AutomaticRoute,
  [ValidateSet(15700,122)][int]$CallerStatus = 15700,
  [switch]$NoClaudeMarker
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'Use Windows PowerShell 5.1.' }
$source = Join-Path $PSScriptRoot '..\scripts'
$env:USERPROFILE = $Scratch
foreach ($file in @('windows-public-update-handoff.ps1', 'windows-public-update-worker.ps1')) {
  [IO.File]::Copy((Join-Path $source $file), (Join-Path $Scratch $file))
}
$helper = Join-Path $Scratch 'invoke-public-npm-install.ps1'
[IO.File]::WriteAllText($helper, @'
param($Version,$Archive,$ExpectedSha256,$ManifestPath,[switch]$OutsidePackage,[switch]$Update,[switch]$ClaudeCode)
if (!$OutsidePackage -or !$Update -or !$ClaudeCode -or $Version -cne '0.4.40') { exit 1 }
[IO.File]::AppendAllText((Join-Path $env:USERPROFILE 'updates.txt'), "update`n")
Start-Sleep -Milliseconds 700
[Console]::WriteLine('Done. Your Brain is now on version 0.4.40 and passed its checks.')
[Console]::WriteLine('Please close Claude fully and open it again.')
exit 0
'@)
$handoff = Join-Path $Scratch 'windows-public-update-handoff.ps1'
$worker = Join-Path $Scratch 'windows-public-update-worker.ps1'
. $handoff

$env:CLAUDECODE = if ($NoClaudeMarker) { $null } else { '1' }
$env:CLAUDE_CODE_ENTRYPOINT = $null
function Get-BrainUpdatePackageIdentity([switch]$IncludeName) {
  @{ Status = $CallerStatus; Packaged = ($CallerStatus -eq 122) }
}
[Console]::WriteLine("session: $(Get-BrainUpdateClaudeSession)")

# Override package identity only in the disposable scripts. The worker still
# runs its real package checks and a Run worker uses its actual native identity.
if ($AutomaticRoute -or $ProvePackaged) {
  $ordinaryRung = if ($ProvePackaged) { '' } else { $AutomaticRoute }
  [IO.File]::AppendAllText($handoff, @"

`$readNativeBrainUpdatePackageIdentity = `${function:Get-BrainUpdatePackageIdentity}
function Get-BrainUpdatePackageIdentity {
  if (`$Route -eq 'Run') { return & `$readNativeBrainUpdatePackageIdentity }
  if (`$Route -eq '$ordinaryRung') { return @{ Status = 15700; Packaged = `$false } }
  return @{ Status = 122; Packaged = `$true }
}
"@)
}

function Set-Clipboard([string]$Value) {
  if ($NativeClipboard) { Microsoft.PowerShell.Management\Set-Clipboard -Value $Value }
  [IO.File]::WriteAllText((Join-Path $Scratch 'clipboard.txt'), $Value)
}
function Get-Clipboard([switch]$Raw) {
  if ($NativeClipboard) { return Microsoft.PowerShell.Management\Get-Clipboard -Raw }
  [IO.File]::ReadAllText((Join-Path $Scratch 'clipboard.txt'))
}

$scheduler = { throw 'Synthetic Scheduler refusal.' }
$wmi = { throw 'Synthetic WMI refusal.' }
if ($AutomaticRoute -or $ProvePackaged) {
  $scheduler = { param($request) & $worker -Request $request -Route Scheduler }
  $wmi = { param($request) & $worker -Request $request -Route WMI }
}
$release = @{ Version = '0.4.40'; Archive = (Join-Path $Scratch 'unused.tgz'); ExpectedSha256 = ('0' * 64) }
if ($Timing) {
  $timer = @{ Elapsed = [TimeSpan]::Zero }
  $scheduler = {
    param($request)
    $script:folder = [IO.Path]::GetDirectoryName($request)
    [Console]::WriteLine('dispatch reached')
  }
  function Start-Sleep([int]$Milliseconds) {
    $next = switch ($timer.Elapsed.TotalSeconds) {
      0 { 46 }
      46 {
        if ($Timing -ne 'Never') { [void](Claim-BrainUpdateStart (Join-Path $folder 'claimed')) }
        83
      }
      83 { 125 }
      125 {
        if ($Timing -eq 'ClaimOnly') { 28800; break }
        $script:held = Open-BrainUpdateLock (Join-Path (Split-Path $folder) 'worker.lock')
        Write-BrainUpdateReceipt (Join-Path $folder 'started.json') @{ route = 'Scheduler' }
        150
      }
      150 {
        if ($Milliseconds -ne 250) { throw 'The result loop was not reached.' }
        if ($Timing -eq 'Late') {
          [IO.File]::WriteAllText((Join-Path $folder 'stdout.txt'), 'worker completed')
          Write-BrainUpdateReceipt (Join-Path $folder 'result.json') @{ exit_code = 7 }
        }
        28800
      }
      default { throw 'Worker wait exceeded its deadline.' }
    }
    $timer.Elapsed = [TimeSpan]::FromSeconds($next)
    [Console]::WriteLine("poll reached $next")
  }
  try { $code = Invoke-BrainUpdateHandoff $helper $release $Scratch -Schedule $scheduler -Wmi $wmi -Clock $timer }
  finally { if ($held) { $held.Dispose() } }
  exit $code
}
exit (Invoke-BrainUpdateHandoff $helper $release $Scratch -Schedule $scheduler -Wmi $wmi)
