import { retryTask } from "./fixtures/windows-retry-task.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, nodePathFromDefinition, statusDailyRefreshSchedule } from "../operations/daily-refresh-scheduler.mjs";

const plan = { identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-101-202-303-1001" },
  manifest_path: String.raw`C:\Fixture\brain.manifest.json`, manifest_path_hash: "sha256:path",
  manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources", cron: "0 9 * * *",
  timezone: "UTC", max_runtime_minutes: 45, enabled: true, ready: true, sources: [] };
const definition = buildDailyRefreshDefinition(plan, { platform: "win32", nodePath: String.raw`C:\ownér\node.exe`,
  brainPath: String.raw`C:\Runtime\brain.mjs`, runnerPath: String.raw`C:\Runtime\daily-refresh-run.mjs` });
const systemRoot = String.raw`C:\Windows`;

test("the former guarded Windows task is owned but still needs replacement", () => {
  const options = {
    platform:"win32", nodePath:definition.node_path, runnerPath:definition.runner_path, brainPath:definition.brain_path,
    nodeRealpath:path=>path, nodePathExists:()=>true, nodePathStat:()=>({isFile:()=>true}), nodePathAccess:()=>{},
    runnerPathUsable:()=>true, includeOwnerLogon:true,
  };
  const old = buildDailyRefreshDefinition(plan,{...options,windowsLegacyGuardedRunner:true});
  const adapter = {read:()=>({exists:true,owned:true,enabled:true,definition:old})};
  const status = statusDailyRefreshSchedule(plan,{...options,adapter});
  assert.equal(status.plan_matches_registered_definition,true);
  assert.equal(status.verified,false);
});

test("daily recognizes the old PowerShell action for replacement and rollback, and rejects edited hosts", () => {
  const options = {platform:"win32", nodePath:definition.node_path, runnerPath:definition.runner_path,
    brainPath:definition.brain_path, nodeRealpath:p=>p, nodePathExists:()=>true, nodePathStat:()=>({isFile:()=>true}),
    nodePathAccess:()=>{}, runnerPathUsable:()=>true, includeOwnerLogon:true};
  const prior = buildDailyRefreshDefinition(plan, {...options, windowsImplicitEngine:true});
  assert.match(prior.native_contract.arguments, /^\/\/B \/\/NOLOGO "/);
  const priorStatus = statusDailyRefreshSchedule(plan, {...options,
    adapter:{read:()=>({exists:true,owned:true,enabled:true,definition:prior})}});
  assert.equal(priorStatus.plan_matches_registered_definition,true);
  assert.equal(priorStatus.needs_refresh,true);
  assert.equal(priorStatus.verified,false);
  for (const windowsLegacyPowerShell of [true,false]) {
    const task=buildDailyRefreshDefinition(plan,{...options,windowsLegacyPowerShell});
    const adapter={read:()=>({exists:true,owned:true,enabled:true,definition:task})};
    const status=statusDailyRefreshSchedule(plan,{...options,adapter});
    assert.equal(status.plan_matches_registered_definition,true);
    assert.equal(status.verified,!windowsLegacyPowerShell);
    assert.equal(status.needs_refresh,windowsLegacyPowerShell);
    assert.equal(nodePathFromDefinition(task,"win32"),definition.node_path);
    const native=task.native_contract;
    if (windowsLegacyPowerShell) assert.match(native.command,/powershell\.exe$/i);
    else assert.match(native.command,/wscript\.exe$/i);
    assert.match(native.arguments,/-WindowStyle Hidden/i);
    assert.equal(nodePathFromDefinition({native_contract:{...native,arguments:native.arguments+" extra"}},"win32"),null);
  }
});

test("daily waits for a console-free Windows runner and preserves argv and exit status", {skip:process.platform!=="win32"}, t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily owner's & files-")));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const runnerPath = join(home, "daily runner.mjs");
  const marker = join(home, "checked.json");
  const manifest_path = join(home, "owner's $file & %TEMP% ~q sample.json");
  const task = buildDailyRefreshDefinition({...plan,manifest_path}, {platform:"win32",nodePath:process.execPath,runnerPath,home});
  const {command,arguments:args}=task.native_contract;
  assert.match(command,/wscript\.exe$/i);
  assert.match(args,/^\/\/B \/\/NOLOGO \/\/E:JScript ".+daily-refresh-host\.js" /);
  assert.match(args,/-WindowStyle Hidden/i);
  assert.match(args,/CreateNoWindow\s*=\s*\$true/i);
  const invoke = () => {
    const child = spawnSync(command,[args],{windowsVerbatimArguments:true,windowsHide:true,stdio:"ignore",
      env:{SystemRoot:process.env.SystemRoot,USERPROFILE:home,TEMP:home,TMP:home,DAILY_UNRELATED:"drop"},timeout:15000});
    assert.ifError(child.error);
    return child.status;
  };
  assert.equal(invoke(),24,"missing tools remain distinguishable");
  writeFileSync(runnerPath, `import {writeFileSync} from 'node:fs';
    await new Promise(resolve=>setTimeout(resolve,150));
    writeFileSync(${JSON.stringify(marker)},JSON.stringify([process.argv.slice(1),!!process.stdout.isTTY,!!process.env.DAILY_UNRELATED]));
    process.exitCode=17;`);
  assert.equal(invoke(),17);
  assert.deepEqual(JSON.parse(readFileSync(marker)),[[runnerPath,"run",manifest_path,"--definition-hash",task.definition_hash],false,false]);
});

