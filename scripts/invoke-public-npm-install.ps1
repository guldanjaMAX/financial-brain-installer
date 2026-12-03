[CmdletBinding(DefaultParameterSetName = 'Contract')]
param(
  [Parameter(Mandatory = $true, Position = 0, ParameterSetName = 'Contract')]
  [string]$ContractPath,
  [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
  [ValidatePattern('\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z')]
  [string]$Version,
  [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
  [string]$Archive,
  [Parameter(Mandatory = $true, ParameterSetName = 'Release')]
  [ValidatePattern('\A[0-9a-fA-F]{64}\z')]
  [string]$ExpectedSha256,
  [Parameter(ParameterSetName = 'Release')]
  [switch]$Update,
  [Parameter(ParameterSetName = 'Release')]
  [string]$ManifestPath,
  [switch]$OutsidePackage
)

$ErrorActionPreference = "Stop"

function Refuse-PublicNpmContract([string]$Code) {
  [Console]::Error.WriteLine("PUBLIC_NPM_REFUSED $Code")
  exit 1
}

function Refuse-PackagedShell([string]$Code) {
  [Console]::Error.WriteLine("Claude should use the approved page's Windows step, which uses the reviewed helper (support code PUBLIC_NPM_REFUSED $Code).")
  Refuse-PublicNpmContract $Code
}

function Get-FullFileArgument([string]$Path) {
  if (!$Path -or $Path -match '["\r\n]|[\\/]$') { Refuse-PublicNpmContract "path_contract" }
  return [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path))
}

function Get-WindowsPackageContext {
  try {
    if (-not ("FinancialBrainPackageContextNative" -as [type])) {
      Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;

public static class FinancialBrainPackageContextNative
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetCurrentPackageFullName(
        ref uint packageFullNameLength,
        StringBuilder packageFullName);
}
'@ -ErrorAction Stop | Out-Null
    }

    [uint32]$length = 0
    $status = [FinancialBrainPackageContextNative]::GetCurrentPackageFullName([ref]$length, $null)
    if ($status -eq 15700) {
      return [pscustomobject]@{ Known = $true; Packaged = $false; Code = $status }
    }
    if ($status -ne 122 -or $length -lt 1) {
      return [pscustomobject]@{ Known = $false; Packaged = $false; Code = $status }
    }

    $name = New-Object System.Text.StringBuilder -ArgumentList ([int]$length)
    $status = [FinancialBrainPackageContextNative]::GetCurrentPackageFullName([ref]$length, $name)
    if ($status -ne 0) {
      return [pscustomobject]@{ Known = $false; Packaged = $false; Code = $status }
    }
    return [pscustomobject]@{ Known = $true; Packaged = $true; Code = $status }
  } catch {
    return [pscustomobject]@{ Known = $false; Packaged = $false; Code = "native-check-failed" }
  }
}

# A packaged desktop app can virtualize LOCALAPPDATA without exposing that fact
# in the environment strings. Check the calling process through Windows before
# reading the install contract, and retain the path test as defense in depth.
$packageContext = Get-WindowsPackageContext
if (-not $packageContext.Known) {
  Refuse-PackagedShell "package_identity_unverified"
}
if ($env:APPDATA -match '([\\/]|^)Packages([\\/]|$)' -or
    $env:LOCALAPPDATA -match '([\\/]|^)Packages([\\/]|$)') {
  Refuse-PackagedShell "packaged_shell"
}

if ($ContractPath) { $ContractPath = Get-FullFileArgument $ContractPath }
if ($Archive) { $Archive = Get-FullFileArgument $Archive }
if ($ManifestPath) { $ManifestPath = Get-FullFileArgument $ManifestPath }

