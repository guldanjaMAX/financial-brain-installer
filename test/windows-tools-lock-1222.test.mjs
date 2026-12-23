import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { activateWindowsUpdatePrefix, planWindowsUpdatePrefix, restoreWindowsUpdatePrefix } from "../operations/windows-update-prefix.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";

const windows = { skip: process.platform !== "win32" && "only Windows refuses to move a folder with an open file", timeout: 60_000 };
const digest = "a".repeat(64);
const files = ["brain.mjs", "components/brain-mcp.mjs", "operations/daily-refresh-run.mjs"];

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "tools-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const local = join(home, "AppData", "Local");
  const prefix = join(local, `FinancialBrain-v${CURRENT_VERSION}`);
  const candidate = join(local, `.financial-brain-stage-${CURRENT_VERSION}-fixture`);
  const install = (root, text) => {
    const pkg = join(root, "node_modules", "brain-installer");
    for (const file of files) {
      mkdirSync(dirname(join(pkg, file)), { recursive: true });
      writeFileSync(join(pkg, file), text);
    }
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "brain-installer", version: CURRENT_VERSION }));
  };
  install(candidate, "// new tools\n");
  writeFileSync(join(candidate, ".brain-package-sha256"), digest);
  const plan = () => planWindowsUpdatePrefix({ prefix, localAppData: local, version: CURRENT_VERSION, expectedSha256: digest });
  const tool = root => join(root, "node_modules", "brain-installer", "brain.mjs");
  return { home, prefix, candidate, install, plan, tool };
}

// A second program, as a virus scan does, reads one new file for a moment.
async function readFor(path, milliseconds) {
  const reader = spawn(process.execPath, ["-e", `const fs=require("node:fs");const fd=fs.openSync(process.argv[1],"r");
    process.stdout.write("open");setTimeout(()=>fs.closeSync(fd),${milliseconds});`, path],
  { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  await once(reader.stdout, "data");
  return once(reader, "exit");
}

test("a virus scan of a new file only delays the switch to the new tools", windows, async t => {
  const f = fixture(t);
  const plan = f.plan();
  const done = readFor(f.tool(f.candidate), 1_500);
  await new Promise(resolve => setTimeout(resolve, 400));
  const started = Date.now();
  assert.equal(activateWindowsUpdatePrefix(plan, f.candidate).verified, true);
  assert.ok(Date.now() - started > 300, "the switch met a real Windows lock and waited for it");
  assert.equal(readFileSync(f.tool(f.prefix), "utf8"), "// new tools\n");
  assert.equal(existsSync(f.candidate), false);
  await done;
});

test("a scan during the way back only delays the old tools", windows, async t => {
  const f = fixture(t);
  f.install(f.prefix, "// old tools\n");
  const { receipt } = activateWindowsUpdatePrefix(f.plan(), f.candidate);
  const done = readFor(f.tool(f.prefix), 1_500);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(restoreWindowsUpdatePrefix(receipt).verified, true);
  assert.equal(readFileSync(f.tool(f.prefix), "utf8"), "// old tools\n");
  await done;
});

test("a lock that does not end keeps the old tools and tells the owner to try again", t => {
  const f = fixture(t);
  f.install(f.prefix, "// old tools\n");
  const request = join(f.home, "plan.json");
  writeFileSync(request, JSON.stringify(f.plan()));
  // The new folder stays locked. The wait itself is skipped, only its number is counted.
  const preload = join(f.home, "locked.mjs");
  writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    Object.defineProperty(process, "platform", { value: "win32" });
    const rename = fs.renameSync; let waits = 0;
    fs.renameSync = (from, to) => { if (String(from).includes(".financial-brain-stage-")) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return rename(from, to); };
    Atomics.wait = () => { waits++; return "timed-out"; };
    process.on("exit", () => console.log("waits " + waits));
    syncBuiltinESMExports();`);
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href,
    fileURLToPath(new URL("../operations/windows-update-prefix.mjs", import.meta.url)), "activate", request, f.candidate],
  { encoding: "utf8", env: cliTestEnvironment(f.home), windowsHide: true });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /waits [0-9]+/u);
  assert.match(run.stderr, /Another program, often a virus scan, is still using the new Brain tools\. Wait ten minutes, then start the update again\./u);
  assert.doesNotMatch(run.stderr, /Ask your installer/u, "nothing is broken, so nobody needs to review it");
  assert.match(run.stdout, /waits (?:[1-9]\d+)/u, "it waited before it gave up");
  assert.equal(readFileSync(f.tool(f.prefix), "utf8"), "// old tools\n", "the old tools are back in place");
});
