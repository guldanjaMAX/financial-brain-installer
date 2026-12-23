import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CURRENT_VERSION, PREVIOUS_VERSION } from "./helpers/package-version.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

// Import the production helper lazily: the before-fix probe must fail on the
// absent repair path rather than quietly exercising a test implementation.
const repair = () => import("../operations/windows-update-prefix.mjs");
const digest = "a".repeat(64);
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "update-prefix-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const local = join(home, "AppData", "Local");
  mkdirSync(local, { recursive: true });
  const prefix = join(local, `FinancialBrain-v${CURRENT_VERSION}`);
  const candidate = join(local, `.financial-brain-stage-${CURRENT_VERSION}-fixture`);
  function install(root, version = CURRENT_VERSION) {
    const pkg = join(root, "node_modules", "brain-installer");
    for (const file of ["brain.mjs", "components/brain-mcp.mjs", "operations/daily-refresh-run.mjs"]) {
      mkdirSync(dirname(join(pkg, file)), { recursive: true });
      writeFileSync(join(pkg, file), "throw new Error('staged tools must never run during inspection');\n");
    }
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "brain-installer", version, bin: { brain: "./brain.mjs" } }));
  }
  function inventory(path, relative = "") {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
      const child = join(path, entry.name);
      const key = `${relative}/${entry.name}`;
      return entry.isDirectory() ? inventory(child, key) : [[key, createHash("sha256").update(readFileSync(child)).digest("hex")]];
    });
  }
  return { home, local, prefix, candidate, install, inventory,
    input: { prefix, localAppData: local, version: CURRENT_VERSION, expectedSha256: digest } };
}

for (const defect of ["unstamped-leftover", "different-stamp", "mixed-version"]) {
  test(`Windows staged ${defect} is rebuilt and rollback preserves every original byte`, async t => {
    const f = fixture(t);
    f.install(f.prefix, defect === "mixed-version" ? PREVIOUS_VERSION : CURRENT_VERSION);
    writeFileSync(join(f.prefix, "interrupted.txt"), Buffer.from([0, 255, 17, 13, 10]));
    if (defect === "different-stamp") writeFileSync(join(f.prefix, ".brain-package-sha256"), "b".repeat(64));
    const before = f.inventory(f.prefix);
    const { planWindowsUpdatePrefix, activateWindowsUpdatePrefix, restoreWindowsUpdatePrefix } = await repair();
    const plan = planWindowsUpdatePrefix(f.input);
    assert.equal(plan.action, "stage", "the real ownership decision authorizes a fresh install");
    assert.deepEqual(f.inventory(f.prefix), before, "preflight is read only");
    f.install(f.candidate);
    writeFileSync(join(f.candidate, ".brain-package-sha256"), digest);
    const result = activateWindowsUpdatePrefix(plan, f.candidate);
    assert.equal(result.verified, true);
    assert.deepEqual(f.inventory(result.backup), before, "the entire old folder remains available");
    writeFileSync(join(f.prefix, `.brain-update-${"1".repeat(64)}`), "2".repeat(64));
    assert.equal(restoreWindowsUpdatePrefix(result.receipt).verified, true);
    assert.deepEqual(f.inventory(f.prefix), before, "rollback restores exact bytes, including opaque residue");
  });
}

test("Windows staged foreign package stops before rename or install", async t => {
  const f = fixture(t);
  f.install(f.prefix);
  const pkg = join(f.prefix, "node_modules", "brain-installer", "package.json");
  writeFileSync(pkg, JSON.stringify({ name: "other-package", version: CURRENT_VERSION }));
  const before = f.inventory(f.prefix);
  const { planWindowsUpdatePrefix } = await repair();
  let decisions = 0;
  assert.throws(() => { decisions++; planWindowsUpdatePrefix(f.input); },
    /Ask your installer to review the other app's tools folder before updating your Brain\./u);
  assert.equal(decisions, 1);
  assert.deepEqual(f.inventory(f.prefix), before);
  assert.equal(existsSync(f.candidate), false);
});

test("a newer tools package is preserved rather than replaced by an older updater", async t => {
  const f = fixture(t);
  f.install(f.prefix, "99.0.0");
  const before = f.inventory(f.prefix);
  const { planWindowsUpdatePrefix } = await repair();
  assert.throws(() => planWindowsUpdatePrefix(f.input), /newer Brain tools/u);
  assert.deepEqual(f.inventory(f.prefix), before);
});

test("the prefix CLI gives a plain sentence without echoing malformed package bytes", async t => {
  const f = fixture(t);
  const { planWindowsUpdatePrefix } = await repair();
  const plan = planWindowsUpdatePrefix(f.input);
  assert.equal(plan.action, "stage", "the ownership decision reached the fresh stage path");
  f.install(f.candidate);
  writeFileSync(join(f.candidate, ".brain-package-sha256"), digest);
  writeFileSync(join(f.candidate, "node_modules", "brain-installer", "package.json"), "PRIVATE_FIXTURE_MARKER malformed metadata");
  const request = join(f.home, "plan.json");
  writeFileSync(request, JSON.stringify(plan));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../operations/windows-update-prefix.mjs", import.meta.url)), "activate", request, f.candidate],
    { encoding: "utf8", env: cliTestEnvironment(f.home) });
  assert.equal(run.status, 1);
  assert.doesNotMatch(run.stdout + run.stderr, /PRIVATE_/u);
  assert.match(run.stderr, /Ask your installer to review the saved tools before trying this update again\./u);
  assert.equal(existsSync(f.prefix), false);
});

