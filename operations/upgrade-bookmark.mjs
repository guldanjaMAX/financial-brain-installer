import { LOCAL_CHECK_MS, runLocalCheck, LocalCheckTimeout, guardLocalRetry } from "./local-check.mjs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { windowsFileChildEnvironment } from "./current-user-file.mjs";

// Windows PowerShell startup alone takes 15-25 seconds on some owner PCs and
// CI runners. Keep a finite bound with room for startup and ACL readback.
export const WINDOWS_UPGRADE_BOOKMARK_ACL_TIMEOUT_MS = 120_000;

// Modes passed to Node do not establish a Windows DACL. Verify first; replace
// grants only when needed, then independently read the owner and DACL back.
// Paths travel on stdin, never inside executable PowerShell source.
const WINDOWS_ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$reason = 'unsafe-path'
function Test-PrivateAcl($acl) {
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if (-not $acl.AreAccessRulesProtected -or
      $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
      $rules.Count -ne 1) { return $false }
  $rule = $rules[0]
  return ($rule.IdentityReference.Value -eq $sid.Value -and -not $rule.IsInherited -and
      $rule.AccessControlType -eq 'Allow' -and $rule.FileSystemRights -eq 'FullControl' -and
      $rule.InheritanceFlags -eq $inheritance -and $rule.PropagationFlags -eq 'None')
}
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User
  # The PowerShell 5.1 provider cannot open extended-length receipt paths.
  if ($request.directory) { $item = [IO.DirectoryInfo]::new($request.path) }
  else { $item = [IO.FileInfo]::new($request.path) }
  $attributes = $item.Attributes
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
      [bool]($attributes -band [IO.FileAttributes]::Directory) -ne [bool]$request.directory) { throw 'unsafe-path' }
  $reason = 'verify-failed'
  $sections = [System.Security.AccessControl.AccessControlSections]'Owner, Access'
  $acl = $item.GetAccessControl($sections)
  $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
  if ($owner.Value -ne $sid.Value) {
    # Elevated Windows creators can default to the Administrators group owner.
    # Only protection may replace that owner, and only for an elevated token.
    # Verification still requires the individual SID, never the group owner.
    $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
    if ($request.verifyOnly -or
        -not $owner.IsWellKnown([System.Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid) -or
        -not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
      $reason = 'wrong-owner'
      throw 'wrong-owner'
    }
  }
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  if ($request.directory) { $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' }
  if (Test-PrivateAcl $acl) {
    [Console]::Out.Write('private')
    exit 0
  }
  if ($request.verifyOnly) { throw 'verify-failed' }
  $reason = 'set-failed'
  # A fresh security object marks only Owner and Access as modified. The .NET
  # Framework FileInfo/DirectoryInfo writer persists only those sections;
  # the PowerShell ACL provider can also write Audit and demand SeSecurityPrivilege.
  if ($request.directory) { $acl = New-Object System.Security.AccessControl.DirectorySecurity }
  else { $acl = New-Object System.Security.AccessControl.FileSecurity }
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inheritance, 'None', 'Allow')
  $acl.AddAccessRule($rule)
  $item.SetAccessControl($acl)
  $reason = 'verify-failed'
  $acl = $item.GetAccessControl($sections)
  if (-not (Test-PrivateAcl $acl)) { throw 'verify-failed' }
  [Console]::Out.Write('private')
} catch {
  # Windows PowerShell can prefix stderr with serialized progress records, so
  # the reason travels on stdout, the channel the success proof already owns.
  [Console]::Out.Write('failed:' + $reason)
  exit 1
}
`;

export function secureWindowsUpgradeBookmarkPath(path, {
  directory = false, verifyOnly = false, run = spawnSync, environment = process.env,
} = {}) {
  const env = windowsFileChildEnvironment(environment);
  if (!win32.isAbsolute(env.SystemRoot || "")) throw new Error("recovery receipt Windows ACL runtime unavailable");
  let result;
  try {
    result = run(win32.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_ACL_SCRIPT, "utf16le").toString("base64")], {
        // PowerShell's Console reader can use an OEM code page even when the
        // script uses -EncodedCommand. JSON escapes survive every ASCII code
        // page, including surrogate pairs in non-BMP profile names.
        input: JSON.stringify({ path: win32.toNamespacedPath(path), directory, verifyOnly }).replace(/[\u007f-\uffff]/g,
          (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`), encoding: null, env,
        shell: false, stdio: ["pipe", "pipe", "pipe"], timeout: WINDOWS_UPGRADE_BOOKMARK_ACL_TIMEOUT_MS, windowsHide: true,
      });
    if (result?.error) throw result.error;
    if (result?.status !== 0 || result.error || result.signal || String(result.stdout) !== "private") {
      throw new Error("unverified ACL");
    }
  } catch (error) {
    if (error?.code === "ETIMEDOUT") {
      throw Object.assign(new Error(`recovery receipt Windows permission check timed out after ${WINDOWS_UPGRADE_BOOKMARK_ACL_TIMEOUT_MS / 1000} seconds`),
        { code: "UPGRADE_BOOKMARK_ACL_TIMEOUT" });
    }
    // Never include native diagnostics: they can contain paths or account names.
    // Only an exact allowlisted reason on stdout is reported.
    const reason = /^failed:(set-failed|verify-failed|wrong-owner|unsafe-path)$/.exec(String(result?.stdout || ""))?.[1];
    const safeReason = reason ? ` (${reason})` : "";
    throw new Error(`recovery receipt Windows ACL could not be protected and verified${safeReason}`);
  } finally {
    if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
    if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
  }
}

