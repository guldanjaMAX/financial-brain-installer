[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Request,
  [Parameter(Mandatory)][ValidateSet('Scheduler','WMI','Run')][string]$Route
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-public-update-handoff.ps1')
$run = [IO.Path]::GetDirectoryName($Request)
$id = [IO.Path]::GetFileName($run)
$root = [IO.Path]::GetDirectoryName($run)
$task = "FinancialBrain-Update-$id"
$spec = [IO.File]::ReadAllText($Request) | ConvertFrom-Json
if ($id -cnotmatch '^[a-f0-9]{32}$' -or $Request -ine (Join-Path $run 'request.json') -or
    $root -ine (Join-Path $spec.environment.USERPROFILE '.brain\update') -or
    $spec.sid -cne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }

# Prove package identity before claiming the run. A packaged launcher may
# report success to its caller but cannot own the update or its receipts.
$identity = Get-BrainUpdatePackageIdentity
if ($identity.Status -ne 15700) {
  if ($identity.Packaged) {
    if ($Route -eq 'Scheduler') {
      try { Remove-BrainUpdateTask (Get-BrainUpdateTaskFolder) $task (Get-BrainUpdateCommand $Request $Route) } catch { }
    }
    [IO.File]::WriteAllText((Join-Path $run "$Route.packaged"), '')
  }
  if ($Route -eq 'Run') { throw 'Run did not start an ordinary Windows process.' }
  exit 1
}

$claim = Join-Path $run 'claimed'
if ($Route -eq 'Run') {
  if (![IO.File]::Exists($claim)) { exit 1 }
  $claim = Join-Path $run 'run-entered'
}
if (!(Claim-BrainUpdateStart $claim)) { exit 1 }

$lock = $child = $output = $errors = $null
$updateExit = 1
try {
  $lock = Open-BrainUpdateLock (Join-Path $root 'worker.lock')
  if (!$lock) { throw 'update_busy' }
  if ([Diagnostics.Process]::GetCurrentProcess().SessionId -ne $spec.session) { throw 'detached_session_unverified' }

  # The helper is the same reviewed file that dispatched the request.
  if ($spec.helper -ine (Join-Path $PSScriptRoot 'invoke-public-npm-install.ps1') -or
      $spec.release.Version -cnotmatch '^\d+\.\d+\.\d+$' -or $spec.release.ExpectedSha256 -cnotmatch '^[a-fA-F0-9]{64}$') {
    throw 'detached_request_unverified'
  }
  $arguments = @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
    '-File', $spec.helper, '-OutsidePackage','-Update','-ClaudeCode',
    '-Version', $spec.release.Version, '-Archive', $spec.release.Archive, '-ExpectedSha256', $spec.release.ExpectedSha256)
  if ($spec.release.ManifestPath) { $arguments += @('-ManifestPath', $spec.release.ManifestPath) }
  if ($arguments | Where-Object { $_ -match '["\r\n]|[\\/]$' }) { throw 'detached_request_unverified' }
  $start = [Diagnostics.ProcessStartInfo]::new((Get-BrainUpdateCommand $Request $Route).File)
  $start.Arguments = ($arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $start.WorkingDirectory = $run
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.RedirectStandardInput = $true
  $saved = @{}
  foreach ($key in @('SystemRoot','WINDIR','SystemDrive','ProgramData','ProgramFiles','ProgramFiles(x86)',
      'ProgramW6432','USERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH','PATHEXT','ComSpec','OS',
      'PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','PSModulePath')) {
    $value = [Environment]::GetEnvironmentVariable($key)
    if ($null -ne $value) { $saved[$key] = $value }
  }
  foreach ($key in @('USERPROFILE','HOME','APPDATA','LOCALAPPDATA','TEMP','TMP','Path','CLAUDE_CONFIG_DIR',
      'BRAIN_NO_WRANGLER_LOGIN','NPM_CONFIG_OFFLINE','NPM_CONFIG_CACHE')) {
    if ($null -ne $spec.environment.$key) { $saved[$key] = $spec.environment.$key }
  }
  $start.EnvironmentVariables.Clear()
  foreach ($key in $saved.Keys) { $start.EnvironmentVariables[$key] = $saved[$key] }
  # The launcher tails these files during long pauses. Keep short lines visible
  # as they arrive instead of buffering up to 4 KB until the worker exits.
  $output = [IO.FileStream]::new((Join-Path $run 'stdout.txt'), 'CreateNew', 'Write', 'Read', 1)
  $errors = [IO.FileStream]::new((Join-Path $run 'stderr.txt'), 'CreateNew', 'Write', 'Read', 1)
  $child = [Diagnostics.Process]::Start($start)
  $child.StandardInput.Close()
  $stdout = $child.StandardOutput.BaseStream.CopyToAsync($output)
  $stderr = $child.StandardError.BaseStream.CopyToAsync($errors)
  Write-BrainUpdateReceipt (Join-Path $run 'started.json') @{
    route = $Route; worker_pid = $PID; child_pid = $child.Id; session = $spec.session
  }
  $child.WaitForExit()
  [Threading.Tasks.Task]::WaitAll(@($stdout, $stderr))
  $updateExit = $child.ExitCode
} catch {
  $code = if ($_.Exception.Message -in @('update_busy','detached_session_unverified','detached_request_unverified')) {
    $_.Exception.Message
  } else { 'detached_worker_failed' }
  if ($errors) {
    $bytes = [Text.Encoding]::UTF8.GetBytes("PUBLIC_NPM_REFUSED $code`r`n")
    $errors.Write($bytes, 0, $bytes.Length)
  } else { [IO.File]::WriteAllText((Join-Path $run 'stderr.txt'), "PUBLIC_NPM_REFUSED $code`r`n") }
} finally {
  if ($child) { $child.Dispose() }
  if ($output) { $output.Dispose() }
  if ($errors) { $errors.Dispose() }
  if ($Route -eq 'Scheduler') {
    try { Remove-BrainUpdateTask (Get-BrainUpdateTaskFolder) $task (Get-BrainUpdateCommand $Request Scheduler) } catch { }
  }
  try { Write-BrainUpdateReceipt (Join-Path $run 'result.json') @{ exit_code = $updateExit; route = $Route } }
  finally { if ($lock) { $lock.Dispose() } }
}
exit $updateExit