function adapter(home, result) {
  const retries = retryTask();
  let mutations = 0; let exports = 0;
  return { get mutations() { return mutations; }, get exports() { return exports; },
    native: createNativeDailyRefreshAdapter({ platform: "win32", home, environment: { SystemRoot: systemRoot },
      spawn: (command, args, child) => {
        const other = retries.run(args); if (other) return other;
        if (command.endsWith("powershell.exe")) {
          exports++;
          assert.equal(child.timeout, 60000);
          assert.equal(child.killSignal, "SIGKILL");
          if (typeof result === "function") return result();
          return result || { status: 0, stdout: Buffer.from(`\ufeff${definition.serialized}`, "utf16le") };
        }
        if (args[0] === "/Query") return { status: 0, stdout: Buffer.from(definition.serialized, "latin1") };
        assert.equal(args[0], "/Change"); mutations++; return { status: 0 };
      } }),
  };
}

for (const outcome of ["timeout", "killed", "throw"]) test(`FIX-3 ${outcome} Unicode child releases the mutation lock`, t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-interrupt-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const response = outcome === "timeout" ? { status: null, error: { code: "ETIMEDOUT" }, signal: "SIGKILL" }
    : { status: null, signal: "SIGKILL" };
  const failed = adapter(home, outcome === "throw" ? () => { throw new Error("synthetic interrupted child"); } : response);
  assert.throws(() => failed.native.setEnabled(plan.identity, true), /decoded losslessly/);
  assert.equal(failed.exports, 1, "read was interrupted inside the lock");
  assert.equal(failed.mutations, 0);
  const healthy = adapter(home);
  healthy.native.setEnabled(plan.identity, true);
  assert.equal(healthy.exports, 2, "green control reached both guarded reads");
  assert.equal(healthy.mutations, 1);
  assert.equal(existsSync(join(home, ".brain", "schedule-mutations", `${plan.identity.id}.lock`)), false);
});

test("FIX-3 killed lock owner can be recovered, while a live owner cannot be displaced", { timeout: 15000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-killed-owner-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const moduleUrl = new URL("../operations/daily-refresh-scheduler.mjs", import.meta.url).href;
  const script = `import { createNativeDailyRefreshAdapter } from ${JSON.stringify(moduleUrl)};
    import { writeSync } from "node:fs";
    const definition = ${JSON.stringify(definition)};
    createNativeDailyRefreshAdapter({ platform: 'win32', home: process.env.HOME,
      environment: { SystemRoot: ${JSON.stringify(systemRoot)} }, spawn(command, args, child) {
        if (command.endsWith('powershell.exe')) {
          writeSync(1, 'locked\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
          return { status: null, signal: 'SIGKILL' };
        }
        return { status: 0, stdout: Buffer.from(definition.serialized, 'latin1') };
      } }).setEnabled(definition.identity, true);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, BRAIN_NO_WRANGLER_LOGIN: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const closed = once(child, "close");
  const [ready] = await once(child.stdout, "data");
  assert.equal(String(ready), "locked\n", "child reached the slow COM read while holding the actual lock");
  const contender = adapter(home);
  assert.throws(() => contender.native.setEnabled(plan.identity, true), /already being changed/);
  assert.equal(contender.exports, 0, "live lock refuses before any scheduler read");
  child.kill("SIGKILL");
  await closed;
  contender.native.setEnabled(plan.identity, true);
  assert.equal(contender.mutations, 1, "dead-owner recovery reaches native mutation");
  assert.equal(existsSync(join(home, ".brain", "schedule-mutations", `${plan.identity.id}.lock`)), false);
});
