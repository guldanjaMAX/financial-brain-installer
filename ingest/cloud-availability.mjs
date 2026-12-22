import { LOCAL_CHECK_MS, runLocalCheck } from "../operations/local-check.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { win32 } from "node:path";
import { readFileSync } from "node:fs";

const WINDOWS_HELPER = fileURLToPath(new URL("./cloud-metadata.ps1", import.meta.url));
const RECALL = 0x1000 | 0x40000 | 0x400000;
const SF_DATALESS = 0x40000000;

/** Availability comes from metadata, never allocated size or pinning intent. */
export function cloudAvailability(metadata, platform) {
  if (platform === "win32") {
    const attributes = metadata?.attributes;
    const tag = metadata?.reparseTag ?? 0;
    if (!Number.isInteger(attributes) || attributes < 0 || attributes > 0xffffffff ||
        !Number.isInteger(tag) || tag < 0 || tag > 0xffffffff) throw new Error("invalid cloud metadata");
    const reparse = (attributes & 0x400) !== 0;
    // Only the non-redirecting Cloud Files tag family may pass Node's generic
    // reparse/link classification. Junctions and symbolic links stay excluded.
    const cloudPlaceholder = reparse && ((tag & 0xffff0fff) >>> 0) === 0x9000001a;
    const directory = (attributes & 0x10) !== 0;
    // A Cloud Files folder can have recall flags while holding resident
    // children. Enumerate its namespace within the walk budget; each child's
    // own metadata must still pass before any content handle is opened.
    return { waiting: (attributes & RECALL) !== 0 && !(cloudPlaceholder && directory), cloudPlaceholder,
      directory, redirected: reparse && !cloudPlaceholder };
  }
  if (platform === "darwin") {
    if (!Number.isInteger(metadata?.flags) || metadata.flags < 0 || metadata.flags > 0xffffffff) {
      throw new Error("invalid cloud metadata");
    }
    return { waiting: (metadata.flags & SF_DATALESS) !== 0, cloudPlaceholder: false };
  }
  return { waiting: false, cloudPlaceholder: false };
}

/** Only OS metadata tools run here. Paths travel as data, never shell text. */
export function nativeCloudMetadata(paths, { platform = process.platform, spawn = spawnSync } = {}) {
  if (!paths.length) return [];
  if (platform !== "win32" && platform !== "darwin") return paths.map(() => ({}));
  let result;
  if (platform === "win32") {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    // Fixed product code, with paths only on stdin. An inline command avoids
    // requiring permission to execute a downloaded .ps1, without changing the
    // owner's execution policy or accepting a caller-supplied command.
    const script = readFileSync(WINDOWS_HELPER, "utf8");
    result = runLocalCheck(spawn, win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        input: JSON.stringify(paths).replace(/[^\x00-\x7f]/g,
          character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`),
        encoding: "utf8", windowsHide: true,
        env: { SystemRoot: systemRoot, WINDIR: systemRoot,
          ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          ...(process.env.TMP ? { TMP: process.env.TMP } : {}) }, timeout: LOCAL_CHECK_MS,
        maxBuffer: Math.max(16_384, paths.length * 128),
      });
  } else {
    // BSD stat uses lstat unless -L is supplied. %f is st_flags, including
    // SF_DATALESS; neither stat nor this helper opens the data fork.
    result = runLocalCheck(spawn, "/usr/bin/stat", ["-f", "%f", "--", ...paths], {
      encoding: "utf8", env: {}, timeout: LOCAL_CHECK_MS, maxBuffer: Math.max(16_384, paths.length * 32),
    });
  }
  if (result.error || result.status !== 0) throw new Error("cloud metadata unavailable");
  const rows = platform === "win32" ? JSON.parse(result.stdout) : result.stdout.trim().split(/\r?\n/u)
    .map(value => /^\d+$/u.test(value) ? { flags: Number(value) } : null);
  if (!Array.isArray(rows) || rows.length !== paths.length) throw new Error("cloud metadata incomplete");
  return rows;
}

export function createCloudAvailabilityReader({ platform = process.platform, readMetadata, readManyMetadata } = {}) {
  const unavailable = () => ({ waiting: true, metadataUnavailable: true, cloudPlaceholder: false });
  const classify = metadata => {
    try { return cloudAvailability(metadata, platform); } catch { return unavailable(); }
  };
  const many = paths => {
    try {
      const rows = readManyMetadata ? readManyMetadata(paths)
        : readMetadata ? paths.map(path => { try { return readMetadata(path); } catch { return null; } })
        : nativeCloudMetadata(paths, { platform });
      if (!Array.isArray(rows) || rows.length !== paths.length) return paths.map(unavailable);
      return rows.map(classify);
    } catch { return paths.map(unavailable); }
  };
  const reader = path => many([path])[0];
  reader.many = many;
  return reader;
}
