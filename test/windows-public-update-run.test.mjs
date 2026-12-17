import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const instruction = "One thing I need from you: hold the Windows key and press R, press Ctrl+V, then press Enter. I'll take it from there.";
const status = "WINDOWS_UPDATE_RUN_REQUIRED";
const done = "Done. Your Brain is now on version 0.4.40 and passed its checks.";
const restart = "Please close Claude fully and open it again.";
const windows = process.platform === "win32";
const powershell = windows && join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const options = { skip: !windows, timeout: 90_000 };
const nativeClipboard = process.env.BRAIN_TEST_WINDOWS_RUN_CLIPBOARD === "1";
const fixture = fileURLToPath(new URL("./windows-public-update-run.fixture.ps1", import.meta.url));

test("automatic dispatch allows the observed cold starts before closing an unclaimed request", () => {
  const source = readFileSync(new URL("../scripts/windows-public-update-handoff.ps1", import.meta.url), "utf8");
  const wait = source.match(/Wait-BrainUpdateStart \$run \$route (\d+)/u);
  assert.ok(wait, "automatic route reaches its startup wait");
  for (const delay of [63_352, 82_405]) assert.ok(Number(wait[1]) * 1000 > delay, `startup wait expires before ${delay} ms`);
});

for (const scenario of ["Late", "Never", "ClaimOnly", "Stalled"]) {
  test(`detached worker receipts with a simulated clock: ${scenario}`, options, async t => {
    const scratch = mkdtempSync(join(tmpdir(), "brain-update-clock-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const { code, out, err } = await launch(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", fixture, "-Scratch", scratch, "-Timing", scenario]).completed;
    assert.match(out, /dispatch reached/u);
    assert.match(out, /poll reached 125/u, "crossed both observed startup delays");
    if (scenario === "Late") {
      assert.equal(code, 7, err);
      assert.match(out, /worker completed/u);
      assert.equal(err, "");
    } else {
      assert.equal(code, 1);
      assert.match(err, scenario === "Never" ? /detached_worker_never_started/u : /detached_worker_timeout/u);
      if (scenario !== "Never") assert.match(out, /poll reached 28800/u);
    }
  });
}

function launch(args, options) {
  const child = spawn(powershell, args, { windowsHide: true, ...options });
  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
  const completed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, out, err }));
  });
  return { child, completed, output: () => out };
}

async function manualRun(t, { packaged = false, clipboard = false, callerStatus = 15700 } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "rung O'Brien ž "));
  const helper = launch(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixture, "-Scratch", scratch, "-CallerStatus", String(callerStatus),
    ...(packaged ? ["-ProvePackaged"] : []), ...(clipboard ? ["-NativeClipboard"] : [])]);
  t.after(async () => {
    if (helper.child.exitCode === null) helper.child.kill();
    await helper.completed;
    if (clipboard) {
      // Remove our disposable command only while it is still on the clipboard.
      const path = join(scratch, "clipboard.txt").replaceAll("'", "''");
      await launch(["-NoProfile", "-Command",
        `if ((Test-Path -LiteralPath '${path}') -and (Get-Clipboard -Raw) -ceq [IO.File]::ReadAllText('${path}')) { Set-Clipboard -Value '' }`]).completed;
    }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });
  for (let attempt = 0; attempt < 450 && !helper.output().includes(instruction); attempt++) {
    if (helper.child.exitCode !== null) assert.fail(JSON.stringify(await helper.completed));
    await setTimeout(100);
  }
  const lines = helper.output().trimEnd().split(/\r?\n/u);
  assert.equal(lines[0], `session: ${callerStatus === 122 ? "packaged" : "unpackaged"}`);
  assert.deepEqual(lines.slice(2), [status, instruction]);
  const root = join(scratch, ".brain", "update");
  const name = readdirSync(root).find(file => /^[a-f\d]{12}\.ps1$/u.test(file));
  const runner = join(root, name);
  const hash = createHash("sha256").update(readFileSync(runner)).digest("hex").toUpperCase();
  const command = readFileSync(join(scratch, "clipboard.txt"), "utf8");
  assert.equal(command, `powershell.exe -nop -w hidden -ep bypass -c "$p=$env:USERPROFILE+'\\.brain\\update\\${name}';$f=[IO.File]::OpenRead($p);if((Get-FileHash -InputS $f).Hash -eq '${hash}'){&$p}else{ni ($p+'.bad')}"`);
  assert.ok(command.length < 260, `Run command is ${command.length} characters`);
  const request = join(root, readdirSync(root).find(file => /^[a-f\d]{32}$/u.test(file)));
  return { scratch, runner, request, helper, enter: () => launch([command.slice("powershell.exe ".length)], {
    windowsVerbatimArguments: true, env: { ...process.env, USERPROFILE: scratch },
  }).completed };
}

