import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const claudeFamily = "Claude_pzs8sxrjxfjjc";
const prefixPattern = /^FinancialBrain(?:-v(\d+\.\d+\.\d+))?$/iu;
const windowsPath = value => value.replaceAll("/", "\\").toLowerCase();

function regularPath(path, type) {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat[type]() &&
      windowsPath(realpathSync.native(path)) === windowsPath(path);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function windowsClaudeCacheRoot(localAppData) {
  return join(localAppData, "Packages", claudeFamily, "LocalCache", "Local");
}

function configReferences(value, path) {
  if (typeof value === "string") return windowsPath(value).includes(windowsPath(path));
  return value !== null && typeof value === "object" &&
    Object.values(value).some(value => configReferences(value, path));
}

/** Quarantine only physical installer package copies. The ordinary prefix
 * and every other Claude file stay outside the rename boundary. */
export function verifyWindowsPublicUpdateShadows(desired, configs, {
  localAppData = process.env.LOCALAPPDATA, quarantine = false,
} = {}) {
  if (!localAppData) throw new Error("Windows LocalAppData is unavailable");
  const prefix = dirname(dirname(dirname(dirname(desired.installerServerPath ?? desired.args[0]))));
  const target = basename(prefix);
  if (!prefixPattern.test(target) || windowsPath(dirname(prefix)) !== windowsPath(localAppData)) {
    throw new Error("The selected Windows runtime is not in the owner tools prefix");
  }
  const cache = windowsClaudeCacheRoot(localAppData);
  let entries;
  try { entries = readdirSync(cache, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!regularPath(cache, "isDirectory")) throw new Error("The Claude LocalCache location is unverified");
  for (const entry of entries) {
    const match = prefixPattern.exec(entry.name);
    if (!match) continue;
    const active = join(cache, entry.name);
    const targetShadow = entry.name.toLowerCase() === target.toLowerCase();
    const runtime = join(active, "node_modules", "brain-installer");
    const metadata = join(runtime, "package.json");
    const installer = entry.isDirectory() && regularPath(active, "isDirectory") &&
      regularPath(metadata, "isFile") && lstatSync(metadata).size <= 64 * 1024 &&
      regularPath(join(runtime, "brain.mjs"), "isFile") &&
      regularPath(join(runtime, "components", "brain-mcp.mjs"), "isFile");
    let pkg;
    if (installer) {
      try { pkg = JSON.parse(readFileSync(metadata, "utf8")); } catch { }
    }
    const owned = pkg?.name === "brain-installer" && /^\d+\.\d+\.\d+$/u.test(pkg.version) &&
      (!match[1] || pkg.version === match[1]);
    if (!owned || configs.some(config => configReferences(config, active))) {
      if (targetShadow) throw new Error("The target Claude LocalCache shadow is still active or unverified");
      continue;
    }
    if (!quarantine) throw new Error("An installer tools shadow remains in Claude LocalCache");
    renameSync(active, `${active}.quarantine-${randomBytes(8).toString("hex")}`);
    try {
      lstatSync(active);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error("The Claude LocalCache shadow remains after quarantine");
  }
}
