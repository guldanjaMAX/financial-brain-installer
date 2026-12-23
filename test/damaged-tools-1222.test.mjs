import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readStableSelection } from "../operations/stable-launcher.mjs";
import { activateStableRuntime } from "../operations/stable-runtime.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";

// The power goes out right after the tools were copied. The folder is there,
// but a file in it is empty. Every later try used to stop at this folder.
test("a damaged copy of the tools is replaced on the next try", t => {
  const home = mkdtempSync(join(tmpdir(), "damaged-copy-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const environment = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_NO_WRANGLER_LOGIN: "1" };
  const root = join(home, "new", "node_modules", "brain-installer");
  for (const folder of ["components", "operations"]) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version: "1.0.1" }));
  writeFileSync(join(root, "brain.mjs"), "console.log('1.0.1');");
  writeFileSync(join(root, "components", "brain-mcp.mjs"), "// the Claude connection\n");
  writeFileSync(join(root, "operations", "daily-refresh-run.mjs"), "// the daily import\n");
  const activate = () => activateStableRuntime({ environment, runtimeRoot: root, platform: process.platform === "win32" ? "win32" : "darwin" });
  const launcher = activate();
  const bin = join(home, ".brain", "bin"), copy = join(bin, "releases", readStableSelection(bin).current);
  writeFileSync(join(copy, "components", "brain-mcp.mjs"), "");
  assert.equal(activate(), launcher, "the next try goes on");
  assert.equal(readFileSync(join(copy, "components", "brain-mcp.mjs"), "utf8"), "// the Claude connection\n");
  assert.equal(readdirSync(join(bin, "releases")).filter(name => name.includes(".damaged-")).length, 1, "the damaged copy is kept beside it");
  assert.equal(activate(), launcher);
  assert.equal(readdirSync(join(bin, "releases")).length, 2, "a sound copy is not copied again");
});

test("the Windows step installs tools again when the saved ones do not start", {
  skip: process.platform !== "win32" && "the public step runs on Windows PowerShell", timeout: 60_000,
}, t => {
  const home = mkdtempSync(join(tmpdir(), "damaged-tools-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const local = join(home, "AppData", "Local"), runtime = join(home, "runtime"), npmLog = join(home, "npm-ran");
  const prefix = join(local, `FinancialBrain-v${CURRENT_VERSION}`), tools = join(prefix, "node_modules", "brain-installer");
  for (const folder of ["components", "operations"]) mkdirSync(join(tools, folder), { recursive: true });
  const archive = join(home, "fixture.tgz");
  writeFileSync(archive, "made-up archive");
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  // A checked folder from an earlier try. One of its files is empty now.
  const metadata = JSON.stringify({ name: "brain-installer", version: CURRENT_VERSION, type: "module" });
  writeFileSync(join(prefix, ".brain-package-sha256"), hash);
  writeFileSync(join(tools, "package.json"), metadata);
  writeFileSync(join(tools, "brain.mjs"), "import { ready } from './operations/part.mjs'; console.log(ready);");
  for (const file of ["operations/part.mjs", "operations/daily-refresh-run.mjs", "components/brain-mcp.mjs"]) writeFileSync(join(tools, file), "");
  const cli = `import {existsSync,writeFileSync} from "node:fs"; const marker=${JSON.stringify(join(home, "updated"))};
    if(process.argv.includes("--version")) console.log(${JSON.stringify(CURRENT_VERSION)});
    else if(process.argv.includes("--windows-public-check")) process.exit(existsSync(marker)?0:3);
    else {writeFileSync(marker,"done");console.log("Done.");}`;
  mkdirSync(join(runtime, "node_modules", "npm", "bin"), { recursive: true });
  copyFileSync(process.execPath, join(runtime, "node.exe"));
  writeFileSync(join(runtime, "npm.cmd"), "@echo off\r\n");
  writeFileSync(join(runtime, "node_modules", "npm", "bin", "npm-cli.js"), `
    const fs=require("node:fs"),path=require("node:path");
    fs.writeFileSync(${JSON.stringify(npmLog)},"called");
    const root=path.join(process.argv[process.argv.indexOf("--prefix")+1],"node_modules","brain-installer");
    for(const name of ["brain.mjs","components/brain-mcp.mjs","operations/daily-refresh-run.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});
      fs.writeFileSync(path.join(root,name),name==="brain.mjs"?${JSON.stringify(cli)}:"");
    }
    fs.writeFileSync(path.join(root,"package.json"),${JSON.stringify(metadata)});`);
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const helper = join(home, "invoke-public-npm-install.ps1");
  // Only the two Windows folders and npm are made up, as in windows-update-prefix.test.mjs.
  writeFileSync(helper, readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8")
    .replaceAll("[Environment]::GetFolderPath('LocalApplicationData')", quote(local))
    .replaceAll("[Environment]::GetFolderPath('UserProfile')", quote(home)));
  const environment = cliTestEnvironment(home);
  const run = spawnSync(join(environment.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "-Version", CURRENT_VERSION,
    "-Archive", archive, "-ExpectedSha256", hash, "-Update", "-ClaudeCode", "-OutsidePackage",
  ], { encoding: "utf8", windowsHide: true, env: { ...environment, PATH: `${runtime};${environment.PATH}` } });
  assert.doesNotMatch(run.stderr, /PUBLIC_NPM_REFUSED/u, "the owner is not sent away with the same broken folder");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(existsSync(npmLog), true, "fresh tools were installed");
  assert.match(run.stdout, /Done\./u);
});
