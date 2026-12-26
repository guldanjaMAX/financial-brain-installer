import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as prior from "../operations/mcp-prior-runtime.mjs";
import { activateStableRuntime } from "../operations/stable-runtime.mjs";
import { planWindowsUpdatePrefix, activateWindowsUpdatePrefix } from "../operations/windows-update-prefix.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";

function owner(t) {
  const home = mkdtempSync(join(tmpdir(), "Taylor & Jo-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

// Windows PowerShell 5.1 is the shell the public update helper runs in.
for (const name of ["windows-claude-long-path", "windows-release-path"]) {
  test(`Windows PowerShell accepts ${name}`, { skip: process.platform !== "win32", timeout: 120_000 }, () => {
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const run = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      fileURLToPath(new URL(`./${name}.test.ps1`, import.meta.url))], { encoding: "utf8", windowsHide: true });
    assert.equal(run.status, 0, run.stderr || run.error?.message);
  });
}

test("a matching directory tag alone cannot authorize replacing a direct server", { skip: process.platform !== "win32" }, t => {
  const local = owner(t);
  const saved = process.env.LOCALAPPDATA;
  t.after(() => { if (saved === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved; });
  process.env.LOCALAPPDATA = local;
  const root = join(local, "FinancialBrain", "unit", "tools-0.4.80-dc98dfa6b2849d9c", "package");
  const server = join(root, "components", "brain-mcp.mjs");
  mkdirSync(join(root, "components"), { recursive: true });
  writeFileSync(server, "throw Error('do not run')");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version: "0.4.80" }));
  assert.equal(prior.directWindowsPackage(server), root);
  assert.equal(prior.directWindowsPackage(server.replace("FinancialBrain", "Different")), null);
  assert.equal(prior.directWindowsPackage(server.replace("dc98", "0000")), null);
  assert.equal(prior.recognizedPriorInstallerRuntime(server, { runningVersion: CURRENT_VERSION, allowStructural: true }), false);
  assert.equal(prior.isInstallerUpdateRuntimePath(server), false);
  rmSync(server);
  assert.equal(prior.recognizedMovedPriorInstallerRuntime(server, { runningVersion: CURRENT_VERSION, localAppData: local }), false);
});

test("first activation refuses unreviewed rollback bytes before switching", { skip: process.platform !== "win32" }, t => {
  const home = owner(t);
  const root = join(home, "node_modules", "brain-installer");
  const previous = join(home, "old");
  mkdirSync(previous);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(previous, "package.json"), JSON.stringify({ name: "brain-installer", version: "0.4.80" }));
  assert.throws(() => activateStableRuntime({ home, runtimeRoot: root, rollbackPackage: previous, stageOnly: true }),
    /previous Brain tools do not match/);
  assert.equal(existsSync(join(home, ".brain", "bin", "current-version.json")), false);
});

test("an ampersand in a Windows release path stays inside the batch assignment", t => {
  const localAppData = owner(t);
  const version = CURRENT_VERSION, expectedSha256 = "c".repeat(64);
  const prefix = join(localAppData, "FinancialBrain-v" + version);
  const input = { prefix, version, expectedSha256, localAppData };
  const candidate = join(localAppData, ".financial-brain-stage-" + version + "-test");
  const pkg = join(candidate, "node_modules", "brain-installer");
  for (const part of ["components", "operations"]) mkdirSync(join(pkg, part), { recursive: true });
  for (const path of ["brain.mjs", "components/brain-mcp.mjs", "operations/daily-refresh-run.mjs"]) {
    writeFileSync(join(pkg, path), "throw Error('do not run')");
  }
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "brain-installer", version }));
  writeFileSync(join(candidate, ".brain-package-sha256"), expectedSha256);
  const batch = "GOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n";
  writeFileSync(join(candidate, "brain.cmd"), batch);
  activateWindowsUpdatePrefix(planWindowsUpdatePrefix(input), candidate);
  assert.equal(readFileSync(join(prefix, "brain.cmd"), "utf8"), batch.replace("dp0=%~dp0", '"dp0=%~dp0"'));
  assert.equal(planWindowsUpdatePrefix(input).action, "reuse");
  writeFileSync(join(prefix, "brain.cmd"), batch);
  assert.equal(planWindowsUpdatePrefix(input).action, "stage");
});
