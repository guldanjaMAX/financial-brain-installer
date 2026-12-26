import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";

// The real Windows step runs with PowerShell and real files. Only the two
// Windows folders and npm are made up, as in windows-update-prefix.test.mjs.
test("a failed Windows try does not leave a full copy of the tools behind", {
  skip: process.platform !== "win32" && "the public step runs on Windows PowerShell", timeout: 60_000,
}, t => {
  const home = mkdtempSync(join(tmpdir(), "tools-leftover-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const local = join(home, "AppData", "Local"), runtime = join(home, "runtime");
  mkdirSync(local, { recursive: true });
  mkdirSync(join(runtime, "node_modules", "npm", "bin"), { recursive: true });
  copyFileSync(process.execPath, join(runtime, "node.exe"));
  writeFileSync(join(runtime, "npm.cmd"), "@echo off\r\n");
  // npm ends well, but one needed file is gone: a virus scan took it away.
  writeFileSync(join(runtime, "node_modules", "npm", "bin", "npm-cli.js"), `
    const fs=require("node:fs"),path=require("node:path");
    const root=path.join(process.argv[process.argv.indexOf("--prefix")+1],"node_modules","brain-installer");
    fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,"brain.mjs"),"");
    fs.writeFileSync(path.join(root,"package.json"),${JSON.stringify(JSON.stringify({ name: "brain-installer", version: CURRENT_VERSION }))});`);
  const archive = join(home, "fixture.tgz");
  writeFileSync(archive, "made-up archive");
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const helper = join(home, "invoke-public-npm-install.ps1");
  writeFileSync(helper, readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8")
    .replaceAll("[Environment]::GetFolderPath('LocalApplicationData')", quote(local))
    .replaceAll("[Environment]::GetFolderPath('UserProfile')", quote(home)));
  const environment = cliTestEnvironment(home);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const run = spawnSync(join(environment.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "-Version", CURRENT_VERSION,
      "-Archive", archive, "-ExpectedSha256", createHash("sha256").update(readFileSync(archive)).digest("hex"),
      "-Update", "-ClaudeCode", "-OutsidePackage",
    ], { encoding: "utf8", windowsHide: true, env: { ...environment, PATH: `${runtime};${environment.PATH}` } });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /PUBLIC_NPM_REFUSED installed_tools_unreadable/u, "the same stop as before");
    assert.deepEqual(readdirSync(home).filter(name => name.startsWith(".financial-brain-stage-")), [],
      `try ${attempt} leaves nothing behind on the disk`);
  }
});
test("every attempted tools install tracks its own staging directory through the guarded cleanup", () => {
  const script = readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8");
  const stage = script.indexOf('$candidate = Join-Path $stageRoot (".financial-brain-stage-');
  const install = script.indexOf('$npmExit = Invoke-ReleaseNpm', stage);
  const cleanup = script.indexOf('if ($firstLoader -and [IO.Directory]::Exists($firstLoader))', install);
  assert.ok(stage >= 0 && install > stage && cleanup > install, "found the staging, install and cleanup paths");
  assert.match(script.slice(stage, install), /^\s*\$firstLoader = \$candidate\s*$/mu);
  assert.match(script.slice(cleanup), /\$owned -ceq \$firstLoader[^]*ReparsePoint[^]*Confirm-PhysicalToolsFolder \$owned[^]*Remove-Item -LiteralPath \$owned/u);
});