test("the public Windows helper uses the same repair decision and promotion before executing the CLI", () => {
  const script = readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8");
  assert.match(script, /windows-update-prefix\.mjs/u);
  const embedded = script.match(/\$prefixRepairSource = @'\r?\n([\s\S]*?)\r?\n'@/u)?.[1];
  assert.equal(embedded, readFileSync(new URL("../operations/windows-update-prefix.mjs", import.meta.url), "utf8").trimEnd(),
    "the standalone public helper executes the exact unit-tested repair engine");
  assert.ok(script.indexOf("'plan'") < script.indexOf("Invoke-ReleaseNpm $node.Path"));
  assert.ok(script.indexOf("'activate'") < script.indexOf("$installedVersion ="));
});

test("the public Windows helper initializes promotion state before the reuse branch", () => {
  const script = readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8");
  const uses = [...script.matchAll(/if \(\$promoted\)/gu)];
  assert.equal(uses.length, 2, "both real pre-dispatch failure paths inspect promotion state");
  const initialization = script.search(/^\$promoted = \$null\r?$/mu);
  assert.ok(initialization >= 0, "reuse must have a defined promotion state under StrictMode");
  assert.ok(initialization < script.indexOf("if ($prefixPlan.action -eq 'reuse')"));
  assert.ok(initialization < uses[0].index);
});

for (const stageRoot of ["home", "local"]) test(`the public helper's ${stageRoot} candidate name activates through the real prefix CLI`, async t => {
  const f = fixture(t);
  const script = readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8");
  const template = script.match(/\$candidate = Join-Path \$stageRoot \("([^"\r\n]+)" \+ \[Guid\]::NewGuid\(\)\.ToString\('N'\)\)/u)?.[1];
  assert.ok(template, "the production staging assignment was found");
  const candidate = join(f[stageRoot], template.replaceAll("$Version", CURRENT_VERSION) + "0123456789abcdef0123456789abcdef");
  const { planWindowsUpdatePrefix } = await repair();
  const plan = planWindowsUpdatePrefix(f.input);
  assert.equal(plan.action, "stage");
  f.install(candidate);
  writeFileSync(join(candidate, ".brain-package-sha256"), digest);
  const request = join(candidate, ".brain-prefix-plan.json");
  writeFileSync(request, JSON.stringify(plan));
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../operations/windows-update-prefix.mjs", import.meta.url)), "activate", request, candidate],
    { encoding: "utf8", env: cliTestEnvironment(f.home) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).verified, true, "the real activation accepted the helper's stage name and parent");
  assert.equal(existsSync(candidate), false);
  assert.equal(existsSync(join(f.prefix, "node_modules", "brain-installer", "brain.mjs")), true);
});

