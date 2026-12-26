// Reconnect has to know that Claude is closed. On Windows it asked WMI, and
// only WMI. Where Windows refuses that question (seen on a PC whose sign-in was
// not at the screen; also a hardened or broken WMI), every reconnect stopped
// with process_stop_failed, whatever the owner closed. A second question that
// needs no WMI now answers there. It may never say "closed" without an answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  CLAUDE_CODE_FULL_EXIT_CARD,
  proveClaudeCodeFullyExited,
  readCurrentUserProcessList,
} from "../operations/answer-route-proof.mjs";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const STDIN_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"];
// What this PC returned for the WMI question: exit 1, nothing on stdout.
const DENIED = Object.freeze({ status: 1, stdout: "" });

function ask(...answers) {
  const calls = [];
  const read = () => readCurrentUserProcessList({
    platform: "win32",
    environment: { SystemRoot: "C:\\Windows" },
    run: (command, args, options) => {
      calls.push({ command, args, options });
      const answer = answers[calls.length - 1];
      if (!answer) throw new Error("the process question was asked more often than the test allows");
      return answer;
    },
  });
  return { calls, read };
}

function assertSecondQuestion(first, second) {
  assert.equal(second.command, POWERSHELL);
  assert.deepEqual(second.args, STDIN_ARGS);
  assert.deepEqual(
    { ...second.options, input: null }, { ...first.options, input: null },
    "same limits and the same two-name environment as the first question",
  );
  assert.deepEqual(Object.keys(second.options.env).sort(), ["SystemRoot", "WINDIR"]);
  const program = second.options.input;
  assert.notEqual(program, first.options.input);
  assert.doesNotMatch(program, /[\r\n]/u, "PowerShell stdin is one complete line so its final write is executed");
  assert.doesNotMatch(program, /Cim|Wmi|Win32_Process|tasklist/iu, "the second question must not need WMI");
  assert.match(program, /Get-Process/u);
  assert.match(program, /\$ErrorActionPreference='Stop'/u, "any error ends the question without an answer");
  assert.equal(program.match(/\[Console\]::Out\.Write\(\$found\)/gu)?.length, 1, "one final answer write");
  assert.ok(program.endsWith("[Console]::Out.Write($found)"), "the answer is the last thing written");
}

test("when Windows refuses the WMI question, a second question without WMI proves that Claude is closed", () => {
  const { calls, read } = ask(DENIED, { status: 0, stdout: "0" });
  const closed = read();
  assert.deepEqual(closed, []);
  assert.equal(Object.isFrozen(closed), true);
  assert.equal(calls.length, 2, "the second question was asked exactly once");
  assertSecondQuestion(calls[0], calls[1]);
});

test("the second question reports an open Claude, and the owner gets the same card as before", async () => {
  const { calls, read } = ask(DENIED, { status: 0, stdout: "1" });
  await assert.rejects(
    proveClaudeCodeFullyExited({ readProcessList: read }),
    (error) => error.code === "CLAUDE_CODE_RUNNING" && error.card === CLAUDE_CODE_FULL_EXIT_CARD &&
      error.message === CLAUDE_CODE_FULL_EXIT_CARD.message,
  );
  assert.equal(calls.length, 2);
});

test("a first question that fails in another way (time ran out, PowerShell did not start) is asked again without WMI too", async () => {
  for (const failure of [
    { status: null, signal: "SIGTERM", stdout: "", error: Object.assign(new Error("fixture"), { code: "ETIMEDOUT" }) },
    { status: 1, stdout: "1" },
    undefined,
  ]) {
    const { calls, read } = ask(failure ?? { status: 2, stdout: "0" }, { status: 0, stdout: "0" });
    await proveClaudeCodeFullyExited({ readProcessList: read });
    assert.equal(calls.length, 2);
  }
});

test("no answer from either question still stops the reconnect: nothing is taken as closed", async () => {
  for (const second of [
    DENIED,
    { status: 0, stdout: "" },
    { status: 0, stdout: "0\n" },
    { status: 0, stdout: "00" },
    { status: 0, stdout: "2" },
    { status: 0, stdout: "other" },
    { status: 1, stdout: "0" },
    { status: null, signal: "SIGTERM", stdout: "0" },
  ]) {
    const { calls, read } = ask(DENIED, second);
    assert.throws(read, /^Error: current-user process query failed$/u);
    assert.equal(calls.length, 2, "there is no third question and no retry loop");
    const again = ask(DENIED, second);
    await assert.rejects(
      proveClaudeCodeFullyExited({ readProcessList: again.read }),
      (error) => error.code === undefined && error.message === "current-user process query failed",
    );
  }
});

test("an answer of the first question is final: the second question is never asked after it", () => {
  for (const [stdout, expected] of [["0", []], ["1", ["claude"]]]) {
    const { calls, read } = ask({ status: 0, stdout });
    assert.deepEqual(read(), expected);
    assert.equal(calls.length, 1);
  }
  for (const stdout of ["", "other", "0\n", "10"]) {
    const { calls, read } = ask({ status: 0, stdout });
    assert.throws(read, /current-user process query failed/u);
    assert.equal(calls.length, 1, "an unreadable answer of the first question is refused as before");
  }
});

test("the second question really answers on this Windows PC", { skip: process.platform !== "win32" }, () => {
  const calls = [];
  const snapshot = readCurrentUserProcessList({
    run: (command, args, options) => {
      calls.push(options.input);
      // Only the first, WMI question is replaced. The second one runs for real.
      return calls.length === 1 ? DENIED : spawnSync(command, args, options);
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(Array.isArray(snapshot) && Object.isFrozen(snapshot), true);
  assert.ok(snapshot.length <= 1 && snapshot.every((entry) => entry === "claude"));
});
