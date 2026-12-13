// Keep the serial runner's synchronous result interface. The supervisor stays
// responsive while a test (or its node --test child) is blocked.
import { spawn, spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "./run-test-chain-parallel.mjs";

const supervisor = fileURLToPath(import.meta.url);

export function spawnTestCommandSync(executable, args, { timeout, ...options }) {
  const run = spawnSync(process.execPath, [supervisor, String(timeout), executable, ...args], {
    ...options, stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  if (run.error || run.signal) return run;
  // A separate descriptor keeps test output out of the control protocol.
  if (run.status !== 0 || !run.output[3]) return { ...run, error: new Error("test supervisor failed") };
  return { ...run, ...JSON.parse(run.output[3]) };
}

function supervise(timeout, executable, args) {
  const child = spawn(executable, args, {
    detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  let error = false;
  let timedOut = false;
  const stop = () => {
    killTree(child);
    // Detached descendants can still hold the pipes after the tree is killed.
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  child.once("error", () => { error = true; });
  child.once("close", (status, signal) => {
    clearTimeout(timer);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    writeSync(3, JSON.stringify({ status, signal, error, timedOut }));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === supervisor) {
  const [timeout, executable, ...args] = process.argv.slice(2);
  supervise(Number(timeout), executable, args);
}
