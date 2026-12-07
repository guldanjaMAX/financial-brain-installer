import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const revisionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-[a-f0-9]{64}$/u;
export const stableEntries = Object.freeze({
  cli: "brain.mjs",
  daily: "operations/daily-refresh-run.mjs",
  mcp: "components/brain-mcp.mjs",
});

export function readStableSelection(bin) {
  const path = join(bin, "current-version.json");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512) throw new Error("unsafe launcher selection");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const selection = JSON.parse(readFileSync(path, "utf8"));
  if (!revisionPattern.test(selection?.current) ||
      (selection.previous !== null && !revisionPattern.test(selection.previous)) ||
      selection.current === selection.previous) throw new Error("invalid launcher selection");
  return selection;
}

export function stableReleasePath(bin, revision) {
  if (!revisionPattern.test(revision)) throw new Error("invalid launcher revision");
  const releases = join(bin, "releases");
  const runtime = join(releases, revision);
  for (const dir of [dirname(bin), bin, releases, runtime]) {
    if (!lstatSync(dir).isDirectory()) throw new Error("unsafe launcher directory");
  }
  const metadata = join(runtime, "package.json");
  if (!lstatSync(metadata).isFile()) throw new Error("unsafe launcher package");
  const pkg = JSON.parse(readFileSync(metadata, "utf8"));
  if (pkg.name !== "brain-installer" || pkg.version !== revision.split("-", 1)[0]) {
    throw new Error("launcher version did not match its package");
  }
  return runtime;
}

export function stableEntryPath(bin, revision, entry) {
  const runtime = stableReleasePath(bin, revision);
  const path = join(runtime, stableEntries[entry]);
  if (!lstatSync(dirname(path)).isDirectory() || !lstatSync(path).isFile()) {
    throw new Error("launcher entry is unavailable");
  }
  return path;
}

// The installed copy is self-contained and never imports through a mutable
// package prefix. One pointer read pins the runtime for this entire process.
const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  try {
    const bin = dirname(here);
    const selection = readStableSelection(bin);
    if (!selection) throw new Error("launcher selection is unavailable");
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--rollback") {
      const cli = stableEntryPath(bin, selection.current, "cli");
      const { rollbackStableRuntime } = await import(pathToFileURL(join(dirname(cli), "operations/stable-runtime.mjs")));
      rollbackStableRuntime(bin, selection);
    } else {
      const mode = args.length === 0 ? "mcp" : args[0] === "run" ? "daily" : args[0] === "--version" ? "cli" : null;
      if (!mode) throw new Error("unknown launcher operation");
      const target = stableEntryPath(bin, selection.current, mode);
      process.argv[1] = target;
      await import(pathToFileURL(target));
    }
  } catch {
    console.error("The Financial Brain launcher could not start the selected tools. Rerun the approved update to repair them.");
    process.exitCode = 1;
  }
}