test("unpackaged Claude falls back to Windows+R when both automatic launchers refuse", options, async t => {
  const run = await manualRun(t, { clipboard: nativeClipboard });
  assert.equal((await run.enter()).code, 0);
  const { code, out, err } = await run.helper.completed;
  assert.equal(code, 0, err);
  assert.deepEqual(out.trimEnd().split(/\r?\n/u).slice(2), [status, instruction, done, restart]);
  assert.equal(JSON.parse(readFileSync(join(run.request, "result.json"))).route, "Run");
});

test("packaged Claude falls back to Windows+R when both automatic workers are packaged", options, async t => {
  const run = await manualRun(t, { packaged: true, callerStatus: 122 });
  assert.equal((await run.enter()).code, 0);
  const { code, out, err } = await run.helper.completed;
  assert.equal(code, 0, err);
  assert.deepEqual(out.trimEnd().split(/\r?\n/u).slice(2), [status, instruction, done, restart]);
  assert.equal(JSON.parse(readFileSync(join(run.request, "result.json"))).route, "Run");
});

test("both launchers are proven packaged: tampering with the staged runner refuses to update", options, async t => {
  const run = await manualRun(t, { packaged: true, callerStatus: 122 });
  writeFileSync(run.runner, "throw 'The unverified runner must never execute'\n");
  assert.doesNotMatch((await run.enter()).err, /unverified runner must never execute/u);
  const { code, err } = await run.helper.completed;
  assert.equal(code, 1);
  assert.match(err, /^PUBLIC_NPM_REFUSED detached_run_unverified\r?$/mu);
  assert.equal(existsSync(join(run.scratch, "updates.txt")), false);
  assert.equal(existsSync(join(run.request, "started.json")), false);
});

test("two simultaneous Enter presses and a replay only run the update once", options, async t => {
  const run = await manualRun(t);
  await Promise.all([run.enter(), run.enter()]);
  assert.equal((await run.helper.completed).code, 0);
  await run.enter();
  assert.equal(readFileSync(join(run.scratch, "updates.txt"), "utf8"), "update\n");
});

for (const [callerStatus, session] of [[15700, "unpackaged"], [122, "packaged"]]) {
  for (const route of ["Scheduler", "WMI"]) {
    test(`${session} Claude accepts an ordinary ${route} worker`, options, async t => {
      const scratch = mkdtempSync(join(tmpdir(), "brain-update-auto-"));
      t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));
      const { code, out, err } = await launch(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixture,
        "-Scratch", scratch, "-CallerStatus", String(callerStatus), "-AutomaticRoute", route]).completed;
      assert.equal(code, 0, err);
      const lines = out.trimEnd().split(/\r?\n/u);
      assert.equal(lines[0], `session: ${session}`);
      assert.deepEqual(lines.slice(2), [done, restart]);
      const root = join(scratch, ".brain", "update");
      const request = join(root, readdirSync(root).find(file => /^[a-f\d]{32}$/u.test(file)));
      assert.equal(JSON.parse(readFileSync(join(request, "result.json"))).route, route);
      assert.equal(existsSync(join(request, "Scheduler.packaged")), route === "WMI");
      assert.equal(readFileSync(join(scratch, "updates.txt"), "utf8"), "update\n");
    });
  }
}

test("the probe rejects an ordinary shell with no Claude marker", options, async t => {
  const scratch = mkdtempSync(join(tmpdir(), "brain-update-no-marker-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const { code, err } = await launch(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fixture,
    "-Scratch", scratch, "-NoClaudeMarker"]).completed;
  assert.equal(code, 1);
  assert.match(err, /Start this probe inside the signed-in Claude Desktop Code session/u);
  assert.equal(existsSync(join(scratch, ".brain")), false);
});
