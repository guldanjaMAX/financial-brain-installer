/** One owner-scoped Gmail task. Keep the daily's windowless host, launcher,
 * principal and native compare-before-write checks, with a separate name. */
import { createHash } from "node:crypto";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter } from "./daily-refresh-scheduler.mjs";
import { observeRepeatingTask, repeatWindowsTask } from "./windows-repeating-task.mjs";
import { windowsTaskDescription } from "./windows-task-contract.mjs";

const taskName = identity => "\\Financial Brain\\Mail " + identity.id;
const marker = serialized => {
  const match = /^financial-brain-mail-refresh-v1:(v1-[a-f0-9]+):(sha256:[a-f0-9]{64})$/u.exec(windowsTaskDescription(serialized));
  return match && { identity: match[1], definition_hash: match[2] };
};

export function buildWindowsMailTask(identity, path, cron, options) {
  const base = buildDailyRefreshDefinition({ identity, manifest_path: path, ready: true, enabled: true,
    cron, max_runtime_minutes: 5 }, { ...options, platform: "win32", mailTask: true, includeOwnerLogon: true, windowsCatchUp: false });
  const native = base.native_contract;
  // A console host can flash before its first instruction. Never fall back
  // to a visible PowerShell window for the extra half-hour checks.
  if (!base.logon_trigger || !/\\wscript\.exe$/iu.test(native.command)) throw new Error("The saved task could not be checked.");
  const [hour, minute] = native.start_boundary.slice(11).split(":").map(Number);
  const first = (minute + 15) % 30;
  const name = taskName(identity);
  const hash = "sha256:" + createHash("sha256").update(JSON.stringify([name, base.definition_hash, "PT30M"])).digest("hex");
  const serialized = base.serialized
    .replace(/<Description>[^<]+<\/Description>/u, "<Description>financial-brain-mail-refresh-v1:" + identity.id + ":" + hash + "</Description>")
    .replaceAll(base.definition_hash, hash)
    .replace(native.start_boundary, "2000-01-01T00:" + String(first).padStart(2, "0") + ":00")
    .replace(/<ExecutionTimeLimit>[^<]+<\/ExecutionTimeLimit>/u, "<ExecutionTimeLimit>PT8M</ExecutionTimeLimit>");
  const task = repeatWindowsTask({ ...base, name, definition_hash: hash, serialized }, "PT30M");
  return { ...task, minutes: [first, first + 30], daily_at: hour * 60 + minute };
}

function adapterFor(options) {
  return options.mailAdapter ?? createNativeDailyRefreshAdapter({ ...options, platform: "win32",
    taskSpec: { name: taskName, marker, observe: observeRepeatingTask } });
}

function owned(state, identity) {
  const task = state?.definition;
  return state?.owned === true && task?.native_contract_valid === true &&
    task.native_contract.user_id === identity.principal.slice(4) && task.native_contract.run_level === "LeastPrivilege" &&
    task.native_contract.logon_type === "InteractiveToken" && task.native_contract.arguments.includes("--mail-definition-hash");
}

export function reconcileWindowsMailTask(identity, wanted, options) {
  // A supplied daily adapter never grants access to the host's scheduler.
  if (options.adapter && !options.mailAdapter && !options.spawn) return "unknown";
  const adapter = adapterFor(options);
  const state = adapter.read(identity);
  if (state?.exists && !owned(state, identity)) return "foreign";
  if (!wanted) {
    if (!state?.exists) return "absent";
    adapter.remove(identity, { expected: state });
    return adapter.read(identity)?.exists ? "failed" : "removed";
  }
  const exact = current => owned(current, identity) && current.enabled &&
    current.definition.definition_hash === wanted.definition_hash &&
    current.definition.native_definition_hash === wanted.native_definition_hash;
  if (state?.exists && !state.enabled) return "disabled";
  if (exact(state)) return "unchanged";
  if (state?.exists) {
    const runtime = adapter.runtime(identity);
    if (!runtime.known) return "unknown";
    if (runtime.running) return "running";
  }
  adapter.verifyRuntime?.(wanted, wanted);
  adapter.install(wanted, { expected: state, replaceOwned: Boolean(state?.exists) });
  const saved = adapter.read(identity);
  if (!exact(saved)) return "failed";
  adapter.verifyRuntime?.(saved.definition, wanted);
  return "installed";
}