for (const owned of [true, false]) test(`Windows PowerShell public update ${owned ? "repairs a leftover and ends Done" : "preserves a foreign prefix before npm"}`, {
  skip: process.platform !== "win32" && "MAIN must run on Windows PowerShell 5.1; see WINDOWS-PS51-RUN.md", timeout: 30_000,
}, async t => {
  const f = fixture(t);
  const environment = cliTestEnvironment(f.home);
  f.install(f.prefix);
  const pkg = join(f.prefix, "node_modules", "brain-installer", "package.json");
  if (!owned) writeFileSync(pkg, JSON.stringify({ name: "other-package", version: CURRENT_VERSION }));
  const before = f.inventory(f.prefix);
  const runtime = join(f.home, "runtime");
  mkdirSync(join(runtime, "node_modules", "npm", "bin"), { recursive: true });
  copyFileSync(process.execPath, join(runtime, "node.exe"));
  writeFileSync(join(runtime, "npm.cmd"), "@echo off\r\n");
  const npmLog = join(f.home, "npm-ran");
  const cli = `import {existsSync,writeFileSync} from 'node:fs';
    const marker=${JSON.stringify(join(f.home, "updated"))};
    if(process.argv.includes('--version')) console.log(${JSON.stringify(CURRENT_VERSION)});
    else if(process.argv.includes('--windows-public-check')) process.exit(existsSync(marker)?0:3);
    else {writeFileSync(marker,'done');console.log(${JSON.stringify(`Done. Your Brain is now on version ${CURRENT_VERSION} and passed its checks.`)});}`;
  const metadata = { name: "brain-installer", version: CURRENT_VERSION, type: "module", bin: { brain: "./brain.mjs" } };
  writeFileSync(join(runtime, "node_modules", "npm", "bin", "npm-cli.js"), `
    const fs=require('node:fs'),path=require('node:path');
    fs.writeFileSync(${JSON.stringify(npmLog)},'called');
    const root=path.join(process.argv[process.argv.indexOf('--prefix')+1],'node_modules','brain-installer');
    for(const name of ['brain.mjs','components/brain-mcp.mjs','operations/daily-refresh-run.mjs']) {
      fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});
      fs.writeFileSync(path.join(root,name),name==='brain.mjs'?${JSON.stringify(cli)}:'');
    }
    fs.writeFileSync(path.join(root,'package.json'),${JSON.stringify(JSON.stringify(metadata))});`);
  const archive = join(f.home, "verified-fixture.tgz");
  writeFileSync(archive, "fixture archive, handled only by the injected npm boundary");
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  // Only Windows special-folder resolution and npm are fixture boundaries.
  // The product's ownership, file-handle, staging, promotion and CLI dispatch
  // execute unchanged, with real NTFS files and PowerShell 5.1 argument rules.
  const helper = join(f.home, "invoke-public-npm-install.ps1");
  const source = readFileSync(new URL("../scripts/invoke-public-npm-install.ps1", import.meta.url), "utf8")
    .replaceAll("[Environment]::GetFolderPath('LocalApplicationData')", quote(f.local))
    .replaceAll("[Environment]::GetFolderPath('UserProfile')", quote(f.home));
  writeFileSync(helper, source);
  const runHelper = () => spawnSync(join(environment.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper,
    "-Version", CURRENT_VERSION, "-Archive", archive, "-ExpectedSha256", hash, "-Update", "-ClaudeCode", "-OutsidePackage",
  ], { encoding: "utf8", windowsHide: true, env: { ...environment, PATH: `${runtime};${environment.PATH}` } });
  const run = runHelper();
  assert.equal(run.status, owned ? 0 : 1, run.stdout + run.stderr);
  assert.equal(existsSync(npmLog), owned, "the ownership decision preceded the npm boundary");
  if (owned) {
    assert.match(run.stdout, /Done\. Your Brain is now on version/u);
    const receipt = readdirSync(f.local).find(name => name.startsWith(`FinancialBrain-v${CURRENT_VERSION}.repair-`) && name.endsWith(".json"));
    assert.equal((await repair()).restoreWindowsUpdatePrefix(join(f.local, receipt)).verified, true);
  } else assert.match(run.stderr, /Ask your installer to review the other app's tools folder before updating your Brain\./u);
  assert.deepEqual(f.inventory(f.prefix), before);
  if (owned) {
    writeFileSync(helper, source.replace('$ErrorActionPreference = "Stop"', 'Set-StrictMode -Version 2.0\n$ErrorActionPreference = "Stop"'));
    for (const failure of ["installed_version", "update_check_unavailable"]) {
      rmSync(npmLog, { force: true });
      f.install(f.prefix);
      writeFileSync(join(f.prefix, ".brain-package-sha256"), hash);
      // The first check selects reuse. Only the second checks the installed tools.
      const versionLog = join(f.home, failure + "-version-checks");
      const failureCli = `import { appendFileSync, existsSync } from 'node:fs';
        if (process.argv.includes('--version')) {
          const log = ${JSON.stringify(versionLog)};
          const second = existsSync(log);
          appendFileSync(log, 'check\\n');
          console.log(second && ${failure === "installed_version"} ? ${JSON.stringify(PREVIOUS_VERSION)} : ${JSON.stringify(CURRENT_VERSION)});
        }
        else if(process.argv.includes('--windows-public-check')) process.exit(7);
        else { console.error('unexpected update dispatch'); process.exit(9); }`;
      writeFileSync(join(f.prefix, "node_modules", "brain-installer", "brain.mjs"), failureCli);
      assert.equal((await repair()).planWindowsUpdatePrefix({ ...f.input, expectedSha256: hash }).action, "reuse",
        "strict-mode failure probe reaches reuse, so promotion is not assigned by staging");
      const reused = f.inventory(f.prefix);
      const failed = runHelper();
      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.match(failed.stderr, new RegExp(`PUBLIC_NPM_REFUSED ${failure}`, "u"));
      assert.doesNotMatch(failed.stderr, /has not been set|VariableIsUndefined/u);
      assert.equal(readFileSync(versionLog, "utf8"), "check\ncheck\n", "both version checks ran exactly once");
      assert.equal(existsSync(npmLog), false, "reuse failure never invokes npm");
      assert.deepEqual(f.inventory(f.prefix), reused, "reuse failure preserves every tool byte");
    }
  }
});