// POSIX modes do not override macOS ACL grants. Ancestors are read-only:
// accept only deny entries and known read/traverse grants, never ACL writers.
// On our owned directory and empty file, remove ACLs and prove their absence.
export function secureMacUpgradeBookmarkPath(path, {
  ancestor = false, verifyOnly = false, run = spawnSync,
} = {}) {
  const invoke = (command, args) => {
    let result;
    try {
      result = runLocalCheck(run, command, args, {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: null,
        shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: LOCAL_CHECK_MS,
      }, { beforeRetry: command === "/bin/chmod" ? guardLocalRetry(path) : undefined });
      if (result?.error instanceof LocalCheckTimeout) throw result.error;
      if (result?.status !== 0 || result.error || result.signal) throw new Error("ACL unavailable");
      return String(result.stdout);
    } finally {
      if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
      if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
    }
  };
  try {
    if (!ancestor && !verifyOnly) invoke("/bin/chmod", ["-N", path]);
    // -b escapes embedded newlines in the path; they cannot masquerade as
    // ACL records. -e includes ACLs even when xattrs occupy the mode marker.
    const [header, ...lines] = invoke("/bin/ls", ["-ldeb", path]).trimEnd().split("\n");
    if (!/^[d-][rwxStTs-]{9}[+@ ]?\s/.test(header)) throw new Error("unverified ACL listing");
    const safe = new Set(["read", "list", "execute", "search", "readattr", "readextattr", "readsecurity",
      "file_inherit", "directory_inherit", "limit_inherit", "only_inherit"]);
    for (const line of lines) {
      const entry = /^\s+\d+: .+ (allow|deny) ([a-z_,]+)$/.exec(line);
      if (!entry || !ancestor || (entry[1] === "allow" && entry[2].split(",").some((right) => !safe.has(right)))) {
        throw new Error("untrusted ACL");
      }
    }
    if (header[10] === "+" && lines.length === 0) throw new Error("missing ACL entries");
  } catch (error) {
    if (error instanceof LocalCheckTimeout) throw error;
    throw new Error("recovery receipt macOS ACL could not be protected and verified");
  }
}

/** Keep the pre-change restore point even if deployment kills the process.
 * Local storage also covers legacy databases without upgrade_runs. Every
 * attempt gets its own immutable receipt; a retry never replaces the earlier
 * pre-migration bookmark with a snapshot of a partly migrated database.
 */
