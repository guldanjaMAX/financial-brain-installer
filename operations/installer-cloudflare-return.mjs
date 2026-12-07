import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const diagnostics = new Map([
  ["EADDRINUSE", "callback-port-in-use"],
  ["because the port is already in use.", "callback-port-in-use"],
  ["Timed out waiting for authorization code, please try again.", "timed-out"],
]);
const tailLimit = Math.max(...Array.from(diagnostics.keys(), marker => marker.length)) - 1;
const attemptFailures = new Set(["cancelled", "callback-port-in-use", "timed-out", "wrong-account", "failed"]);

// Wrangler owns the browser and localhost callback. Keep only closed diagnostic
// codes from its output, since it can print the private authorization URL.
export function runSetupWrangler(command, args, options, { signal, spawnProcess = spawn } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve({ status: null, reason: "cancelled" }); return; }
    const { timeout, encoding, maxBuffer, ...childOptions } = options;
    const child = spawnProcess(command, args, {
      ...childOptions, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let reason;
    let stopping = false;
    function stop(stoppedReason) {
      if (stopping || child.exitCode !== null || child.signalCode !== null) return;
      reason = stoppedReason;
      stopping = true;
      child.kill();
    }
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timed-out"), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    for (const stream of [child.stdout, child.stderr]) {
      const tail = Buffer.alloc(tailLimit);
      let length = 0;
      stream.on("data", chunk => {
        if (!reason) {
          const bytes = Buffer.concat([tail.subarray(0, length), chunk]);
          for (const [marker, diagnostic] of diagnostics) {
            if (bytes.includes(marker)) { reason = diagnostic; break; }
          }
          length = Math.min(tailLimit, bytes.length);
          bytes.copy(tail, 0, bytes.length - length);
          bytes.fill(0);
        }
        chunk.fill(0);
      });
      child.once("close", () => tail.fill(0));
    }
    child.once("error", () => { reason ??= "failed"; });
    child.once("close", status => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ status, ...(reason && (status !== 0 || stopping) ? { reason } : {}) });
    });
  });
}

export async function runSetupCloudflareSignIn({ session, binding, attempt, discard = () => {} }) {
  for (;;) {
    const operation = await session.openProvider({
      operation: randomBytes(16).toString("hex"), provider: "cloudflare", mode: "browser", binding: binding.digest,
    });
    const { signal } = await operation.start();
    let value;
    let reason = "failed";
    try {
      const checked = await attempt(signal);
      value = checked.value;
      if (value !== undefined && !signal.aborted) reason = "none";
      else if (signal.aborted) reason = "cancelled";
      else if (attemptFailures.has(checked.reason)) reason = checked.reason;
    } catch { /* Only closed reasons cross the installer pipe. */ }
    try {
      const result = reason === "none" ? "verified" : reason === "cancelled" ? "cancelled" : "failed";
      const receipt = await operation.finish(result, reason);
      if (receipt.result === "verified" && reason === "none") {
        const accepted = value;
        value = undefined;
        return accepted;
      }
    } finally {
      if (value !== undefined) discard(value);
    }
  }
}
