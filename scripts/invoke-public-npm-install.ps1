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
    # Windows PowerShell can resolve a long app path but fail to open it.
    # Keep the original logical name for the physical-location check below.
    $openPath = $logical
    if ($logical.Length -ge 260 -and $logical -match '^[a-z]:\\') { $openPath = '\\?\' + $logical }
    if ([IO.File]::GetAttributes($openPath) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked config file.' }
    $file = [IO.File]::OpenRead($openPath)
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
  # Release updates use node.exe with quoted arguments. Keep the restriction for npm.cmd.
  if (-not [System.IO.Path]::IsPathRooted($path) -or $path -match '["%\^!|<>()\r\n]' -or
      ($path.Contains('&') -and -not ($release -and $Update))) {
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
$prefixRepairScript = $null
$promoted = $null
$firstLoader = $null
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
  # Embedded operations/windows-update-prefix.mjs, checked byte-for-byte in tests.
  # Keep the repair engine in this verified helper so the public page does not
  # need a new companion download before an interrupted install can recover.
  $prefixRepairSource = @'
/** Preserve an interrupted, installer-owned public update prefix before reuse.
 * Inspection never executes old tools. All locators stay in private receipts. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const FOREIGN = "Ask your installer to review the other app's tools folder before updating your Brain.";
const FUTURE = "This computer has newer Brain tools; ask your installer to use the current update page.";
const REVIEW = "Ask your installer to review the saved tools before trying this update again.";
const LOCKED = "Another program, often a virus scan, is still using the new Brain tools. Wait ten minutes, then start the update again.";
const lockedByWindows = error => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const refuse = () => { throw new Error(FOREIGN); };

// Windows will not move a folder while a virus scan still reads a new file in it.
// npm's own file library waits up to 60 seconds for that, so do the same:
// https://github.com/isaacs/node-graceful-fs/blob/main/polyfills.js
function moveFolder(from, to) {
  for (let waited = 0; ; waited += 250) {
    try { return renameSync(from, to); }
    catch (error) {
      if (!lockedByWindows(error) || waited >= 60_000 || !existsSync(from) || existsSync(to)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

function regular(path, directory = false) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) ||
      (!directory && stat.nlink !== 1) || !samePath(realpathSync.native(path), resolve(path)) ||
      (process.getuid && stat.uid !== process.getuid())) refuse();
  return stat;
}

function packageIdentity(prefix) {
  regular(prefix, true);
  const root = join(prefix, "node_modules", "brain-installer");
  regular(root, true);
  const path = join(root, "package.json");
  if (regular(path).size > 64 * 1024) refuse();
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  if (pkg.name !== "brain-installer" || !VERSION.test(pkg.version)) refuse();
  return pkg;
}

function treeHash(root, { allowCompletionReceipt = false } = {}) {
  const hash = createHash("sha256");
  let files = 0, total = 0;
  function walk(path, relative) {
    regular(path, true);
    hash.update(JSON.stringify([relative, "directory"]));
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name), key = `${relative}/${name}`;
      const stat = lstatSync(child);
      if (stat.isDirectory()) walk(child, key);
      else {
        regular(child);
        // Completion legitimately adds this fixed, content-free commitment
        // beside the tools. Preserve it with the replacement on rollback;
        // it cannot authorize a change to any executable/package byte.
        if (allowCompletionReceipt && relative === "" && /^\.brain-update-[a-f0-9]{64}$/u.test(name) &&
            stat.size === 64 && /^[a-f0-9]{64}$/u.test(readFileSync(child, "ascii"))) continue;
        if (++files > 100_000 || (total += stat.size) > 2 * 1024 ** 3) refuse();
        hash.update(JSON.stringify([key, stat.mode & 0o777, stat.size]));
        hash.update(readFileSync(child));
      }
    }
  }
  walk(root, "");
  return hash.digest("hex");
}

function validateLocation(input) {
  if (!VERSION.test(input.version) || !/^[a-f0-9]{64}$/iu.test(input.expectedSha256)) refuse();
  const local = resolve(input.localAppData), prefix = resolve(input.prefix);
  regular(local, true);
  if (!samePath(dirname(prefix), local) || basename(prefix).toLowerCase() !== `financialbrain-v${input.version}`) refuse();
  return prefix;
}

// npm's unquoted assignment splits an ampersand into another command.
// Repair only a fresh shim, before hashing and publishing the prefix.
function checkBatchDirectory(prefix, plan, fresh = false) {
  if (!plan.prefix.includes("&")) return;
  const path = join(prefix, "brain.cmd");
  if (regular(path).size > 16384) refuse();
  const text = readFileSync(path, "utf8");
  const unsafe = /^SET dp0=%~dp0$/imu;
  if (!unsafe.test(text) && /^SET "dp0=%~dp0"$/imu.test(text)) return;
  if (!fresh || !unsafe.test(text)) refuse();
  const expected = text.replace(unsafe, 'SET "dp0=%~dp0"');
  if (unsafe.test(expected)) refuse();
  const next = path + "." + randomUUID();
  writeFileSync(next, expected, { flag: "wx", flush: true });
  renameSync(next, path);
  if (readFileSync(path, "utf8") !== expected) refuse();
}

export function planWindowsUpdatePrefix(input) {
  try {
    const prefix = validateLocation(input);
    const plan = { schema: 1, prefix, localAppData: resolve(input.localAppData), version: input.version,
      expectedSha256: input.expectedSha256.toLowerCase(), action: "stage", priorHash: null };
    if (!existsSync(prefix)) return Object.freeze(plan);
    const pkg = packageIdentity(prefix);
    const installed = pkg.version.split(".").map(BigInt), target = input.version.split(".").map(BigInt);
    const different = installed.findIndex((part, index) => part !== target[index]);
    if (different >= 0 && installed[different] > target[different]) throw new Error(FUTURE);
    plan.priorHash = treeHash(prefix);
    const stamp = join(prefix, ".brain-package-sha256");
    if (existsSync(stamp) && regular(stamp).size === 64 && readFileSync(stamp, "ascii").toLowerCase() === plan.expectedSha256) {
      try { verifyCandidate(prefix, plan); checkBatchDirectory(prefix, plan); plan.action = "reuse"; } catch { /* Rebuild owned incomplete tools. */ }
    }
    return Object.freeze(plan);
  } catch (error) { throw new Error(error.message === FUTURE ? FUTURE : FOREIGN); }
}