function accessUpgradeFile(record, {
  directory = join(homedir(), ".brain", "upgrade-bookmarks"),
  now = () => new Date(),
  io = fs,
  windowsAcl = secureWindowsUpgradeBookmarkPath,
  macAcl = secureMacUpgradeBookmarkPath,
  platform = process.platform,
} = {}, { filename = `${randomUUID()}.json`, action = "write", stamp = true } = {}) {
  const allowMissing = action === "read" || action === "clearIfPresent";
  const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;
  const assertDirectory = (path) => {
    const stat = io.lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("recovery directory must not use links");
    if (platform !== "win32" &&
        (![0, process.getuid()].includes(stat.uid) ||
         ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000))))) {
      throw new Error("untrusted recovery directory ancestor");
    }
    if (platform === "darwin") macAcl(path, { ancestor: true });
    return stat;
  };
  const syncDirectory = (path) => {
    // Node cannot fsync a directory on Windows. The receipt file itself is
    // flushed everywhere; native Windows power-loss durability is a field gate.
    if (platform === "win32") return;
    const fd = io.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
  };
  const ensureDirectory = (path) => {
    const parent = dirname(path);
    if (parent !== path) ensureDirectory(parent);
    try {
      return assertDirectory(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      io.mkdirSync(path, { mode: 0o700 });
      syncDirectory(parent);
      return assertDirectory(path);
    }
  };
  directory = resolve(directory);
  // Consume the leaf stat returned by the walk immediately. Canonical,
  // private-mode and post-I/O checks are separate observations.
  let directoryStat;
  if (action === "write") directoryStat = ensureDirectory(directory);
  else {
    // Check parents first. A missing child beneath a junction is not evidence
    // that a private receipt has never been written.
    const ancestors = [];
    for (let path = directory;; path = dirname(path)) {
      ancestors.push(path);
      if (dirname(path) === path) break;
    }
    for (const path of ancestors.reverse()) {
      try { directoryStat = assertDirectory(path); } catch (error) {
        if (error.code === "ENOENT" && allowMissing) return null;
        throw error;
      }
    }
  }
  // Native casing can differ on case-insensitive volumes. Check the identity
  // of both spellings after checking every component for actual links.
  const canonical = io.realpathSync.native(directory);
  if (!sameFile(directoryStat, assertDirectory(canonical))) throw new Error("recovery directory identity changed");
  directory = canonical;
  if (platform !== "win32" && ((directoryStat.mode & 0o077) !== 0 || directoryStat.uid !== process.getuid())) {
    throw new Error("recovery directory must be private and owned by this user");
  }
  const verifyOnly = action !== "write";
  if (platform === "win32") windowsAcl(directory, { directory: true, verifyOnly });
  if (platform === "darwin") macAcl(directory, { verifyOnly });
  const path = join(directory, filename);
  const assertReceipt = (stat) => {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        (platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) {
      throw new Error("recovery bookmark must be a private regular file");
    }
  };
  if (verifyOnly) {
    let fd;
    let observed;
    let bytes;
    try {
      observed = io.lstatSync(path);
      assertReceipt(observed);
      fd = io.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!sameFile(observed, io.fstatSync(fd)) || observed.size > 8 * 1024 * 1024) {
        throw new Error("update checkpoint identity changed");
      }
      if (platform === "win32") windowsAcl(path, { directory: false, verifyOnly });
      if (platform === "darwin") macAcl(path, { verifyOnly });
      bytes = io.readFileSync(fd, "utf8");
      if (Buffer.byteLength(bytes) !== observed.size) throw new Error("update checkpoint changed");
    } catch (error) {
      if (!observed && error.code === "ENOENT" && allowMissing) return null;
      throw error;
    } finally { if (fd !== undefined) io.closeSync(fd); }
    if (!sameFile(observed, io.lstatSync(path)) || !sameFile(directoryStat, assertDirectory(directory))) {
      throw new Error("update checkpoint identity changed");
    }
    const value = JSON.parse(bytes);
    if (action === "clear" || action === "clearIfPresent") {
      if (bytes !== JSON.stringify(record) + "\n") throw new Error("update checkpoint changed");
      io.unlinkSync(path);
      syncDirectory(directory);
    }
    return value;
  }
  const envelope = stamp ? { schema_version: 1, captured_at: now().toISOString(), ...record } : record;
  const bytes = JSON.stringify(envelope) + "\n";
  const fd = io.openSync(path, "wx", 0o600);
  let writtenStat;
  // Leave incomplete receipts in place for inspection; never erase recovery
  // evidence when a write, flush, or readback fails.
  try {
    writtenStat = io.fstatSync(fd);
    assertReceipt(writtenStat);
    if (platform === "win32") windowsAcl(path, { directory: false });
    if (platform === "darwin") macAcl(path);
    if (!sameFile(writtenStat, io.lstatSync(path))) throw new Error("recovery bookmark identity changed");
    io.writeFileSync(fd, bytes);
    io.fsyncSync(fd);
  } finally { io.closeSync(fd); }
  syncDirectory(directory);
  const readFd = io.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = io.fstatSync(readFd);
    assertReceipt(stat);
    if (!sameFile(writtenStat, stat) || !sameFile(stat, io.lstatSync(path))) throw new Error("recovery bookmark identity changed");
    const readback = io.readFileSync(readFd);
    if (stat.size !== Buffer.byteLength(bytes) ||
        !Buffer.isBuffer(readback) || !Buffer.from(bytes).equals(readback)) throw new Error("recovery bookmark did not read back exactly");
    const after = io.lstatSync(path);
    assertReceipt(after);
    if (!sameFile(stat, after) || !sameFile(directoryStat, assertDirectory(directory))) throw new Error("recovery bookmark identity changed");
    if (platform === "win32") {
      windowsAcl(path, { directory: false, verifyOnly: true });
      windowsAcl(directory, { directory: true, verifyOnly: true });
    }
    if (platform === "darwin") {
      macAcl(path, { verifyOnly: true });
      macAcl(directory, { verifyOnly: true });
    }
  } finally { io.closeSync(readFd); }
  return path;
}

