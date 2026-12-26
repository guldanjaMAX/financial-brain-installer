import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

// These six releases carried the same reviewed bytes. Keep their hash boundary
// even though later releases use a locator-bound replacement rule.
const PRIOR_INSTALLER_MCP_RUNTIME_SHA256 = Object.freeze({
  "0.4.0": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
  "0.4.1": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
  "0.4.2": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
  "0.4.3": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
  "0.4.4": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
  "0.4.5": "7de0808beebd990df4affb5e146baf6c5f484ff379471dbe1392affed742e47a",
});
const NUMBER = "(?:0|[1-9][0-9]*)";
const PRERELEASE = "(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = `${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRERELEASE}(?:\\.${PRERELEASE})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?`;
const SEMVER_PATTERN = new RegExp(`^${SEMVER}$`);
const SESSION_SUFFIX = "(?:-(?:[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2})(?:-[0-9]{6})?|\\.parked-[0-9a-z]+(?:[.-][0-9a-z]+)*)?";
const INSTALLER_PREFIX = new RegExp(`^(?:\\.financial-brain|financialbrain|\\.financial-brain-v${SEMVER}|\\.financial-brain-owner-session-[0-9]{4}${SESSION_SUFFIX}/install)$`, "i");
const WINDOWS_VERSIONED_PREFIX = new RegExp(`^financialbrain-v(${NUMBER}\\.${NUMBER}\\.${NUMBER})$`, "iu");
const STAMPED_POSIX_PREFIX = /^\.financial-brain-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}-[0-9]{4}$/u;

function semverParts(value) {
  if (typeof value !== "string" || !SEMVER_PATTERN.test(value)) return null;
  const [core, prerelease] = value.split("+", 1)[0].split(/-(.*)/s);
  return { core: core.split(".").map(BigInt), prerelease: prerelease?.split(".") ?? [] };
}

function compareSemver(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left.core[index] !== right.core[index]) return left.core[index] < right.core[index] ? -1 : 1;
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    return left.prerelease.length ? -1 : right.prerelease.length ? 1 : 0;
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const a = left.prerelease[index];
    const b = right.prerelease[index];
    if (a === b) continue;
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
    const numericA = /^[0-9]+$/.test(a);
    const numericB = /^[0-9]+$/.test(b);
    if (numericA && numericB) return BigInt(a) < BigInt(b) ? -1 : 1;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function structuralPriorVersion(version, runningVersion) {
  const prior = semverParts(version);
  const current = semverParts(runningVersion);
  return Boolean(prior && current) && compareSemver(prior, semverParts("0.4.6")) >= 0 &&
    compareSemver(prior, current) < 0;
}

// Only reviewed Setup runs may identify a locator-bound owner install.
const SETUP_RUNS = Object.freeze({ '0436': '0.4.36', '0445': '0.4.45' });

// A directly extracted Windows package lacks npm's enclosing directory.
// Only the reviewed build under this user's product root qualifies. The
// caller must still prove the exact locator, metadata and server bytes.
export function directWindowsPackage(runtimePath) {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== "win32" || !local || !isAbsolute(local) ||
      typeof runtimePath !== "string" || runtimePath !== resolve(runtimePath)) return null;
  const root = dirname(dirname(runtimePath));
  if (runtimePath !== join(root, "components", "brain-mcp.mjs") || basename(root) !== "package" ||
      !basename(dirname(root)).endsWith("-0.4.80-dc98dfa6b2849d9c") ||
      dirname(dirname(dirname(root))).toLowerCase() !== join(local, "FinancialBrain").toLowerCase()) return null;
  return root;
}

