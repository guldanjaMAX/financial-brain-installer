import "./helpers/credential-helper-guard.cjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reportAnticipatedCliFailure } from "../brain.mjs";
import { readStableSelection } from "../operations/stable-launcher.mjs";
import { activateStableRuntime } from "../operations/stable-runtime.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

// The new tools are copied into the owner's folder. Before, that copy came
// after the online Brain had changed, so a full disk stopped a half-done update.
for (const [name, error] of [
  ["Mac", { code: "ENOSPC", message: "ENOSPC: no space left on device, cp" }],
  // For a failed folder copy Node gives the Windows number, but reads the name from another list.
  ["Windows", { code: "EINPROGRESS", errno: 112, message: "EINPROGRESS, There is not enough space on the disk." }],
]) test(`a full ${name} disk stops the update before the online Brain changes`, async t => {
  const f = updateFixture(t, { installedVersion: "0.4.80", acceptanceOptions: { healthyRetrieval: true } });
  let copies = 0;
  Object.assign(f.options, { pendingUpdateRecovery: true, updateProgressOptions: { home: f.root, windowsAcl() {} }, stageStableRuntime: () => {
    copies++;
    throw Object.assign(new Error(error.message), error);
  } });
  const manifest = readFileSync(f.manifestPath, "utf8");
  let failure;
  try { await f.run(); } catch (caught) { failure = caught; }
  assert.deepEqual(f.events.filter(event => /^(?:deploy|migration|daily:false)/u.test(event)), [], "nothing online and no daily import was touched");
  assert.equal(copies, 1, "the copy is the first thing that can fail");
  assert.equal(f.workerVersion(), "0.4.80");
  assert.equal(f.state().enabled, true, "daily imports keep running");
  assert.equal(f.transaction(), null);
  assert.equal(readFileSync(f.manifestPath, "utf8"), manifest);
  const output = [];
  assert.equal(reportAnticipatedCliFailure(failure, { write: line => output.push(line) }), true);
  assert.deepEqual(output, ["This computer's disk is full, so the update did not start. Free at least 1 GB, then run the update again."]);
});

test("the copied tools wait beside the old ones until the online part is ready", t => {
  const home = mkdtempSync(join(tmpdir(), "tools-wait-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const platform = process.platform === "win32" ? "win32" : "darwin";
  const environment = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_NO_WRANGLER_LOGIN: "1" };
  const install = version => {
    const root = join(home, version, "node_modules", "brain-installer");
    for (const folder of ["components", "operations"]) mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version }));
    writeFileSync(join(root, "brain.mjs"), `console.log(${JSON.stringify(version)});`);
    writeFileSync(join(root, "components", "brain-mcp.mjs"), "");
    writeFileSync(join(root, "operations", "daily-refresh-run.mjs"), "");
    return root;
  };
  const bin = join(home, ".brain", "bin");
  const chosen = () => readStableSelection(bin).current.split("-")[0];
  const copies = () => readdirSync(join(bin, "releases")).map(name => name.split("-")[0]).sort();
  activateStableRuntime({ environment, platform, runtimeRoot: install("1.0.0") });
  const next = install("1.0.1");
  assert.equal(activateStableRuntime({ environment, platform, runtimeRoot: next, stageOnly: true }), null);
  assert.deepEqual(copies(), ["1.0.0", "1.0.1"], "the checked copy is there");
  assert.equal(chosen(), "1.0.0", "Claude and the daily import still start the old tools");
  activateStableRuntime({ environment, platform, runtimeRoot: next });
  assert.equal(chosen(), "1.0.1");
  assert.deepEqual(copies(), ["1.0.0", "1.0.1"], "no second copy was made");
});