if ($packageContext.Packaged) {
  if ($OutsidePackage) { Refuse-PackagedShell "packaged_shell" }
  try {
    $powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    Add-Type -Path (Join-Path $PSScriptRoot 'windows-public-install-breakaway.cs')
    $childArgs = "`"$powershell`" -NoLogo -NoProfile -File `"$PSCommandPath`" -OutsidePackage"
    if ($ContractPath) { $childArgs += " -ContractPath `"$ContractPath`"" }
    else {
      $childArgs += " -Version $Version -Archive `"$Archive`" -ExpectedSha256 $ExpectedSha256"
      if ($Update) { $childArgs += " -Update" }
      if ($ManifestPath) { $childArgs += " -ManifestPath `"$ManifestPath`"" }
    }
    # Keep ordinary Windows profile/terminal, npm and proxy settings across the
    # handoff. Credential loaders and the desktop app environment stay behind.
    [string[]]$variables = @(
      'SystemRoot','WINDIR','SystemDrive','ProgramData','ProgramFiles','ProgramFiles(x86)','ProgramW6432',
      'USERPROFILE','USERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','TEMP','TMP',
      'Path','PATHEXT','ComSpec','PSExecutionPolicyPreference','PSModulePath','TERM','NO_COLOR',
      'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS' |
      ForEach-Object {
        $value = [Environment]::GetEnvironmentVariable($_)
        if ($null -ne $value) { "$_=$value" }
      }
    )
    $result = [FinancialBrainDesktopBreakaway]::Run($powershell, $childArgs, $variables)
  } catch {
    Refuse-PackagedShell "packaged_shell"
  }
  if ($result -eq -1) { Refuse-PackagedShell "packaged_shell" }
  exit $result
}

$release = $PSCmdlet.ParameterSetName -eq 'Release'
if ($release) {
  $local = [Environment]::GetFolderPath('LocalApplicationData')
  if (!$local -or !$env:LOCALAPPDATA -or [IO.Path]::GetFullPath($env:LOCALAPPDATA) -ine $local) {
    Refuse-PackagedShell "package_identity_unverified"
  }
  $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$npm -or !$node -or [IO.Path]::GetDirectoryName($npm.Path) -ine [IO.Path]::GetDirectoryName($node.Path)) {
    Refuse-PublicNpmContract "npm_path_mismatch"
  }
  $contract = [pscustomobject]@{
    schema = 1
    executable = 'npm.cmd'
    expected_command = $npm.Path
    arguments = @('install','--global','--ignore-scripts','--no-audit','--no-fund','--prefix',
      (Join-Path $local "FinancialBrain-v$Version"), $Archive)
  }
} else {
  try {
    $contract = [System.IO.File]::ReadAllText($ContractPath) | ConvertFrom-Json
  } catch {
    Refuse-PublicNpmContract "contract_unreadable"
  }
}

$propertyNames = @($contract.PSObject.Properties.Name | Sort-Object)
$expectedProperties = @("arguments", "executable", "expected_command", "schema")
if (($propertyNames -join "`n") -cne ($expectedProperties -join "`n")) {
  Refuse-PublicNpmContract "contract_shape"
}
if ($contract.schema -ne 1 -or $contract.executable -cne "npm.cmd") {
  Refuse-PublicNpmContract "contract_identity"
}

[string[]]$arguments = @($contract.arguments)
[string[]]$fixedArguments = @(
  "install",
  "--global",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
  "--prefix"
)
if ($arguments.Count -ne 8) {
  Refuse-PublicNpmContract "argument_count"
}
for ($index = 0; $index -lt $fixedArguments.Count; $index += 1) {
  if ($arguments[$index] -cne $fixedArguments[$index]) {
    Refuse-PublicNpmContract "argument_contract"
  }
}
foreach ($path in @($arguments[6], $arguments[7])) {
  if (-not [System.IO.Path]::IsPathRooted($path) -or $path -match '["%\^!&|<>()\r\n]') {
    Refuse-PublicNpmContract "path_contract"
  }
}
$prefix = [IO.Path]::GetFullPath($arguments[6])
if ($prefix -match '([\\/]|^)Packages([\\/]|$)') { Refuse-PackagedShell "packaged_shell" }
for ($directory = [IO.DirectoryInfo]::new($prefix); $directory; $directory = $directory.Parent) {
  if ($directory.Exists -and ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Refuse-PackagedShell "packaged_shell"
  }
}
if ((-not $release -and -not (Test-Path -LiteralPath $prefix -PathType Container)) -or
    -not (Test-Path -LiteralPath $arguments[7] -PathType Leaf)) {
  Refuse-PublicNpmContract "install_paths"
}

$commands = @(Get-Command -Name $contract.executable -CommandType Application -All -ErrorAction SilentlyContinue)
if ($commands.Count -lt 1) {
  Refuse-PublicNpmContract "npm_not_on_path"
}
try {
  $resolvedCommand = [System.IO.Path]::GetFullPath([string]$commands[0].Path)
  $expectedCommand = [System.IO.Path]::GetFullPath([string]$contract.expected_command)
} catch {
  Refuse-PublicNpmContract "npm_path_invalid"
}
if ($resolvedCommand -ine $expectedCommand) {
  Refuse-PublicNpmContract "npm_path_mismatch"
}

# Use the application just verified above. PowerShell's array splat preserves
# the prefix and archive as separate arguments to that batch shim.
$archiveHandle = $null
try {
  if ($release) {
    # Pin the checked archive across the install. The child can still read it.
    $archiveHandle = [IO.File]::Open($Archive, 'Open', 'Read', 'Read')
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try { $actual = [BitConverter]::ToString($sha256.ComputeHash($archiveHandle)).Replace('-', '') }
    finally { $sha256.Dispose() }
    if ($actual -ine $ExpectedSha256) { Refuse-PublicNpmContract "archive_digest" }
    [IO.Directory]::CreateDirectory($prefix) | Out-Null
  }
  & $resolvedCommand @arguments
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  if ($archiveHandle) { $archiveHandle.Dispose() }
}
if ($release) {
  $runtime = Join-Path $prefix 'node_modules\brain-installer'
  $brain = Join-Path $runtime 'brain.mjs'
  try {
    foreach ($entry in @($brain, (Join-Path $runtime 'operations\daily-refresh-run.mjs'))) {
      [IO.File]::OpenRead($entry).Dispose()
    }
  } catch {
    [Console]::Error.WriteLine("Financial Brain tools were not found at the installed path.")
    Refuse-PublicNpmContract "installed_tools_unreadable"
  }
  $installedVersion = & $node.Path $brain --version
  if ($LASTEXITCODE -ne 0 -or $installedVersion -cne $Version) { Refuse-PublicNpmContract "installed_version" }
  if ($Update) {
    $updateArgs = @('update')
    if ($ManifestPath) { $updateArgs += $ManifestPath }
    & $node.Path $brain @updateArgs
    exit $LASTEXITCODE
  }
  [Console]::WriteLine("Financial Brain $Version is installed and Windows can read its tools.")
}