function priorInstallerPackageRoot(runtimePath) {
  if (typeof runtimePath !== "string" || !isAbsolute(runtimePath) ||
      runtimePath !== resolve(runtimePath) ||
      basename(runtimePath) !== "brain-mcp.mjs" || basename(dirname(runtimePath)) !== "components") return null;
  const packageRoot = dirname(dirname(resolve(runtimePath)));
  const nodeModules = dirname(packageRoot);
  // Setup extracts the package directly, without npm's node_modules wrapper.
  // This shape alone grants nothing: the caller must also prove this manifest,
  // the exact Setup marker and the package metadata before it may be replaced.
  const setupVersion = Object.hasOwn(SETUP_RUNS, basename(nodeModules)) ? SETUP_RUNS[basename(nodeModules)] : null;
  if (basename(packageRoot) === 'package' && setupVersion &&
      basename(dirname(nodeModules)) === 'FinancialBrainClient') {
    return { packageRoot, setupRoot: nodeModules, setupVersion, windowsVersion: null, updatePrefix: false };
  }
  if (directWindowsPackage(runtimePath)) {
    return { packageRoot, windowsVersion: "0.4.80", direct: true, updatePrefix: false };
  }
  if (basename(packageRoot) !== "brain-installer" || basename(nodeModules) !== "node_modules") return null;
  const container = dirname(nodeModules);
  const prefix = basename(container).toLowerCase() === "lib" ? dirname(container) : container;
  const prefixShape = basename(prefix).toLowerCase() === "install"
    ? `${basename(dirname(prefix))}/${basename(prefix)}` : basename(prefix);
  const windowsVersion = process.platform === "win32" && prefix === container
    ? WINDOWS_VERSIONED_PREFIX.exec(prefixShape)?.[1] : null;
  const updatePrefix = (prefix !== container && STAMPED_POSIX_PREFIX.test(prefixShape)) ||
    (process.platform === "win32" && prefix === container &&
      (Boolean(windowsVersion) || prefixShape.toLowerCase() === "financialbrain"));
  return updatePrefix || INSTALLER_PREFIX.test(prefixShape) ? { packageRoot, windowsVersion, updatePrefix } : null;
}

export function isInstallerUpdateRuntimePath(runtimePath) {
  return priorInstallerPackageRoot(runtimePath)?.updatePrefix === true;
}

/** A retired absolute path can still identify an exact, locator-bound owner
 * entry. Only the documented versioned prefix directly under this user counts. */
export function recognizedMovedPriorInstallerRuntime(runtimePath, {
  runningVersion, home, localAppData,
} = {}) {
  const location = priorInstallerPackageRoot(runtimePath);
  if (!location || location.direct) return false;
  const container = dirname(dirname(location.packageRoot));
  const prefix = basename(container).toLowerCase() === "lib" ? dirname(container) : container;
  const outsideClaude = process.platform === "win32"
    ? localAppData && dirname(prefix).toLowerCase() === resolve(localAppData).toLowerCase()
    : home && dirname(prefix) === resolve(home);
  const version = location.windowsVersion ?? /^\.financial-brain-v(.+)$/u.exec(basename(prefix))?.[1];
  if (!outsideClaude || !structuralPriorVersion(version, runningVersion)) return false;
  try { lstatSync(runtimePath); }
  catch (error) { return error.code === "ENOENT"; }
  return false;
}

function pathHasNoSymlinks(path) {
  for (let cursor = resolve(path); ; cursor = dirname(cursor)) {
    if (lstatSync(cursor).isSymbolicLink()) return false;
    if (dirname(cursor) === cursor) return true;
  }
}

function sameOpenedFile(before, opened) {
  return before.isFile() && opened.isFile() && before.dev === opened.dev &&
    before.ino === opened.ino && before.uid === opened.uid && before.gid === opened.gid &&
    before.mode === opened.mode && before.size === opened.size && before.nlink === 1 && opened.nlink === 1;
}

