import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-cli-success-exit-")));
const fixture = fileURLToPath(new URL("./fixtures/cli-success-exit-child.mjs", import.meta.url));
const ptyFixture = fileURLToPath(new URL("./fixtures/cli-success-exit-pty.py", import.meta.url));

// One budget for both timers: the macOS pseudo-terminal helper gets it through
// CLI_EXIT_PTY_SECONDS, and this process falls back a few seconds later.
const ARM_BUDGET_SECONDS = 20;

const doneMessage = /Done\. Your Brain is now on version /u;
const restartInstructions = /(?:One last step: quit|Close \w+ and open it again)/u;

function assertUpdateIncomplete({ stdout, stderr }) {
  for (const stream of [stdout, stderr]) {
    assert.doesNotMatch(stream, doneMessage);
    assert.doesNotMatch(stream, restartInstructions);
    assert.doesNotMatch(stream, /✔ Version /u);
  }
}

test("failed update rejects Done at the start of stderr after partial stdout", () => {
  assert.throws(() => assertUpdateIncomplete({
    stdout: "partial stdout",
    stderr: "Done. Your Brain is now on version 0.4.38 and passed its checks.\n",
  }), { code: "ERR_ASSERTION" });
});

function runArm(mode, extraEnv = {}) {
  return new Promise((resolve) => {
    const home = join(root, `home-${mode}`);
    const childArgs = [process.execPath, fixture, mode];
    // macOS forkpty gives the child a real pseudo-terminal without relying on
    // the test runner itself owning a terminal. Windows exercises the same
    // live-stdin lifetime through a held-open PowerShell-style pipe.
    const usePty = process.platform === "darwin" && extraEnv.CLI_EXIT_FIXTURE_PLATFORM !== "win32" &&
      process.env.CLI_EXIT_FORCE_PIPE !== "1";
    const command = usePty ? "/usr/bin/python3" : process.execPath;
    const args = usePty
      ? [ptyFixture, ...childArgs]
      : [fixture, mode];
    const operatingSystemEnvironment = {};
    for (const name of ["SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT"]) {
      if (process.env[name]) operatingSystemEnvironment[name] = process.env[name];
    }
    const child = spawn(command, args, {
      cwd: dirname(dirname(fixture)),
      env: {
        HOME: home,
        TMPDIR: process.env.TMPDIR || root,
        TEMP: process.env.TEMP || root,
        TMP: process.env.TMP || root,
        PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        BRAIN_NO_WRANGLER_LOGIN: "1",
        BRAIN_LIFECYCLE_LOCK_ROOT: join(root, `locks-${mode}`),
        BRAIN_TEST_LAUNCHCTL: join(root, "launchctl-unavailable"),
        BRAIN_ADMIN_KEY_FILE: join(home, ".brain-admin-key"),
        CLI_EXIT_PTY_SECONDS: String(ARM_BUDGET_SECONDS),
        ...operatingSystemEnvironment,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => {
      timedOut = true;
      // This process was created by this test. Closing its input first lets an
      // unfixed readline unwind; SIGTERM is only a bounded cleanup fallback.
      // A loaded CI runner can take several seconds just to start Node under a
      // pseudo-terminal, which is not the hang under test.
      child.stdin.end();
      child.kill("SIGTERM");
    }, (ARM_BUDGET_SECONDS + 5) * 1_000);
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      resolve({ mode, code, signal, stdout, stderr, timedOut });
    });
  });
}