export function saveUpgradeBookmark(record, options) {
  for (const value of [record.account_id, record.database_id, record.bookmark, record.from_version, record.to_version]) {
    if (typeof value !== "string" || !value.length || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error("invalid recovery bookmark identity");
    }
  }
  return accessUpgradeFile(record, options);
}

/** The newest restore point an update saved on this computer for one database.
 * A killed update leaves no D1 history row, so this receipt can be its only
 * trace. It is shown to the owner and never restored by itself, so a plain
 * read is enough. Restore points of `brain clean` carry a purpose.
 */
export function newestUpgradeBookmark({ accountId, databaseId }, {
  directory = join(homedir(), ".brain", "upgrade-bookmarks"), io = fs,
} = {}) {
  let names;
  try { names = io.readdirSync(directory); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let newest = null;
  for (const name of names) {
    let saved;
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    const file = io.lstatSync(path);
    if (!file.isFile() || file.size > 65536) continue;
    const content = io.readFileSync(path, "utf8");
    try { saved = JSON.parse(content); } catch { continue; }
    if (saved?.account_id !== accountId || saved.database_id !== databaseId || saved.purpose !== undefined ||
        typeof saved.bookmark !== "string" || !/^[a-zA-Z0-9._:+/=~-]{1,1024}$/.test(saved.bookmark) ||
        !Number.isFinite(Date.parse(saved.captured_at))) continue;
    saved.captured_at = new Date(saved.captured_at).toISOString();
    if (!newest || Date.parse(saved.captured_at) > Date.parse(newest.captured_at)) newest = saved;
  }
  return newest;
}

export function upgradeSelfcheckCheckpoint(binding, { home = homedir(), ...options } = {}) {
  if (!/^[a-f0-9]{64}$/u.test(binding)) throw new Error("invalid update checkpoint binding");
  const filename = `selfcheck-${binding}.json`;
  const settings = { directory: join(home, ".brain", "update-selfcheck"), ...options };
  return {
    read: () => accessUpgradeFile(null, settings, { filename, action: "read" }),
    claim: record => accessUpgradeFile(record, settings, { filename, stamp: false }),
    clear: record => accessUpgradeFile(record, settings, { filename, action: "clear" }),
    clearIfPresent: record => accessUpgradeFile(record, settings, { filename, action: "clearIfPresent" }),
  };
}