/** Read metadata only. Acceptance permits replacing this path, never running it. */
export function recognizedPriorInstallerRuntime(runtimePath, {
  runningVersion, allowStructural = false, manifestPath,
} = {}) {
  const location = priorInstallerPackageRoot(runtimePath);
  if (!location) return false;
  const { packageRoot, windowsVersion, updatePrefix, setupRoot, setupVersion } = location;
  try {
    if (setupRoot) {
      if (!allowStructural || typeof manifestPath !== 'string' ||
          resolve(manifestPath) !== join(setupRoot, 'brain.manifest.json')) return false;
      const marker = join(setupRoot, 'SETUP-OWNED.txt');
      const expectedMarker = Buffer.from(`Financial Brain Setup ${setupVersion}`);
      if (!pathHasNoSymlinks(marker)) return false;
      const before = lstatSync(marker);
      if (!before.isFile() || before.nlink !== 1 || before.size !== expectedMarker.length ||
          (typeof process.getuid === 'function' && before.uid !== process.getuid())) return false;
      const fd = openSync(marker, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        if (!sameOpenedFile(before, fstatSync(fd)) ||
            !readFileSync(fd).equals(expectedMarker)) return false;
      } finally { closeSync(fd); }
    }
    const packageRootStat = lstatSync(packageRoot);
    const runtimeStat = lstatSync(runtimePath);
    const canonicalRuntime = resolve(realpathSync(runtimePath));
    if (!packageRootStat.isDirectory() || packageRootStat.isSymbolicLink() ||
        !runtimeStat.isFile() || runtimeStat.isSymbolicLink() || runtimeStat.nlink !== 1 ||
        runtimeStat.size > 16 * 1024 * 1024 ||
        (typeof process.getuid === "function" &&
          (packageRootStat.uid !== process.getuid() || runtimeStat.uid !== process.getuid())) ||
        !priorInstallerPackageRoot(canonicalRuntime) || !pathHasNoSymlinks(runtimePath)) return false;
    const runtimeFd = openSync(runtimePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let runtimeBytes;
    try {
      const openedRuntime = fstatSync(runtimeFd);
      if (!sameOpenedFile(runtimeStat, openedRuntime)) return false;
      runtimeBytes = readFileSync(runtimeFd);
      if (runtimeBytes.length !== openedRuntime.size) return false;
    } finally {
      closeSync(runtimeFd);
    }
    const packagePath = join(packageRoot, "package.json");
    const before = lstatSync(packagePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 64 * 1024 ||
        (typeof process.getuid === "function" && before.uid !== process.getuid())) return false;
    const fd = openSync(packagePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const opened = fstatSync(fd);
      if (!sameOpenedFile(before, opened)) return false;
      const bytes = readFileSync(fd);
      if (bytes.length !== opened.size) return false;
      const pkg = JSON.parse(bytes.toString("utf8"));
      if (pkg?.name !== "brain-installer" || typeof pkg.version !== "string") return false;
      // Setup can carry a later package than its marker, but never an older one.
      // The structural check below still requires an older-than-updater version.
      if (setupRoot) {
        const carried = semverParts(pkg.version);
        if (!carried || compareSemver(carried, semverParts(setupVersion)) < 0) return false;
      }
      if (windowsVersion && pkg.version !== windowsVersion) return false;
      if (location.direct && (
        createHash("sha256").update(bytes).digest("hex") !== "ed7858a83600e57c3fa59f5f96448fdfdfd28443fc9aabe2dcb83bcb40bd4dca" ||
        createHash("sha256").update(runtimeBytes).digest("hex") !== "9794f836dd7839f7fd1205d31efef8a5ecfa19dc47509a3a55d132c9b99fe841"
      )) return false;
      if (Object.hasOwn(PRIOR_INSTALLER_MCP_RUNTIME_SHA256, pkg.version)) {
        return createHash("sha256").update(runtimeBytes).digest("hex") ===
          PRIOR_INSTALLER_MCP_RUNTIME_SHA256[pkg.version];
      }
      // Later kits have no complete fingerprint catalogue. The caller must
      // prove the exact current owner locator before this bounded replacement.
      // Multiple installed builds can carry the same product version. Only
      // update prefix layouts and the exact owner locator allow that rebind.
      return allowStructural && (structuralPriorVersion(pkg.version, runningVersion) ||
        (updatePrefix && pkg.version === runningVersion));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