try {
  const results = [];
  for (const mode of ["control", "update", "update-warning", "update-daily-attention", "update-daily-restored", "deploy", "deploy-warning"]) {
    results.push(await runArm(mode));
  }
  const [control, ...commandArms] = results;

  // Slow green control: a child that starts 3 s late must still pass, which
  // proves neither timer is tighter than the budget above.
  const slowControl = await runArm("control", { CLI_EXIT_FIXTURE_DELAY_MS: "3000" });
  assert.equal(slowControl.timedOut, false, JSON.stringify(slowControl));
  assert.equal(slowControl.code, 0, JSON.stringify(slowControl));
  assert.match(slowControl.stdout, /DECISION control completed opened=false prompt_open=false/);

  assert.equal(control.timedOut, false, JSON.stringify(control));
  assert.equal(control.code, 0, JSON.stringify(control));
  assert.match(control.stdout, /DECISION control completed opened=false prompt_open=false/);

  for (const arm of commandArms) {
    assert.match(
      arm.stdout,
      new RegExp(`DECISION ${arm.mode} completed opened=true`),
      `${arm.mode} never reached its successful command decision point: ${JSON.stringify(arm)}`,
    );
    assert.equal(
      arm.timedOut,
      false,
      `${arm.mode} succeeded but retained its TTY-like stdin handle: ${JSON.stringify(arm)}`,
    );
    assert.equal(arm.code, 0, JSON.stringify(arm));
    assert.match(arm.stdout, new RegExp(`DECISION ${arm.mode} completed opened=true prompt_open=false`));
  }

  // The list keeps every open point. The last words repeat the most pressing one.
  const close = "Close Claude and open it again.";
  const listedThenNamed = ({ stdout }, text) => {
    const lines = stdout.split(/\r?\n/u), at = lines.indexOf(close);
    assert.equal(lines.slice(0, at).filter(line => line.includes(text)).length, 1, "the list says it once");
    assert.ok(lines[at + 1].includes(text), "it is the one thing after the closing line");
    assert.equal(lines.filter(line => line.includes(text)).length, 2);
  };
  const dailyAttention = commandArms.find((arm) => arm.mode === "update-daily-attention");
  const pausedDailyGuidance = "Automatic refresh is not running on this computer. Your saved records are still available. Say \"Help with my Brain\" in Claude.";
  assert.equal(dailyAttention.code, 0, "verified daily-off state with an owner action is a successful update");
  assert.doesNotMatch(dailyAttention.stdout, /Daily update is off\./);
  listedThenNamed(dailyAttention, pausedDailyGuidance);
  assert.match(dailyAttention.stdout, /DECISION daily recovery=false enabled=false upgrades=1/);
  assert.match(dailyAttention.stdout, /DECISION bridge enabled=false pauses=1/,
    "the successful attention arm actually paused its bridge and did not silently enable it");

  // Exercise the Windows owner message on every host through the real update
  // dispatcher. Scheduler and transport boundaries remain fixture-controlled.
  const windowsAttention = await runArm("update-daily-attention", { CLI_EXIT_FIXTURE_PLATFORM: "win32" });
  assert.equal(windowsAttention.timedOut, false, JSON.stringify(windowsAttention));
  assert.equal(windowsAttention.code, 0, JSON.stringify(windowsAttention));
  assert.match(windowsAttention.stdout, /DECISION update-daily-attention completed opened=true prompt_open=false/);
  assert.match(windowsAttention.stdout, /DECISION daily recovery=false enabled=false upgrades=1/);
  assert.match(windowsAttention.stdout, /DECISION bridge enabled=false pauses=1/);
  listedThenNamed(windowsAttention, pausedDailyGuidance);

  const restored = commandArms.find((arm) => arm.mode === "update-daily-restored");
  assert.match(restored.stdout, /DECISION daily recovery=false enabled=true upgrades=1 restore_attempts=[1-9]/,
    "the enabled-daily green control reached verified restoration and cleared recovery");

  // A required restore failure is intentionally no longer a success warning.
  // It must still close readline, keep recovery, and exit nonzero.
  const failed = await runArm("update-daily-recovery-failure");
  assert.equal(failed.timedOut, false, JSON.stringify(failed));
  assert.equal(failed.code, 1, JSON.stringify(failed));
  assert.match(failed.stdout, /DECISION update-daily-recovery-failure refused opened=true prompt_open=false/);
  assert.match(failed.stdout, /DECISION daily recovery=true enabled=false upgrades=1 restore_attempts=[1-9]/);
  for (const expected of [/this update is incomplete: daily imports remain paused or unverified/, /Daily recovery receipt:/]) {
    assert.ok([failed.stdout, failed.stderr].some(stream => expected.test(stream)), String(expected));
  }

  const checkFailure = await runArm("update-required-check-failure");
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const done = `Done. Your Brain is now on version ${version} and passed its checks.`;
  const cleanLines = commandArms[0].stdout.split(/\r?\n/u);
  const assertCompleted = (lines, advisory = false) => {
    const expected = advisory ? `Done. Your Brain is now on version ${version}.` : done;
    assert.equal(lines.filter(line => line === expected).length, 1);
    if (advisory) {
      assert.ok(lines.includes("Your update is in. The remaining checks will run again after the next daily refresh."));
      assert.doesNotMatch(lines.join("\n"), /passed its checks/u);
    }
    return lines.indexOf(expected);
  };
  await test("clean update prints Done once after its checks", () => {
    const check = cleanLines.findIndex(line => line.includes("Brain is online"));
    assert.ok(check >= 0);
    assert.ok(assertCompleted(cleanLines) > check);
  });
  await test("source action lines use the calm tiers and precede Done", () => {
    const lines = commandArms[1].stdout.split(/\r?\n/u);
    const sources = [
      "Needs you: Google Drive: Newer records may be missing. Say \"Help with my Brain\" in Claude.",
      "Needs you: Gmail: Newer records may be missing. Say \"Help with my Brain\" in Claude.",
    ];
    const at = lines.indexOf(close);
    assert.deepEqual(lines.slice(0, at).filter(line => sources.includes(line)), sources);
    assert.equal(lines[at + 1], sources[0], "one of the two is named at the end");
    assert.ok(assertCompleted(lines, true) > lines.indexOf(sources[1]));
  });
  // The clean control rules out an implementation that never reports completion.
  await test("daily recovery failure exits 1 without Done or restart instructions", () => {
    assert.equal(failed.code, 1);
    assertUpdateIncomplete(failed);
    assertCompleted(cleanLines);
  });
  await test("failed version verification exits 1 without Done or restart instructions", () => {
    assert.equal(checkFailure.timedOut, false);
    assert.equal(checkFailure.code, 1);
    assert.ok([checkFailure.stdout, checkFailure.stderr].some(stream =>
      /fixture exact-version verification failed/.test(stream)));
    assertUpdateIncomplete(checkFailure);
    assertCompleted(cleanLines);
  });
  await test("normal update prints the restart instructions once after Done", () => {
    assert.equal(cleanLines.filter(line => line === close).length, 1);
    assert.ok(cleanLines.indexOf(close) > assertCompleted(cleanLines));
    const after = cleanLines.slice(cleanLines.indexOf(close) + 1).filter(line => line && !line.startsWith("DECISION "));
    assert.deepEqual(after, [], "nothing needs the owner, so nothing follows");
  });

  assert.notEqual(
    control.stdout.includes("opened=true"),
    commandArms[0].stdout.includes("opened=true"),
    "the green control and prompt arm must not be uniform",
  );
  console.log("CLI success exit: pseudo-TTY/live-stdin control, update, and deploy passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
