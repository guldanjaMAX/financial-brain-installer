param(
  [Parameter(Mandatory)][string]$Scratch,
  [switch]$RefuseScheduler,
  [Alias('RequireClaudePackage')][switch]$RequireClaudeSession,
  [switch]$KeepNativeMarker
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'Use Windows PowerShell 5.1.' }
$source = Join-Path $PSScriptRoot '..\scripts'
if ($RequireClaudeSession) {
  . (Join-Path $source 'windows-public-update-handoff.ps1')
  [Console]::WriteLine("session: $(Get-BrainUpdateClaudeSession)")
}
$Scratch = [IO.Path]::GetFullPath($Scratch)
if ([IO.Directory]::Exists($Scratch)) { throw 'Use a fresh scratch directory.' }
[void][IO.Directory]::CreateDirectory($Scratch)
if ($KeepNativeMarker) {
  $nonce = [Guid]::NewGuid().ToString('N')
  $local = [Environment]::GetFolderPath('LocalApplicationData')
  $marker = Join-Path $local "FinancialBrain-probe-$nonce.txt"
  [IO.File]::WriteAllText((Join-Path $Scratch 'probe-marker-request.json'),
    (@{ nonce = $nonce; path = $marker } | ConvertTo-Json -Compress))
}
foreach ($file in @('windows-public-update-handoff.ps1','windows-public-update-worker.ps1')) {
  [IO.File]::Copy((Join-Path $source $file), (Join-Path $Scratch $file))
}
$helper = Join-Path $Scratch 'invoke-public-npm-install.ps1'
[IO.File]::WriteAllText($helper, @'
param($Version,$Archive,$ExpectedSha256,$ManifestPath,[switch]$OutsidePackage,[switch]$Update,[switch]$ClaudeCode)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class BrainTestContext {
  [DllImport("kernel32.dll")]
  public static extern int GetCurrentPackageFullName(ref uint length, IntPtr name);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  public static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder name, uint size, uint flags);
}
"@
[uint32]$length = 0
$identity = [BrainTestContext]::GetCurrentPackageFullName([ref]$length, [IntPtr]::Zero)
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$OutsidePackage -or !$Update -or !$ClaudeCode -or $identity -ne 15700 -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    $env:BRAIN_NO_WRANGLER_LOGIN -ne '1' -or $env:BRAIN_TEST_SECRET) { exit 1 }
[Console]::WriteLine("package_status=$identity edition=$Version")
$markerName = Join-Path $env:USERPROFILE 'probe-marker-request.json'
if ([IO.File]::Exists($markerName)) {
  $request = [IO.File]::ReadAllText($markerName) | ConvertFrom-Json
  $nonce = $request.nonce
  $path = $request.path
  if ($nonce -cnotmatch '^[a-f0-9]{32}$' -or ![IO.Path]::IsPathRooted($path) -or
      [IO.Path]::GetFileName($path) -cne "FinancialBrain-probe-$nonce.txt") {
    throw 'Invalid disposable marker identity.'
  }
  $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'Read')
  try {
    $buffer = [Text.StringBuilder]::new(32768)
    $size = [BrainTestContext]::GetFinalPathNameByHandle($stream.SafeFileHandle, $buffer, $buffer.Capacity, 0)
    $physical = $buffer.ToString()
    if (!$size -or $size -ge $buffer.Capacity -or $physical -ine ('\\?\' + $path)) {
      throw 'Marker did not open in ordinary LocalAppData.'
    }
    $bytes = [Text.Encoding]::ASCII.GetBytes($nonce)
    $stream.Write($bytes, 0, $bytes.Length)
  } finally { $stream.Dispose() }
  $receipt = @{ nonce = $nonce; requested = $path; physical = $physical.Substring(4) }
  [IO.File]::WriteAllText((Join-Path $env:USERPROFILE 'native-marker.json'), ($receipt | ConvertTo-Json -Compress))
}
Start-Sleep -Milliseconds 500
exit 0
'@)
. (Join-Path $Scratch 'windows-public-update-handoff.ps1')
# Explorer resolves the Run command from the signed-in user's real profile.
# This probe gives its worker a scratch profile and cannot use that command.
function Start-BrainUpdateRun {
  [Console]::Error.WriteLine('The scratch probe could not reach an ordinary Windows worker through Task Scheduler or WMI.')
  throw 'Windows Run requires the real user profile.'
}
$env:USERPROFILE = $Scratch
$env:HOME = $env:USERPROFILE
$env:LOCALAPPDATA = Join-Path $Scratch 'AppData\Local'
$env:APPDATA = Join-Path $Scratch 'AppData\Roaming'
$env:BRAIN_NO_WRANGLER_LOGIN = '1'
$env:BRAIN_TEST_SECRET = 'synthetic-do-not-inherit'
$packageVersion = (Get-Content (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json).version
$release = @{ Version = $packageVersion; Archive = (Join-Path $Scratch 'fake archive.tgz'); ExpectedSha256 = ('0' * 64) }
$options = @{ Helper = $helper; Release = $release; ClaudeDirectory = $Scratch }
if ($RefuseScheduler) { $options.Schedule = { throw [UnauthorizedAccessException]::new('Synthetic registration refusal') } }
$root = Join-Path $Scratch '.brain\update'
[void][IO.Directory]::CreateDirectory($root)
$lock = Open-BrainUpdateLock (Join-Path $root 'worker.lock')
try {
  if ((Invoke-BrainUpdateHandoff @options) -ne 1) { throw 'An active worker did not refuse the second launch.' }
} finally { $lock.Dispose() }
if ((Invoke-BrainUpdateHandoff @options) -ne 0) { throw 'The service worker did not finish.' }
$run = @(Get-ChildItem -LiteralPath $root -Directory)
if ($run.Count -ne 1) { throw 'The busy attempt started its own request.' }
$result = [IO.File]::ReadAllText((Join-Path $run[0].FullName 'result.json')) | ConvertFrom-Json
$started = [IO.File]::ReadAllText((Join-Path $run[0].FullName 'started.json')) | ConvertFrom-Json
$allowed = if ($RefuseScheduler) { @('WMI') } else { @('Scheduler','WMI') }
if ($result.route -cnotin $allowed -or $started.route -cne $result.route -or $result.exit_code -ne 0 -or
    $started.session -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {
  throw 'The dispatch route or interactive session changed.'
}
$tasks = @((Get-BrainUpdateTaskFolder).GetTasks(1) | Where-Object Name -eq "FinancialBrain-Update-$($run[0].Name)")
if ($tasks.Count) { throw 'The disposable update task is still registered.' }
[Console]::WriteLine("$($result.route) PASS. Package identity 15700. Least privilege. Busy refusal. Task inventory empty.")
