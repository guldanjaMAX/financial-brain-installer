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
