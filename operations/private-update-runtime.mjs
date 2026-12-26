import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { PackageBundleVerificationError, readStableRegularFile } from "./package-bundle-verifier.mjs";

// Seen on Windows 11 on 2026-12-24: up to six seconds after a program file is
// copied, Windows security writes a mark of its own onto it
// ($KERNEL.PURGE.SEC.FILEHASH). No byte changes, but the file's change time
// moves, and a read that overlaps it is refused. A virus scanner can also hold
// a file for a moment. Such a file is read again after a short wait. A read
// counts only if nothing about the file moved during it, exactly as before.
const CALM_WAITS_MS = [25, 100, 250, 500, 1_000, 2_000];
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readCalmly(path, root, sleep) {
  for (let attempt = 0; ; attempt++) {
    try { return readStableRegularFile(path, { root }); }
    catch (error) {
      if (!(error instanceof PackageBundleVerificationError)) throw error;
      if (attempt === CALM_WAITS_MS.length) {
        throw Object.assign(new Error("a Brain program file did not hold still while it was read", { cause: error }),
          { code: "RUNTIME_FILE_BUSY" });
      }
      sleep(CALM_WAITS_MS[attempt]);
    }
  }
}

/** Hash the whole prior runtime, including old-only modules, before replacement. */
export function privateRuntimeInventory(root, { sleep = sleepSync } = {}) {
  const rows = [];
  function walk(directory, prefix = "") {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), relative = prefix + name, info = lstatSync(path);
      if (info.isSymbolicLink()) {
        if (!realpathSync(path).startsWith(root + sep)) throw new Error("runtime link escapes its package");
        rows.push({ path: relative, link: readlinkSync(path) });
      } else if (info.isDirectory()) {
        rows.push({ path: relative, directory: true });
        walk(path, relative + "/");
      } else if (info.isFile() && info.nlink === 1) {
        const bytes = info.size === 0 ? Buffer.alloc(0) : readCalmly(path, root, sleep);
        rows.push({ path: relative, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      } else throw new Error("runtime contains an unsafe entry");
    }
  }
  walk(root);
  return JSON.stringify(rows);
}
