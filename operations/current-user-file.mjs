import { LOCAL_CHECK_MS, runLocalCheck, LocalCheckTimeout, guardLocalRetry } from "./local-check.mjs";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { win32 as win32Path } from "node:path";

const WINDOWS_ENV_NAMES = Object.freeze([
  "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "USERNAME",
  "USERDOMAIN", "ComSpec",
]);

/**
 * The ACL child receives OS locators only. A desktop process may carry cloud
 * tokens and admin keys in its environment; restricting a local file never
 * needs them.
 */
export function windowsFileChildEnvironment(environment = process.env) {
  const clean = {};
  for (const name of WINDOWS_ENV_NAMES) {
    const value = environment?.[name];
    if (typeof value === "string" && value) clean[name] = value;
  }
  const root = clean.SystemRoot || clean.SYSTEMROOT || clean.WINDIR;
  if (root) clean.SystemRoot = root;
  return clean;
}

function wipeChildResult(result) {
  if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
  if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
}

function restrictWindowsPathToCurrentUser(path, grant, options = {}) {
  const environment = options.environment || process.env;
  const env = windowsFileChildEnvironment(environment);
  const username = options.username || environment.USERNAME || environment.USER;
  const label = options.label || "the private file";
  if (typeof username !== "string" || !username.trim() || /[\r\n\0]/.test(username) || username.length > 256) {
    throw new Error(`Windows could not identify the current user for ${label}`);
  }
  if (!options.icaclsPath && !win32Path.isAbsolute(String(env.SystemRoot || ""))) {
    throw new Error("Windows system runtime directory is unavailable for the private file ACL");
  }
  const command = options.icaclsPath || win32Path.join(env.SystemRoot, "System32", "icacls.exe");
  const args = [path, "/inheritance:r", "/grant:r", `${username}:${grant}`];
  let result;
  try {
    result = runLocalCheck(options.runAcl || spawnSync, command, args, {
      encoding: null,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs || LOCAL_CHECK_MS,
      windowsHide: true,
    }, { beforeRetry: guardLocalRetry(path) });
    if (result?.error instanceof LocalCheckTimeout) throw result.error;
    if (result?.status !== 0 || result?.signal || result?.error) {
      throw new Error(`Windows could not restrict ${label} to the current user`);
    }
  } catch (error) {
    if (error instanceof LocalCheckTimeout) throw error;
    throw new Error(`Windows could not restrict ${label} to the current user`);
  } finally {
    wipeChildResult(result);
  }
  return true;
}

/** Apply a Windows DACL that grants the current user full control only. */
export function restrictWindowsFileToCurrentUser(path, options = {}) {
  return restrictWindowsPathToCurrentUser(path, "F", options);
}

/**
 * Restrict a directory before writing private descendants. Object and
 * container inheritance keeps future owner receipts inside the same boundary.
 */
export function restrictWindowsDirectoryToCurrentUser(path, options = {}) {
  return restrictWindowsPathToCurrentUser(path, "(OI)(CI)F", options);
}

// Read the DACL through .NET, rather than localized icacls output. The path is
// data in a private child environment; it is never interpolated into PowerShell.
const BRAIN_DIRECTORY_ACL_PROBE = `
$ErrorActionPreference = 'Stop'
$p = $env:BRAIN_ACL_DIRECTORY
$item = Get-Item -LiteralPath $p -Force
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or !$item.PSIsContainer) { throw 'unsafe directory' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = Get-Acl -LiteralPath $p
$flags = [Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [Security.AccessControl.InheritanceFlags]::ContainerInherit
$full = [Security.AccessControl.FileSystemRights]::FullControl
$found = $false
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.IdentityReference.Value -eq $sid.Value -and $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
      ($rule.InheritanceFlags -band $flags) -eq $flags -and
      ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0 -and
      ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::NoPropagateInherit) -eq 0 -and
      ($rule.FileSystemRights -band $full) -eq $full) { $found = $true }
}
@{ sid = $sid.Value; protected = $acl.AreAccessRulesProtected; inheritable = $found } | ConvertTo-Json -Compress
`;

export const WINDOWS_BRAIN_FOLDER_ACCESS = 'WINDOWS_BRAIN_FOLDER_ACCESS';
export const WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE =
  'Windows could not restore access to the local Brain folder. Stop here and ask support to repair its folder permissions, then retry. ' +
  'Support code: WINDOWS_BRAIN_FOLDER_ACCESS.';

/** Repair only the protected .brain DACL damaged by a file-only directory grant.
 * No recursive traversal, inheritance reset, or content writes. A second probe
 * proves the same SID has a grant that can reach existing and future children.
 */
export function ensureWindowsBrainDirectoryAccess(options = {}) {
  if ((options.platform ?? process.platform) !== 'win32') return false;
  const root = join(options.home ?? homedir(), '.brain');
  let before;
  try {
    try { before = lstatSync(root, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('unsafe root');
    const env = windowsFileChildEnvironment(options.environment ?? process.env);
    if (!win32Path.isAbsolute(String(env.SystemRoot || ''))) throw new Error('missing system runtime');
    const nativeOptions = {
      encoding: null, env: {...env, BRAIN_ACL_DIRECTORY: root}, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeoutMs || LOCAL_CHECK_MS, windowsHide: true,
      maxBuffer: 16 * 1024,
    };
    const assertIdentity = () => {
      const after = lstatSync(root, { bigint: true });
      if (!after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino ||
          before.birthtimeNs !== after.birthtimeNs) throw new Error('changed root');
    };
    const inspect = () => {
      let result;
      try {
        assertIdentity();
        result = runLocalCheck(options.runProbe ?? spawnSync, win32Path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(BRAIN_DIRECTORY_ACL_PROBE, 'utf16le').toString('base64')], nativeOptions, { beforeRetry: assertIdentity });
        if (result?.error instanceof LocalCheckTimeout) throw result.error;
        if (result?.status !== 0 || result?.signal || result?.error) throw new Error('probe failed');
        const state = JSON.parse(String(result.stdout));
        if (!/^S-1-(?:\d+-)+\d+$/u.test(state.sid) || typeof state.protected !== 'boolean' || typeof state.inheritable !== 'boolean') throw new Error('invalid probe');
        assertIdentity();
        return state;
      } finally { wipeChildResult(result); }
    };
    const state = inspect();
    if (!state.protected || state.inheritable) return false;
    let result;
    try {
      assertIdentity();
      result = runLocalCheck(options.runAcl ?? spawnSync, win32Path.join(env.SystemRoot, 'System32', 'icacls.exe'),
        [root, '/grant:r', `*${state.sid}:(OI)(CI)F`], nativeOptions, { beforeRetry: assertIdentity });
      if (result?.error instanceof LocalCheckTimeout) throw result.error;
      if (result?.status !== 0 || result?.signal || result?.error) throw new Error('grant failed');
    } finally { wipeChildResult(result); }
    const verified = inspect();
    if (verified.sid !== state.sid || !verified.inheritable) throw new Error('grant not verified');
    return true;
  } catch (cause) {
    if (cause instanceof LocalCheckTimeout) {
      cause.message = 'Checking the local Brain folder timed out. Wait a minute, then try again.';
      throw cause;
    }
    const error = new Error(WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE);
    error.code = WINDOWS_BRAIN_FOLDER_ACCESS;
    error.supportCode = WINDOWS_BRAIN_FOLDER_ACCESS;
    throw error;
  }
}