function verifyCandidate(prefix, plan) {
  if (packageIdentity(prefix).version !== plan.version) refuse();
  const stamp = join(prefix, ".brain-package-sha256");
  if (regular(stamp).size !== 64 || readFileSync(stamp, "ascii").toLowerCase() !== plan.expectedSha256) refuse();
  for (const file of ["brain.mjs", "components/brain-mcp.mjs", "operations/daily-refresh-run.mjs"]) {
    regular(join(prefix, "node_modules", "brain-installer", file));
  }
}

export function activateWindowsUpdatePrefix(plan, candidate) {
  validateLocation(plan);
  if (plan.action !== "stage" || (!samePath(dirname(resolve(candidate)), dirname(plan.prefix)) &&
      !samePath(dirname(resolve(candidate)), dirname(dirname(dirname(plan.prefix)))))) refuse();
  if (!basename(candidate).startsWith(`.financial-brain-stage-${plan.version}-`)) refuse();
  verifyCandidate(candidate, plan);
  checkBatchDirectory(candidate, plan, true);
  const actual = existsSync(plan.prefix) ? treeHash(plan.prefix) : null;
  if (actual !== plan.priorHash) throw new Error("The tools folder changed while the update was preparing; please try updating again.");
  const backup = `${plan.prefix}.repair-${randomUUID()}`;
  const receipt = `${backup}.json`;
  const value = { ...plan, backup, replacement: `${backup}.replacement`, candidate: resolve(candidate),
    newHash: treeHash(candidate, { allowCompletionReceipt: true }) };
  writeFileSync(receipt, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  if (actual !== null) moveFolder(plan.prefix, backup);
  try { moveFolder(candidate, plan.prefix); }
  catch (error) {
    if (actual !== null && !existsSync(plan.prefix)) moveFolder(backup, plan.prefix);
    throw error;
  }
  if (treeHash(plan.prefix, { allowCompletionReceipt: true }) !== value.newHash || (actual !== null && treeHash(backup) !== actual)) {
    throw new Error("The installed tools could not be verified; the saved tools are retained for your installer.");
  }
  return Object.freeze({ verified: true, backup: actual === null ? null : backup, receipt });
}

export function restoreWindowsUpdatePrefix(receipt) {
  if (regular(receipt).size > 64 * 1024) refuse();
  const value = JSON.parse(readFileSync(receipt, "utf8"));
  validateLocation(value);
  if (value.priorHash === null || dirname(value.backup) !== dirname(value.prefix) ||
      !value.backup.startsWith(`${value.prefix}.repair-`) || receipt !== `${value.backup}.json` ||
      value.replacement !== `${value.backup}.replacement` || existsSync(value.replacement) ||
      treeHash(value.backup) !== value.priorHash || treeHash(value.prefix, { allowCompletionReceipt: true }) !== value.newHash) refuse();
  moveFolder(value.prefix, value.replacement);
  try { moveFolder(value.backup, value.prefix); }
  catch (error) { moveFolder(value.replacement, value.prefix); throw error; }
  if (treeHash(value.prefix) !== value.priorHash) refuse();
  return Object.freeze({ verified: true });
}

export function runWindowsUpdatePrefixCli(argv) {
  try {
    const [action, path, ...args] = argv;
    if (action === "plan" && args.length === 3) {
      console.log(JSON.stringify(planWindowsUpdatePrefix({ prefix: path, version: args[0], expectedSha256: args[1], localAppData: args[2] })));
    } else if (action === "activate" && args.length === 1) {
      console.log(JSON.stringify(activateWindowsUpdatePrefix(JSON.parse(readFileSync(path, "utf8")), args[0])));
    } else if (action === "restore" && args.length === 0) console.log(JSON.stringify(restoreWindowsUpdatePrefix(path)));
    else refuse();
  } catch (error) {
    const publicMessages = new Set([FOREIGN, FUTURE,
      "The tools folder changed while the update was preparing; please try updating again.",
      "The installed tools could not be verified; the saved tools are retained for your installer."]);
    console.error(publicMessages.has(error.message) ? error.message : lockedByWindows(error) ? LOCKED : REVIEW);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runWindowsUpdatePrefixCli(process.argv.slice(2));
'@
  $prefixRepairScript = Join-Path $local ('.brain-prefix-repair-' + [Guid]::NewGuid().ToString('N') + '.mjs')
  [IO.File]::WriteAllText($prefixRepairScript, $prefixRepairSource, [Text.UTF8Encoding]::new($false))
  $prefixPlanJson = & $node.Path $prefixRepairScript 'plan' $prefix $Version $actual $local
  if ($LASTEXITCODE -ne 0) { Refuse-PublicNpmContract 'existing_tools_unverified' }
  $prefixPlan = $prefixPlanJson | ConvertFrom-Json
  # The witnessed kit must get a new isolated loader even on recovery.
  # A stamp inside a partially claimed prefix cannot authorize execution.
  $legacyManifest = Join-Path $local 'FinancialBrainClient\0436\brain.manifest.json'
  $legacyUpdate = $false
  if ($Update -and (!$ManifestPath -or $ManifestPath -ieq $legacyManifest) -and
      [IO.File]::Exists($legacyManifest)) {
    $old = [IO.File]::ReadAllText($legacyManifest) | ConvertFrom-Json
    $oldPackage = [IO.File]::ReadAllText((Join-Path $local 'FinancialBrainClient\0436\package\package.json')) | ConvertFrom-Json
    $legacyUpdate = ![IO.File]::Exists((Join-Path $local 'FinancialBrainClient\0436\SETUP-FINISHED.json')) -and
      ($old.brain.version -ceq '0.4.36' -or ($oldPackage.version -ceq '0.4.36' -and $old.brain.version -ceq $Version))
    if ($legacyUpdate -and $Archive -cne (Join-Path $local "FinancialBrain\state\setup-first-offer\brain-installer-$Version.tgz")) {
      Refuse-PublicNpmContract 'update_check_unavailable'
    }
  }
  if ($legacyUpdate) { $prefixPlan.action = 'stage' }
  if ($prefixPlan.action -eq 'reuse') {
    # A power cut or a virus scan can damage saved tools. Tools that do not
    # start are installed again; the damaged folder is kept beside the new one.
    $savedVersion = & $node.Path (Join-Path $prefix 'node_modules\brain-installer\brain.mjs') --version
    if ($LASTEXITCODE -ne 0 -or $savedVersion -cne $Version) {
      $prefixPlan.action = 'stage'
      $prefixPlanJson = $prefixPlan | ConvertTo-Json -Compress
    }
  }
  if ($prefixPlan.action -eq 'reuse') {
    $candidate = $prefix
  } else {
    [Console]::WriteLine("I'm installing the verified Brain tools. This can take a few minutes.")
    $stageRoot = [Environment]::GetFolderPath('UserProfile')
    if (!$stageRoot -or [IO.Path]::GetPathRoot($stageRoot) -ine [IO.Path]::GetPathRoot($local) -or
        $stageRoot -match '["%\^!&|<>()\r\n]') { $stageRoot = $local }
    $candidate = Join-Path $stageRoot (".financial-brain-stage-$Version-" + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($candidate) | Out-Null
    Confirm-PhysicalToolsFolder $candidate
    # A stage that never becomes the tools folder is removed below. A full copy
    # left behind by every failed try would fill a nearly full disk.
    $firstLoader = $candidate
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
  if ($legacyUpdate) {
    # Only the target's guarded transaction can publish this prefix.
    & $node.Path (Join-Path $runtime 'brain.mjs') update $legacyManifest
    exit $LASTEXITCODE
  }
  if ($candidate -ine $prefix) {
    [IO.File]::WriteAllText((Join-Path $candidate $stamp), $actual)
    $prefixPlanPath = Join-Path $candidate '.brain-prefix-plan.json'
    [IO.File]::WriteAllText($prefixPlanPath, $prefixPlanJson, [Text.UTF8Encoding]::new($false))
    $promoted = & $node.Path $prefixRepairScript 'activate' $prefixPlanPath $candidate
    if ($LASTEXITCODE -ne 0) { Refuse-PublicNpmContract 'tools_repair_unverified' }
  }
  $brain = Join-Path $prefix 'node_modules\brain-installer\brain.mjs'
  $installedVersion = & $node.Path $brain --version
  if ($LASTEXITCODE -ne 0 -or $installedVersion -cne $Version) {
    if ($promoted) {
      $promotion = $promoted | ConvertFrom-Json
      if ($promotion.backup) {
        & $node.Path $prefixRepairScript 'restore' $promotion.receipt | Out-Null
        if ($LASTEXITCODE -ne 0) { Refuse-PublicNpmContract 'tools_restore_unverified' }
      }
    }
    Refuse-PublicNpmContract "installed_version"
  }
  if ($Update) {
    $updateArgs = @('update')
    if ($ManifestPath) { $updateArgs += $ManifestPath }
    if ($ClaudeCode) {
      $updateArgs += '--windows-public-update'
      & $node.Path $brain @updateArgs --windows-public-check
      if ($LASTEXITCODE -eq 0) { exit 0 }
      if ($LASTEXITCODE -ne 3) {
        if ($promoted) {
          $promotion = $promoted | ConvertFrom-Json
          if ($promotion.backup) {
            & $node.Path $prefixRepairScript 'restore' $promotion.receipt | Out-Null
            if ($LASTEXITCODE -ne 0) { Refuse-PublicNpmContract 'tools_restore_unverified' }
          }
        }
        Refuse-PublicNpmContract 'update_check_unavailable'
      }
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
  if ($firstLoader -and [IO.Directory]::Exists($firstLoader)) {
    $owned = (Resolve-Path -LiteralPath $firstLoader -ErrorAction Stop).ProviderPath
    if ($owned -ceq $firstLoader -and [IO.Path]::GetDirectoryName($owned) -ceq $stageRoot -and
        [IO.Path]::GetFileName($owned) -cmatch '^\.financial-brain-stage-\d+\.\d+\.\d+-[0-9a-f]{32}$' -and
        !([IO.File]::GetAttributes($owned) -band [IO.FileAttributes]::ReparsePoint)) {
      Confirm-PhysicalToolsFolder $owned
      try { Remove-Item -LiteralPath $owned -Force -Recurse -ErrorAction Stop }
      catch { if ($legacyUpdate) { throw } }
    }
  }
  if ($prefixRepairScript -and [IO.File]::Exists($prefixRepairScript)) { [IO.File]::Delete($prefixRepairScript) }
  if ($archiveHandle) { $archiveHandle.Dispose() }
  if ($installLock) { $installLock.Dispose() }
}
