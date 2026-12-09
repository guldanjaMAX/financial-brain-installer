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
  [switch]$StageOnly,
  [Parameter(ParameterSetName = 'Release')]
  [string]$ManifestPath,
  [switch]$OutsidePackage,
  [switch]$ClaudeCode
)

$ErrorActionPreference = "Stop"
$claudeFamily = 'Claude_pzs8sxrjxfjjc'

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

function Get-PhysicalFilePath([IO.FileStream]$Stream) {
  $buffer = New-Object Text.StringBuilder 32768
  $count = [FinancialBrainPackageContextNative]::GetFinalPathNameByHandle($Stream.SafeFileHandle, $buffer, $buffer.Capacity, 0)
  if (!$count -or $count -ge $buffer.Capacity) { throw 'The physical path could not be verified.' }
  return $buffer.ToString()
}

function Confirm-PhysicalFile([IO.FileStream]$Stream, [string]$Path) {
  $expected = '\\?\' + $Path
  if ($Path.StartsWith('\\')) { $expected = '\\?\UNC\' + $Path.Substring(2) }
  if ((Get-PhysicalFilePath $Stream) -ine $expected) { Refuse-PublicNpmContract 'redirected_tools' }
}

function Resolve-ClaudeCodeConfigDirectory {
  # See the same file as the packaged caller, even when a profile override
  # names a logical Roaming path with a package-private copy.
  $root = $env:CLAUDE_CONFIG_DIR
  if (!$root) { $root = $env:HOME }
  if (!$root) { $root = $env:USERPROFILE }
  try {
    $logical = [IO.Path]::GetFullPath((Join-Path $root '.claude.json'))
    if ([IO.File]::GetAttributes($logical) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked config file.' }
    $file = [IO.File]::OpenRead($logical)
    try { $physical = Get-PhysicalFilePath $file }
    finally { $file.Dispose() }
    if ($physical.StartsWith('\\?\UNC\')) { $physical = '\\' + $physical.Substring(8) }
    elseif ($physical.StartsWith('\\?\')) { $physical = $physical.Substring(4) }
    else { throw 'Unknown physical path.' }
    $allowed = @($logical)
    $cache = Join-Path $env:LOCALAPPDATA "Packages\$claudeFamily\LocalCache"
    foreach ($view in @(@{ root = $env:APPDATA; leaf = 'Roaming' }, @{ root = $env:LOCALAPPDATA; leaf = 'Local' })) {
      if (!$view.root) { continue }
      $rootPrefix = $view.root.TrimEnd('\') + '\'
      if ($logical.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $allowed += Join-Path (Join-Path $cache $view.leaf) ($logical.Substring($rootPrefix.Length))
      }
    }
    if ($allowed -inotcontains $physical) { throw 'Unexpected config path.' }
    return [IO.Path]::GetDirectoryName($physical)
  } catch {
    Refuse-PublicNpmContract 'claude_config_unverified'
  }
}

function Confirm-PhysicalToolsFolder([string]$Folder) {
  $probe = Join-Path $Folder ('.brain-location-' + [Guid]::NewGuid().ToString('N'))
  try {
    $stream = [IO.FileStream]::new($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
      [IO.FileShare]::Read, 4096, [IO.FileOptions]::DeleteOnClose)
    try { Confirm-PhysicalFile $stream $probe }
    finally { $stream.Dispose() }
  } catch {
    Refuse-PublicNpmContract 'tools_location_unverified'
  }
}

function Invoke-ReleaseNpm([string]$Node, [string]$NpmCli, [string[]]$InstallArguments) {
  $start = [Diagnostics.ProcessStartInfo]::new($Node)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.RedirectStandardInput = $true
  $start.Arguments = ((@($NpmCli) + $InstallArguments | ForEach-Object { '"' + $_ + '"' }) -join ' ')
  $npmProcess = [Diagnostics.Process]::Start($start)
  try {
    $npmProcess.StandardInput.Close()
    $stdout = $npmProcess.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $stderr = $npmProcess.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $npmProcess.WaitForExit()
    [Threading.Tasks.Task]::WaitAll(@($stdout, $stderr))
    return $npmProcess.ExitCode
  } finally { $npmProcess.Dispose() }
}

function Import-PublicInstallNativeType([string]$Source) {
  $temp = [IO.Path]::GetTempPath()
  if ($temp -cmatch '^[\x00-\x7f]+$') {
    Add-Type -TypeDefinition $Source -ErrorAction Stop
    return
  }

  # Windows PowerShell's CodeDOM response file can corrupt non-ASCII paths.
  # Pass the same source to the framework compiler as Unicode arguments.
  $compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
  $stem = Join-Path $temp ('financial-brain-native-' + [Guid]::NewGuid().ToString('N'))
  $sourceFile = "$stem.cs"
  $assemblyFile = "$stem.dll"
  $file = [IO.File]::Open($sourceFile, 'CreateNew', 'Write', 'None')
  try {
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes($Source)
      $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
    & $compiler /nologo /target:library "/out:$assemblyFile" $sourceFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The Windows native type could not be compiled.' }
    $null = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($assemblyFile))
  } finally {
    [IO.File]::Delete($sourceFile)
    [IO.File]::Delete($assemblyFile)
  }
}

function Get-WindowsPackageContext {
  try {
    if (-not ("FinancialBrainPackageContextNative" -as [type])) {
      Import-PublicInstallNativeType @'
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class FinancialBrainPackageContextNative
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetCurrentPackageFullName(
        ref uint packageFullNameLength,
        StringBuilder packageFullName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern uint GetFinalPathNameByHandle(
        SafeFileHandle file, StringBuilder path, uint capacity, uint flags);
}
'@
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
    return [pscustomobject]@{ Known = $true; Packaged = $true; Code = $status; Name = $name.ToString() }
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

$release = $PSCmdlet.ParameterSetName -eq 'Release'
if ($StageOnly -and $Update) { Refuse-PublicNpmContract 'argument_contract' }
if ($ClaudeCode -and (!$release -or !$Update)) { Refuse-PublicNpmContract 'argument_contract' }
if ($release -and $Update -and !$OutsidePackage -and
    ($ClaudeCode -or $packageContext.Name -like 'Claude_*_pzs8sxrjxfjjc')) {
  $configDirectory = Resolve-ClaudeCodeConfigDirectory
  . (Join-Path $PSScriptRoot 'windows-public-update-handoff.ps1')
  [Console]::WriteLine("I'm opening the Windows update connection. This should take a moment.")
  $pin = @{ Version = $Version; Archive = $Archive; ExpectedSha256 = $ExpectedSha256; ManifestPath = $ManifestPath }
  exit (Invoke-BrainUpdateHandoff $PSCommandPath $pin $configDirectory)
}
if ($OutsidePackage -and $ClaudeCode) {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
}

if ($packageContext.Packaged) {
  if ($OutsidePackage) { Refuse-PackagedShell "packaged_shell" }
  try {
    $powershell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    Import-PublicInstallNativeType ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-public-install-breakaway.cs')))
    $childArgs = "`"$powershell`" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File `"$PSCommandPath`" -OutsidePackage"
    if ($ContractPath) { $childArgs += " -ContractPath `"$ContractPath`"" }
    else {
      $childArgs += " -Version $Version -Archive `"$Archive`" -ExpectedSha256 $ExpectedSha256"
      if ($Update) { $childArgs += " -Update" }
      if ($StageOnly) { $childArgs += " -StageOnly" }
      if ($ManifestPath) { $childArgs += " -ManifestPath `"$ManifestPath`"" }
    }
    # Keep ordinary Windows profile/terminal, npm and proxy settings across the
    # handoff. Credential loaders and the desktop app environment stay behind.
    [string[]]$variables = @(
      'SystemRoot','WINDIR','SystemDrive','ProgramData','ProgramFiles','ProgramFiles(x86)','ProgramW6432',
      'USERPROFILE','HOME','USERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','TEMP','TMP',
      'CLAUDE_CONFIG_DIR','CODEX_HOME',
      'Path','PATHEXT','ComSpec','PSExecutionPolicyPreference','PSModulePath','TERM','NO_COLOR',
      'NPM_CONFIG_CACHE','NPM_CONFIG_OFFLINE',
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
  $npmCli = Join-Path ([IO.Path]::GetDirectoryName($node.Path)) 'node_modules\npm\bin\npm-cli.js'
  if (!(Test-Path -LiteralPath $npmCli -PathType Leaf)) { Refuse-PublicNpmContract "npm_path_mismatch" }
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

if (!$release) {
  Confirm-PhysicalToolsFolder $prefix
  & $resolvedCommand @arguments
  exit $LASTEXITCODE
}

# The install lock is per Windows profile. Windows releases the handle even
# when PowerShell is interrupted. Each npm attempt writes a unique stage.
$lockPath = Join-Path $local '.financial-brain-public-install.lock'
if ([IO.File]::Exists($lockPath)) {
  if ([IO.File]::GetAttributes($lockPath) -band [IO.FileAttributes]::ReparsePoint) {
    Refuse-PublicNpmContract 'tools_location_unverified'
  }
} else {
  Confirm-PhysicalToolsFolder $local
}
$installLock = $null
$archiveHandle = $null
try {
  try {
    $installLock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
  } catch [IO.IOException] {
    if (($_.Exception.GetBaseException().HResult -band 0xffff) -notin @(32, 33)) {
      Refuse-PublicNpmContract 'update_lock_unavailable'
    }
    [Console]::WriteLine("A Financial Brain update is already running. I'll let that one finish.")
    Refuse-PublicNpmContract 'update_in_progress'
  }
  Confirm-PhysicalFile $installLock $lockPath
  # Pin the checked archive across npm. The child can still read it.
  $archiveHandle = [IO.File]::Open($Archive, 'Open', 'Read', 'Read')
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha256.ComputeHash($archiveHandle)).Replace('-', '') }
  finally { $sha256.Dispose() }
  if ($actual -ine $ExpectedSha256) { Refuse-PublicNpmContract 'archive_digest' }

  # The Claude update checks for shadows at cutover, after its own bindings
  # are verified. Other install routes cannot authorize this recovery.
  $claudeCache = Join-Path $local "Packages\$claudeFamily\LocalCache\Local"
  if (!$ClaudeCode -and (Test-Path -LiteralPath (Join-Path $claudeCache "FinancialBrain-v$Version"))) {
    Refuse-PublicNpmContract 'redirected_tools'
  }

  $stamp = '.brain-package-sha256'
  if ([IO.Directory]::Exists($prefix)) {
    $saved = Join-Path $prefix $stamp
    if (!(Test-Path -LiteralPath $saved -PathType Leaf) -or [IO.File]::ReadAllText($saved) -cne $actual) {
      Refuse-PublicNpmContract 'existing_tools_unverified'
    }
    $candidate = $prefix
  } else {
    [Console]::WriteLine("I'm installing the verified Brain tools. This can take a few minutes.")
    $stageRoot = [Environment]::GetFolderPath('UserProfile')
    if (!$stageRoot -or [IO.Path]::GetPathRoot($stageRoot) -ine [IO.Path]::GetPathRoot($local) -or
        $stageRoot -match '["%\^!&|<>()\r\n]') { $stageRoot = $local }
    $candidate = Join-Path $stageRoot (".financial-brain-stage-$Version-" + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($candidate) | Out-Null
    Confirm-PhysicalToolsFolder $candidate
    $arguments[6] = $candidate
    $oldNpmConfig = $env:NPM_CONFIG_USERCONFIG
    $npmConfig = Join-Path $candidate '.brain-install.npmrc'
    [IO.File]::WriteAllText($npmConfig, "update-notifier=false`nlogs-max=0`n")
    try {
      $env:NPM_CONFIG_USERCONFIG = $npmConfig
      $npmExit = Invoke-ReleaseNpm $node.Path $npmCli $arguments
      if ($npmExit -ne 0) { Refuse-PublicNpmContract 'npm_install_incomplete' }
    } finally {
      $env:NPM_CONFIG_USERCONFIG = $oldNpmConfig
      [IO.File]::Delete($npmConfig)
    }
  }
  $runtime = Join-Path $candidate 'node_modules\brain-installer'
  try {
    $package = [IO.File]::ReadAllText((Join-Path $runtime 'package.json')) | ConvertFrom-Json
    if ($package.name -cne 'brain-installer' -or $package.version -cne $Version) {
      Refuse-PublicNpmContract 'installed_version'
    }
    foreach ($entry in @('brain.mjs', 'operations\daily-refresh-run.mjs', 'components\brain-mcp.mjs')) {
      $installedFile = Join-Path $runtime $entry
      $stream = [IO.File]::OpenRead($installedFile)
      try { Confirm-PhysicalFile $stream $installedFile }
      finally { $stream.Dispose() }
    }
  } catch {
    [Console]::Error.WriteLine("Financial Brain tools were not found at the installed path.")
    Refuse-PublicNpmContract "installed_tools_unreadable"
  }
  if ($candidate -ine $prefix) {
    [IO.File]::WriteAllText((Join-Path $candidate $stamp), $actual)
    [IO.Directory]::Move($candidate, $prefix)
  }
  # The shared release runner checks the installed payload before launching it.
  if ($StageOnly) { exit 0 }
  $brain = Join-Path $prefix 'node_modules\brain-installer\brain.mjs'
  $installedVersion = & $node.Path $brain --version
  if ($LASTEXITCODE -ne 0 -or $installedVersion -cne $Version) { Refuse-PublicNpmContract "installed_version" }
  if ($Update) {
    $updateArgs = @('update')
    if ($ManifestPath) { $updateArgs += $ManifestPath }
    if ($ClaudeCode) {
      $updateArgs += '--windows-public-update'
      & $node.Path $brain @updateArgs --windows-public-check
      if ($LASTEXITCODE -eq 0) { exit 0 }
      if ($LASTEXITCODE -ne 3) { Refuse-PublicNpmContract 'update_check_unavailable' }
    }
    [Console]::WriteLine("I'm updating your Brain and checking daily imports and Claude. The update can include a twenty-minute wait.")
    & $node.Path $brain @updateArgs
    $updateExit = $LASTEXITCODE
    if ($updateExit -eq 0 -and $ClaudeCode) {
      & $node.Path $brain @updateArgs --windows-public-check | Out-Null
      if ($LASTEXITCODE -ne 0) { Refuse-PublicNpmContract 'update_check_unavailable' }
    }
    exit $updateExit
  }
  [Console]::WriteLine("Financial Brain $Version is installed and Windows can read its tools.")
} finally {
  if ($archiveHandle) { $archiveHandle.Dispose() }
  if ($installLock) { $installLock.Dispose() }
}
