import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { ensureMailRefreshSchedule } from "./mail-refresh.mjs";
import { withManifestSettingsLock } from "./manifest-settings-lock.mjs";
import { dailyManifestContentHash, dailyRefreshPrincipal, registeredDailyPlan } from "./daily-refresh-plan.mjs";
import { quotePowerShellArgument } from "./command-display.mjs";
/** Cross-platform owned scheduler definitions and update pause/restore rules. */
import { findStableLauncher, stableLauncherTarget } from "./stable-runtime.mjs";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dailyLogPaths, dailyObservationStatus } from "./daily-refresh-observation.mjs";
import {
  clearBrainRecoveryFence,
  readBrainRecoveryFence,
  writeBrainRecoveryFence,
} from "./brain-lifecycle-lock.mjs";

import {
  DAILY_CATCHUP_REPETITION, WINDOWS_DAILY_TASK_CONTRACT_VERSION, observedWindowsContract, decodeWindowsTaskXml,
  windowsTaskDescription, windowsTaskMissingByCode, withWindowsTaskMutationLock,
} from "./windows-task-contract.mjs";
import { removeFileWithRetrySync, replaceFileWithRetrySync } from "./rename-retry.mjs";
import {
  verifyWindowsRuntime, WINDOWS_UPDATE_PAGE_GUIDANCE, WINDOWS_DAILY_TOOLS_MISSING, WINDOWS_DAILY_TOOLS_MISSING_EXIT,
} from "./windows-runtime-context.mjs";
export { observedWindowsContract } from "./windows-task-contract.mjs";

export const DAILY_WINDOWS_SIGN_IN_COPY = "If this computer misses a daily update, sign in as usual and your Brain will check for anything it missed.";

const OWNER_MARKER = "financial-brain-daily-refresh-v1";

export class DailyRefreshInspectionError extends Error {
  constructor(message = "the Windows daily refresh task could not be inspected", options = {}) {
    super(message, options);
    this.name = "DailyRefreshInspectionError";
    this.code = "DAILY_REFRESH_INSPECTION_UNKNOWN";
  }
}

const hash = (value) => `sha256:${createHash("sha256").update(String(value)).digest("hex")}`;
const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const escapeTaskXml = xml;

/** Quote one argv element for the Windows executable parser, without a shell. */
export function quoteWindowsTaskArgument(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError("task arguments must be strings without control characters");
  }
  return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
}

// The action must start even when the installed runner has vanished. Keep the
// bootstrap in the task itself and hand the original argv to the same module.
const windowsDailyEntry = [
  "import {closeSync,fstatSync,openSync} from 'node:fs';",
  "import {pathToFileURL} from 'node:url';",
  "let readable=false;",
  "try { const fd=openSync(process.argv[1],'r'); try { readable=fstatSync(fd).isFile(); } finally { closeSync(fd); } } catch {}",
  "if (readable) { try { await import(pathToFileURL(process.argv[1]).href); } catch (error) {",
  "if (error?.code!=='ERR_MODULE_NOT_FOUND') { console.error('Daily refresh failed before starting.'); process.exit(1); }",
  "readable=false; } }",
  `if (!readable) { console.error(${JSON.stringify(WINDOWS_DAILY_TOOLS_MISSING)}); process.exitCode=${WINDOWS_DAILY_TOOLS_MISSING_EXIT}; }`,
].join(" ");
const windowsDailyPrefix = ["--input-type=module", "--eval", windowsDailyEntry, "--"].map(quoteWindowsTaskArgument).join(" ") + " ";

// The scheduler owns the whole lifetime and exit code. Hide the waiting host
// and start Node without a console. A task's Hidden setting only hides its listing.
const dailyHost = win32Path.join(process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
  "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const windowlessHost = win32Path.join(win32Path.dirname(dailyHost), "..", "..", "wscript.exe");
const hostFile = "daily-refresh-host.js";
const ownHostPath = fileURLToPath(new URL("./" + hostFile, import.meta.url));
// Keep the previous implicit engine readable for upgrade and rollback.
const implicitEngine = native => native?.arguments?.startsWith('//B //NOLOGO "') === true;
const hostPrefix = (path, implicit) => "//B //NOLOGO " + (implicit ? "" : "//E:JScript ") + quoteWindowsTaskArgument(path) + ' "';
const hostFlags = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command ";
const hostScript = [
  "$ErrorActionPreference='Stop'",
  "$s=[Diagnostics.ProcessStartInfo]::new()",
  "$s.UseShellExecute=$false", "$s.CreateNoWindow=$true",
  "$s.EnvironmentVariables.Clear()",
  "foreach($k in ('SystemRoot WINDIR SystemDrive ProgramData ProgramFiles ProgramFiles(x86) ProgramW6432 USERNAME USERDOMAIN HOMEDRIVE HOMEPATH PATHEXT ComSpec OS PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS PSModulePath USERPROFILE HOME APPDATA LOCALAPPDATA TEMP TMP Path TZ LANG HTTPS_PROXY HTTP_PROXY NO_PROXY NODE_EXTRA_CA_CERTS' -split ' ')){ $v=[Environment]::GetEnvironmentVariable($k); if($null -ne $v){$s.EnvironmentVariables[$k]=$v} }",
  "$s.RedirectStandardInput=$s.RedirectStandardOutput=$s.RedirectStandardError=$true",
  "$p=[Diagnostics.Process]::Start($s)", "$p.StandardInput.Close()",
  "$p.BeginOutputReadLine()", "$p.BeginErrorReadLine()", "$p.WaitForExit()", "exit $p.ExitCode",
];

// Task Scheduler can end just the GUI host. Hold a handle to that exact
// parent before starting Node, and terminate the load tree if it goes away.
// A computer that cannot build this guard (WMI gives no answer, or the C#
// compiler cannot use TEMP) still runs its daily load, only without the guard.
const jobMethods = [
  "IntPtr CreateJobObject(IntPtr attributes, string name)",
  "bool AssignProcessToJobObject(IntPtr job, IntPtr process)",
  "bool TerminateJobObject(IntPtr job, uint code)",
].map(declaration => '[DllImport("kernel32.dll")] public static extern ' + declaration + ';').join(' ');
const watchHost = [
  "$parentId=$hostProcess=$job=$null",
  "try{$parentId=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$PID) -OperationTimeoutSec 20).ParentProcessId}catch{}",
  "if($parentId){$hostProcess=[Diagnostics.Process]::GetProcessById($parentId)",
  "if(!$hostProcess.Handle -or $hostProcess.ProcessName -ne 'wscript' -or $hostProcess.StartTime -gt [Diagnostics.Process]::GetCurrentProcess().StartTime){exit 1}}",
  "try{Add-Type -Name DailyJob -Namespace Brain -MemberDefinition '" + jobMethods + "'",
  "$job=[Brain.DailyJob]::CreateJobObject([IntPtr]::Zero,$null)",
  "if(![Brain.DailyJob]::AssignProcessToJobObject($job,[Diagnostics.Process]::GetCurrentProcess().Handle)){$job=$null}}catch{$job=$null}",
  "if($hostProcess -and $hostProcess.HasExited){exit 1}",
];
const waitForLoad = [
  "while(!$p.WaitForExit(250)){if($hostProcess -and $hostProcess.HasExited){if($job){[Brain.DailyJob]::TerminateJobObject($job,1)}else{$p.Kill()};exit 1}}",
];

// Null keeps the older visible PowerShell host.
function hiddenDailyArguments(node, tail, hostPath, implicit) {
  const script = [...hostScript.slice(0, 2),
    "$s.FileName=" + quotePowerShellArgument(node),
    "$s.Arguments=" + quotePowerShellArgument(windowsDailyPrefix + tail),
    ...hostScript.slice(2, -6), ...hostPath ? watchHost : [],
    ...hostScript.slice(-6, -2), ...hostPath ? waitForLoad : [], ...hostScript.slice(-2)].join(";");
  const args = hostFlags + quoteWindowsTaskArgument(script);
  // WScript's argument parser strips embedded quotes instead of applying
  // Windows backslash quoting. Keep the paths legible for native readback.
  return hostPath ? hostPrefix(hostPath, implicit) + args.replaceAll("~", "~~").replaceAll('"', "~q") + '"' : args;
}

// The tools that run the task must be able to read it. The stable launcher runs
// its selected release, not this folder: use the host of that release, and the
// older PowerShell host when that release does not know the windowless one.
function windowsHostPath(launcher) {
  let cli = null;
  try { cli = launcher && stableLauncherTarget(launcher, "cli"); } catch { /* A damaged selection has its own repair. */ }
  if (!cli) return ownHostPath;
  const path = join(dirname(cli), "operations", hostFile);
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? path : null;
}

// Company policy or a hardening tool can switch Windows Script Host off. Under
// //B it then ends without a word and no daily load ever starts. The older
// PowerShell host does not need it. A value that cannot be read counts as on.
let scriptHostOff;
export function windowsScriptHostDisabled({ platform = process.platform, spawn = spawnSync } = {}) {
  if (platform !== "win32") return false;
  const reg = win32Path.join(win32Path.dirname(windowlessHost), "reg.exe");
  const systemRoot = win32Path.dirname(win32Path.dirname(reg));
  return ["HKLM", "HKCU"].some(hive => {
    let read;
    try {
      read = spawn(reg, ["query", hive + "\\SOFTWARE\\Microsoft\\Windows Script Host\\Settings", "/v", "Enabled"],
        { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
          env: { SystemRoot: systemRoot, WINDIR: systemRoot } });
    } catch {
      // A blocked registry read leaves the other hive free to disable the host.
      return false;
    }
    return read?.status === 0 && /\bEnabled\s+REG_(?:DWORD|SZ)\s+(?:0x)?0+\s*$/imu.test(String(read.stdout || ""));
  });
}
const scriptHostIsOff = () => scriptHostOff ??= windowsScriptHostDisabled();

// Every version and every installed copy has its own folder. A task written by
// another copy is still this Brain's daily task, so read the host it names.
function registeredHostPath(native) {
  const path = native?.command === windowlessHost
    ? /^\/\/B \/\/NOLOGO (?:\/\/E:JScript )?"([^"\r\n]+)" "/u.exec(native.arguments || "")?.[1] : null;
  return path && win32Path.isAbsolute(path) && win32Path.basename(path) === hostFile &&
    win32Path.basename(win32Path.dirname(path)) === "operations" ? path : null;
}

/** Definition options that rebuild the registered Windows action in its own form. */
export function registeredWindowsForm(definition) {
  const native = definition?.native_contract;
  if (native?.command === windowlessHost) return { windowsHostPath: registeredHostPath(native), windowsImplicitEngine: implicitEngine(native) };
  if (native?.command === dailyHost) return { windowsHostPath: null };
  return native?.arguments?.startsWith(windowsDailyPrefix) ? { windowsLegacyGuardedRunner: true } : { windowsLegacyDirectRunner: true };
}

function openHostScript(encoded) {
  if (!encoded?.startsWith(hostFlags)) return null;
  const script = encoded.slice(hostFlags.length + 1, -1)
    .replace(/(\\*)"/gu, (_, slashes) => "\\".repeat(Math.floor(slashes.length / 2)) + '"');
  const pair = script.match(/\$s\.FileName='(.*?)';\$s\.Arguments='(.*?)';\$s\.UseShellExecute=/u);
  if (!pair) return null;
  const [node, args] = pair.slice(1).map(value => value.replace(/(['\u2018-\u201b])\1/gu, "$1"));
  return { script, node, args };
}

/** The program and settings file that a registered daily names, for reading only.
 * An earlier release can wrap the same call in other words. Its hash must still
 * be the one in the task's own description. This never authorizes a rewrite. */
export function registeredWindowsTarget(definition) {
  const native = definition?.native_contract;
  if (!definition?.native_contract_valid || typeof native?.arguments !== "string") return null;
  const command = native.command?.toLowerCase();
  let args = native.arguments;
  if (command === windowlessHost.toLowerCase()) {
    const inner = /^\/\/B \/\/NOLOGO (?:\/\/E:JScript )?"[^"\r\n]+" "([^"]*)"$/u.exec(args)?.[1];
    args = openHostScript(inner?.replace(/~[~q]/gu, s => s === "~~" ? "~" : '"'))?.args;
  } else if (command === dailyHost.toLowerCase()) args = openHostScript(args)?.args;
  const tail = args?.match(/(?:^|\s)"([^"\r\n]+)" "run" "([^"\r\n]+)" "--definition-hash" "(sha256:[a-f0-9]{64})"$/u);
  return tail && tail[3] === definition.definition_hash ? { runner: tail[1], settings_file: tail[2] } : null;
}

// Only unwrap an exact generated host. Continue to recognize both older
// direct actions for upgrade and rollback, never as exact new readback.
function windowsNodeAction(native) {
  const legacy = native?.command === dailyHost;
  if (!legacy && native?.command !== windowlessHost) return native;
  const hostPath = registeredHostPath(native);
  if (!legacy && !hostPath) return null;
  const encoded = legacy ? native.arguments : native.arguments.slice(hostPrefix(hostPath, implicitEngine(native)).length, -1)
    .replace(/~[~q]/gu, s => s === "~~" ? "~" : '"');
  const opened = openHostScript(encoded);
  if (!opened) return null;
  const { node, args } = opened;
  return args.startsWith(windowsDailyPrefix) && hiddenDailyArguments(node, args.slice(windowsDailyPrefix.length), hostPath, implicitEngine(native)) === native.arguments
    ? {command:node, arguments:args} : null;
}

function registeredWindowsRunner(definition) {
  const args = windowsNodeAction(definition?.native_contract)?.arguments;
  if (typeof args !== "string") return null;
  const tail = args.startsWith(windowsDailyPrefix) ? args.slice(windowsDailyPrefix.length) : args;
  return tail.match(/^"([^"\n]+)" "run" /u)?.[1] ?? null;
}

/** Inspect the installed action without launching Node or running the old package. */
export function dailyTaskInvokesRuntime(state, { platform, manifestPath, root, identity, name, schedule }) {
  const def = state.definition;
  if (!def?.native_contract_valid || !/^sha256:[a-f0-9]{64}$/u.test(def.definition_hash)) return false;
  const native = def.native_contract;
  const clock = dailyClock(schedule?.cron ?? "0 9 * * *");
  if (schedule?.enabled === false) return false;
  const runner = join(root, "operations", "daily-refresh-run.mjs");
  if (!lstatSync(runner, { throwIfNoEntry: false })?.isFile()) return false;
  const args = [runner, "run", manifestPath, "--definition-hash", def.definition_hash];
  if (platform === "darwin") {
    return state.loaded && state.loaded_definition_matches === true && native.label === name &&
      native.run_at_load && native.process_type === "Background" && native.hour === clock.hour && native.minute === clock.minute &&
      sameNames(native.arguments, [process.execPath, ...args]);
  }
  const quoted = args.map(quoteWindowsTaskArgument).join(" ");
  const action = windowsNodeAction(native);
  const host = registeredHostPath(native);
  if (host && !lstatSync(host, { throwIfNoEntry: false })?.isFile()) return false;
  return action?.command?.toLowerCase() === process.execPath.toLowerCase() &&
    native.user_id === identity.principal.slice(4) && native.logon_type === "InteractiveToken" &&
    native.run_level === "LeastPrivilege" && native.trigger_enabled && native.days_interval === 1 &&
    native.start_boundary === "2000-01-01T" + clock.hhmm &&
    [quoted, windowsDailyPrefix + quoted].includes(action.arguments);
}

/**
 * Build only the attended invocation. Registration and starting the task belong
 * to the caller, after its own approval and ownership checks. No shell, secret
 * environment or credential-file argument is part of this contract.
 */
export function buildOneShotTask({ name, args, startNow = true, expiresMinutes = 15 } = {}, options = {}) {
  const refuse = (message) => {
    const error = new TypeError(message);
    error.code = "ONE_SHOT_TASK_INVALID";
    throw error;
  };
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/u.test(name) || name.endsWith(" ")) {
    refuse("one-shot task name must be a simple name under Financial Brain");
  }
  if (startNow !== true || !Number.isInteger(expiresMinutes) || expiresMinutes < 1 || expiresMinutes > 15) {
    refuse("one-shot tasks start now and expire within 15 minutes");
  }
  if (!Array.isArray(args) || args.length === 0 || args.some((arg) =>
    typeof arg !== "string" || /[\u0000-\u001f\u007f]/u.test(arg) ||
    /(?:^--[^=]*(?:token|password|secret|credential|key)|\.brain-admin-key|(?:^|[\\/])[^\\/]*(?:tokens|credentials|secrets)\.(?:json|txt)|\.(?:pem|p12|key)$|^[a-z][a-z0-9+.-]*:\/\/)/iu.test(arg)
  )) {
    refuse("one-shot task arguments must contain no credentials, credential locators or URLs");
  }
  // The runner is an explicit script argument to Node. Do not accept Node's
  // -e/--eval or other runtime switches through this attended-probe surface.
  if (!win32Path.isAbsolute(args[0]) || !/\.(?:mjs|cjs|js)$/iu.test(args[0])) {
    refuse("one-shot task arguments must begin with an absolute script path");
  }
  const nodePath = options.nodePath ?? process.execPath;
  if (typeof nodePath !== "string" || !win32Path.isAbsolute(nodePath) || /[\u0000-\u001f\u007f"]/u.test(nodePath)) {
    refuse("one-shot tasks require an absolute Node executable path");
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  if (!Number.isFinite(now.getTime())) refuse("one-shot tasks require a valid start time");
  const end = new Date(now.getTime() + expiresMinutes * 60_000);
  if (!Number.isFinite(end.getTime())) refuse("one-shot tasks require a valid expiry time");
  const principal = options.principal ?? null;
  if (principal !== null && !/^sid:S-1-[0-9-]+$/u.test(principal)) {
    refuse("one-shot tasks require a Windows user SID");
  }
  const taskName = `\\Financial Brain\\${name}`;
  const argumentsList = Object.freeze([...args]);
  const serialized = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>Financial Brain attended connect probe</Description></RegistrationInfo><Triggers><TimeTrigger><StartBoundary>${xml(now.toISOString())}</StartBoundary><EndBoundary>${xml(end.toISOString())}</EndBoundary><Enabled>true</Enabled></TimeTrigger></Triggers><Principals><Principal id="Owner">${principal ? `<UserId>${xml(principal.slice(4))}</UserId>` : ""}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><WakeToRun>false</WakeToRun><ExecutionTimeLimit>PT${expiresMinutes}M</ExecutionTimeLimit><DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter></Settings><Actions Context="Owner"><Exec><Command>${xml(nodePath)}</Command><Arguments>${xml(argumentsList.map(quoteWindowsTaskArgument).join(" "))}</Arguments></Exec></Actions></Task>
`;
  return Object.freeze({ name: taskName, command: nodePath, arguments: argumentsList, serialized, start_now: true });
}

function immutableNativeContract(platform, contract) {
  if (platform !== "win32") return contract;
  const { task_enabled: _mutableEnabledState, ...immutable } = contract;
  return immutable;
}

function dailyClock(cron) {
  const match = String(cron || "").trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/u);
  if (!match) throw new Error("operations.daily_refresh.cron must be one daily numeric minute/hour schedule");
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (minute > 59 || hour > 23) throw new Error("operations.daily_refresh.cron contains an invalid daily time");
  return { minute, hour, hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00` };
}

function observedRealpath(path, options = {}) {
  const resolveRealpath = options.nodeRealpath || realpathSync.native || realpathSync;
  try {
    return String(resolveRealpath(path));
  } catch {
    return null;
  }
}

function sameExecutablePath(left, right, platform) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  return platform === "win32"
    ? left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase()
    : left === right;
}

function nodeLauncherDetails(path, platform, options = {}) {
  const exists = options.nodePathExists || existsSync;
  let present = false;
  try { present = Boolean(path && exists(path) === true); } catch { present = false; }
  if (!present) return Object.freeze({ path, present: false, usable: false, realpath: null });

  const realpath = observedRealpath(path, options);
  if (!realpath) return Object.freeze({ path, present: true, usable: false, realpath: null });
  const stat = options.nodePathStat || statSync;
  const access = options.nodePathAccess || accessSync;
  try {
    if (stat(realpath).isFile() !== true) {
      return Object.freeze({ path, present: true, usable: false, realpath });
    }
    access(realpath, fsConstants.X_OK);
    return Object.freeze({ path, present: true, usable: true, realpath });
  } catch {
    return Object.freeze({ path, present: true, usable: false, realpath });
  }
}

function nodeRuntimePaths(platform, executablePath, options = {}) {
  const explicit = options.nodePath ? executablePath(options.nodePath) : null;
  const execPath = executablePath(options.execPath || process.execPath);
  const execRealpath = observedRealpath(execPath, options) || execPath;
  if (explicit) {
    return Object.freeze({ nodePath: explicit, nodeRealpath: observedRealpath(explicit, options) || explicit });
  }

  const pathApi = platform === "win32" ? win32Path : posixPath;
  const candidates = [];
  const pathValue = options.pathValue ?? process.env.PATH ?? process.env.Path ?? "";
  for (const directory of String(pathValue).split(platform === "win32" ? ";" : ":")) {
    if (!directory || !pathApi.isAbsolute(directory)) continue;
    candidates.push(pathApi.join(directory, platform === "win32" ? "node.exe" : "node"));
  }
  const argv0 = String(options.argv0 ?? process.argv0 ?? "");
  if (pathApi.isAbsolute(argv0)) candidates.push(argv0);
  for (const candidate of candidates) {
    const details = nodeLauncherDetails(candidate, platform, options);
    if (!details.usable) continue;
    return Object.freeze({
      nodePath: executablePath(candidate),
      nodeRealpath: details.realpath,
    });
  }
  const fallback = nodeLauncherDetails(execPath, platform, options);
  if (!fallback.usable) throw new Error("the current Node runtime is not a regular executable file");
  return Object.freeze({ nodePath: execPath, nodeRealpath: fallback.realpath || execRealpath });
}

export function buildDailyRefreshDefinition(plan, options = {}) {
  if (!plan?.identity?.id) throw new Error("a daily plan identity is required");
  const platform = options.platform ?? process.platform;
  if (!new Set(["darwin", "win32"]).has(platform)) throw new Error(`daily refresh scheduling is not supported on ${platform}`);
  const clock = dailyClock(plan.cron);
  const name = platform === "darwin"
    ? `com.financialbrain.daily.${plan.identity.id}`
    : `\\Financial Brain\\Daily ${plan.identity.id}`;
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const executablePath = (value) => pathApi.resolve(String(value));
  const { nodePath, nodeRealpath } = nodeRuntimePaths(platform, executablePath, options);
  const urlPath = (value) => fileURLToPath(value, {
    windows: platform === "win32" && /^\/[A-Za-z]:\//u.test(new URL(value).pathname),
  });
  const launcher = options.runnerPath || options.runnerUrl || options.brainPath || options.brainUrl
    ? null : findStableLauncher({ ...options, platform });
  const brainPath = executablePath(launcher || options.brainPath || urlPath(options.brainUrl || new URL("../brain.mjs", import.meta.url)));
  const runnerPath = executablePath(launcher || options.runnerPath || urlPath(options.runnerUrl || new URL("./daily-refresh-run.mjs", import.meta.url)));
  const windowsSid = /^sid:(S-1-(?:[0-9]+-)+[0-9]+)$/u.exec(plan.identity.principal || "")?.[1] ?? null;
  const dailyLogonOwnerSid = platform === "win32" && plan.enabled && plan.ready &&
    options.includeOwnerLogon === true ? windowsSid : null;
  const logon = dailyLogonOwnerSid ? { user_id: dailyLogonOwnerSid, delay: "PT1M", enabled: true } : null;
  // A source started before the runner deadline can finish and record its result.
  const executionTimeLimit = `PT${plan.max_runtime_minutes + 15}M`;
  const payload = {
    contract_version: platform === "win32"
      ? WINDOWS_DAILY_TASK_CONTRACT_VERSION[logon ? "ownerLogon" : "calendar"]
      : 1,
    ...(logon ? { logon_trigger: logon } : {}),
    owner_marker: OWNER_MARKER,
    identity: plan.identity,
    name,
    platform,
    node_path: nodePath,
    brain_path: brainPath,
    runner_path: runnerPath,
    manifest_path: plan.manifest_path,
    manifest_path_hash: plan.manifest_path_hash,
    manifest_content_hash: launcher ? plan.schedule_manifest_content_hash ?? plan.manifest_content_hash : plan.manifest_content_hash,
    source_plan_hash: plan.source_plan_hash,
    cron: plan.cron,
    timezone: plan.timezone,
    max_runtime_minutes: plan.max_runtime_minutes,
  };
  const definitionHash = hash(JSON.stringify(payload));
  const marker = `${OWNER_MARKER}:${plan.identity.id}:${definitionHash}`;
  const args = [runnerPath, "run", plan.manifest_path, options.mailTask ? "--mail-definition-hash" : "--definition-hash", definitionHash];
  const legacy = options.windowsLegacyDirectRunner || options.windowsLegacyGuardedRunner;
  const hostPath = platform !== "win32" || legacy || options.windowsLegacyPowerShell ? null
    : options.windowsHostPath === undefined
      ? ((options.windowsScriptHostDisabled ?? scriptHostIsOff)() ? null : windowsHostPath(launcher)) : options.windowsHostPath;
  const windowsCommand = legacy ? nodePath : hostPath ? windowlessHost : dailyHost;
  const tail = platform === "win32" ? args.map(quoteWindowsTaskArgument).join(" ") : null;
  const windowsArguments = platform !== "win32" ? null : legacy
    ? (options.windowsLegacyDirectRunner ? "" : windowsDailyPrefix) + tail : hiddenDailyArguments(nodePath, tail, hostPath, options.windowsImplicitEngine);
  const logonXml = logon
    ? `<LogonTrigger><Enabled>true</Enabled><Delay>${logon.delay}</Delay><UserId>${xml(logon.user_id)}</UserId></LogonTrigger>`
    : "";
  const macCatchUp = platform === "darwin" && plan.enabled && plan.ready && options.macCatchUp !== false;
  const nativeContract = platform === "darwin"
    ? {
        label: name,
        arguments: [nodePath, ...args],
        hour: clock.hour,
        minute: clock.minute,
        ...(macCatchUp ? { catch_up: true } : {}),
        run_at_load: true,
        process_type: "Background",
      }
    : {
        command: windowsCommand,
        arguments: windowsArguments,
        start_boundary: `2000-01-01T${clock.hhmm}`,
        trigger_enabled: true,
        days_interval: 1,
        user_id: windowsSid,
        logon_type: "InteractiveToken",
        run_level: "LeastPrivilege",
        start_when_available: true,
        multiple_instances_policy: "IgnoreNew",
        execution_time_limit: executionTimeLimit,
        task_enabled: true,
        disallow_start_on_batteries: false,
        stop_on_batteries: false,
        allow_hard_terminate: true,
        run_only_if_network_available: false,
        stop_on_idle_end: true,
        restart_on_idle: false,
        allow_start_on_demand: true,
        hidden: false,
        run_only_if_idle: false,
        wake_to_run: true,
        priority: 7,
      };
  // Task Scheduler persists Enabled inside the task XML. Pausing is allowed to
  // change that one field, so it is verified separately from the immutable
  // executable, trigger, principal, and safety contract.
  const serialized = platform === "darwin"
    ? macPlist(name, nodePath, args, clock, marker, macCatchUp)
    : `<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>${xml(marker)}</Description></RegistrationInfo><Triggers><CalendarTrigger><StartBoundary>2000-01-01T${clock.hhmm}</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>${logonXml}</Triggers><Principals><Principal id="Owner">${windowsSid ? `<UserId>${xml(windowsSid)}</UserId>` : ""}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><IdleSettings><StopOnIdleEnd>true</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><RunOnlyIfIdle>false</RunOnlyIfIdle><WakeToRun>true</WakeToRun><ExecutionTimeLimit>${executionTimeLimit}</ExecutionTimeLimit><Priority>7</Priority></Settings><Actions Context="Owner"><Exec><Command>${xml(windowsCommand)}</Command><Arguments>${xml(windowsArguments)}</Arguments></Exec></Actions></Task>\n`;
  const observed = platform === "win32" ? observedWindowsContract(serialized, { dailyLogonOwnerSid }) : null;
  if (observed?.valid === false) throw new Error("the daily task builder produced an invalid native contract");
  const projectedContract = observed?.contract ?? nativeContract;
  const retry = logon && options.windowsCatchUp !== false
    ? windowsRetryDefinition(plan.identity, serialized, clock) : null;
  const nativeDefinitionHash = hash(JSON.stringify(immutableNativeContract(platform, projectedContract)));
  return Object.freeze({
    ...payload,
    ...(launcher ? { stable_launcher: launcher } : {}),
    // The resolved binary is diagnostic evidence only. The stable launcher is
    // the native contract, so a package-manager retarget does not create drift.
    node_realpath: nodeRealpath,
    log_path: dailyLogPaths(plan.identity, options).log_path,
    definition_hash: definitionHash,
    native_contract: Object.freeze(projectedContract),
    native_definition_hash: nativeDefinitionHash,
    ...(retry ? { retry } : {}),
    serialized,
    receipt: Object.freeze({
      schema_version: 1,
      owner_marker: OWNER_MARKER,
      identity: plan.identity,
      manifest_path_hash: plan.manifest_path_hash,
      manifest_content_hash: payload.manifest_content_hash,
      source_plan_hash: plan.source_plan_hash,
      definition_hash: definitionHash,
      node_path: nodePath,
      node_realpath: nodeRealpath,
      cadence: plan.cron,
      timezone: plan.timezone,
      last_verified_state: "enabled",
    }),
  });
}

// WakeToRun applies to the whole task. Keep the original morning and sign-in
// task byte-for-byte and bind a non-waking task to the very same approved
// action. Its first time is +2h. A seven-hour window includes +4, +6 and +8
// without depending on how Windows treats an exact end boundary.
const retryName = identity => `\\Financial Brain\\Catch up ${identity.id}`;
const retryMarker = serialized => {
  const match = /^financial-brain-daily-retry-v1:(v1-[a-f0-9]+):(sha256:[a-f0-9]{64})$/u.exec(windowsTaskDescription(serialized));
  return match && { identity: match[1], definition_hash: match[2] };
};
function observeRetry(identity, serialized, { resolveUserId } = {}) {
  const { valid, contract } = observedWindowsContract(serialized, { dailyRetry: true, resolveUserId });
  return { identity, platform: "win32", serialized, name: retryName(identity),
    definition_hash: retryMarker(serialized)?.definition_hash, native_contract: contract, native_contract_valid: valid,
    native_definition_hash: valid ? hash(JSON.stringify(immutableNativeContract("win32", contract))) : null };
}
function windowsRetryDefinition(identity, primary, clock) {
  const { interval, duration } = DAILY_CATCHUP_REPETITION;
  const later = dailyClock(`${clock.minute} ${(clock.hour + 2) % 24} * * *`);
  const serialized = primary.replace(OWNER_MARKER + ":", "financial-brain-daily-retry-v1:")
    .replace(/<LogonTrigger>[\s\S]*?<\/LogonTrigger>/u, "")
    .replace("<WakeToRun>true", "<WakeToRun>false")
    .replace("<CalendarTrigger>", `<CalendarTrigger><Repetition><Interval>${interval}</Interval><Duration>${duration}</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>`)
    .replace("T" + clock.hhmm, "T" + later.hhmm);
  const retry = observeRetry(identity, serialized);
  if (!retry.native_contract_valid || !retry.definition_hash) throw new Error("invalid daily retry task");
  return retry;
}

function requireOwned(state) {
  if (state?.exists && state.owned !== true) throw new Error("a foreign schedule collides with this Brain and user identity; nothing was changed");
}

function adapterFor(plan, options) {
  return options.adapter || createNativeDailyRefreshAdapter({
    platform: options.platform,
    home: options.home,
    uid: options.uid,
    spawn: options.spawn,
  });
}

export function nodePathFromDefinition(definition, platform) {
  return platform === "win32"
    ? windowsNodeAction(definition?.native_contract)?.command || null
    : definition?.native_contract?.arguments?.[0] || null;
}

function registeredNodeDetails(definition, platform, options = {}) {
  const path = nodePathFromDefinition(definition, platform);
  return nodeLauncherDetails(path, platform, options);
}

// An update can run under a different Node from the app that has access to
// the owner's files. Keep the app only for its exact, usable registration.
// Rebuild the old trigger form for comparison before adding catch-up.
function withRegisteredMacApp(plan, state, options) {
  if ((options.platform ?? process.platform) !== "darwin" || options.nodePath ||
      !state?.exists || !state.owned || !state.definition?.native_contract_valid ||
      state.loaded_definition_matches === false) return options;
  const nodePath = nodePathFromDefinition(state.definition, "darwin");
  if (!isMacRuntimeApp(nodePath) || !nodeLauncherDetails(nodePath, "darwin", options).usable) return options;
  const registered = buildDailyRefreshDefinition(plan, {
    ...options, nodePath, macCatchUp: state.definition.native_contract.catch_up === true,
  });
  return state.definition.serialized === registered.serialized ? { ...options, nodePath } : options;
}

function sameRetry(left, right) {
  if (!left || !right) return !left && !right;
  return left.definition_hash === right.definition_hash && sameNativeDefinition(left, right);
}

function verifiedState(state, definition, { enabled = true } = {}) {
  return Boolean(state?.exists && state.owned === true && state.enabled === enabled &&
    state.definition?.native_contract_valid !== false && definition.native_contract_valid !== false &&
    sameRetry(state.definition?.retry, definition.retry) &&
    (!definition.retry || state.definition.retry.native_contract_valid && (state.retry_enabled ?? state.enabled) === enabled) &&
    (!enabled || state.loaded !== false) &&
    state.loaded_definition_matches !== false &&
    state.definition?.definition_hash === definition.definition_hash &&
    state.definition?.native_definition_hash === definition.native_definition_hash);
}

function sameNativeDefinition(left, right) {
  // Windows rewrites metadata and element order after registration. Compare the
  // same semantic projection as install/status; invalid parses stay byte-bound.
  if (left?.platform === "win32" && right?.platform === "win32" &&
      left.native_definition_hash && right.native_definition_hash) {
    return left.native_definition_hash === right.native_definition_hash && sameRetry(left.retry, right.retry);
  }
  return left?.serialized === right?.serialized;
}

function sameObservedState(left, right) {
  if (!left?.exists || !right?.exists) return left?.exists === right?.exists;
  return left.owned === right.owned && left.enabled === right.enabled &&
    (!left.definition?.retry || (left.retry_enabled ?? left.enabled) === (right.retry_enabled ?? right.enabled)) &&
    left.definition?.definition_hash === right.definition?.definition_hash &&
    left.definition?.native_definition_hash === right.definition?.native_definition_hash &&
    sameNativeDefinition(left.definition, right.definition) &&
    left.loaded_definition_matches === right.loaded_definition_matches;
}

function sameObservedDefinition(left, right) {
  if (!left?.exists || !right?.exists) return left?.exists === right?.exists;
  return left.owned === right.owned &&
    left.definition?.definition_hash === right.definition?.definition_hash &&
    left.definition?.native_definition_hash === right.definition?.native_definition_hash &&
    sameNativeDefinition(left.definition, right.definition);
}

function concurrentScheduleEdit(message) {
  return Object.assign(new Error(message), { code: "DAILY_REFRESH_CONCURRENT_EDIT" });
}

function requireUnchangedMutationRead(read, identity, expected, message, { definitionOnly = false } = {}) {
  const observed = read(identity);
  requireOwned(observed);
  const matches = definitionOnly
    ? sameObservedDefinition(observed, expected)
    : sameObservedState(observed, expected);
  if (!matches) throw concurrentScheduleEdit(message);
  return observed;
}

export function reconcileDailyRefreshSchedule(plan, options = {}) {
  const action = () => reconcileDailyRefreshScheduleLocked(plan, options);
  return options.settingsLockHeld || !plan?.manifest_path || !existsSync(plan.manifest_path)
    ? action() : withManifestSettingsLock(plan.manifest_path, action);
}

function reconcileDailyRefreshScheduleLocked(plan, options) {
  // Planning can precede a settings writer's lock. Never register that older
  // plan once the writer has committed a different manifest.
  if (/^sha256:[a-f0-9]{64}$/u.test(String(plan?.manifest_content_hash)) && existsSync(plan.manifest_path) &&
      dailyManifestContentHash(JSON.parse(readFileSync(plan.manifest_path, "utf8"))) !== plan.manifest_content_hash) {
    throw concurrentScheduleEdit("the settings changed after daily planning; nothing was registered");
  }
  const desiredEnabled = options.enabled !== false;
  if (desiredEnabled && (!plan?.ready || !plan?.enabled)) throw new Error("an enabled, ready daily plan is required");
  const adapter = adapterFor(plan, options);
  const existing = adapter.read(plan.identity);
  requireOwned(existing);
  if (options.expectedState && !sameObservedState(existing, options.expectedState)) {
    throw concurrentScheduleEdit("the daily task changed after settings recovery inspection; nothing was replaced");
  }
  const definition = (options.buildScheduleDefinition ?? buildDailyRefreshDefinition)(plan, {
    ...withRegisteredMacApp(plan, existing, options), includeOwnerLogon: desiredEnabled && options.includeOwnerLogon !== false,
  });
  // Check before changing Task Scheduler. A packaged view can open a private
  // file through its ordinary-looking path, while Task Scheduler cannot.
  if (desiredEnabled) adapter.verifyRuntime?.(definition, definition);
  if (verifiedState(existing, definition, { enabled: desiredEnabled })) {
    return Object.freeze({ installed: true, enabled: desiredEnabled, verified: true, definition, readback: existing, changed: false });
  }
  const definitionMatches = existing?.exists === true && existing.owned === true &&
    sameRetry(existing.definition?.retry, definition.retry) &&
    existing.definition?.definition_hash === definition.definition_hash &&
    existing.definition?.native_definition_hash === definition.native_definition_hash;
  try {
    if (definitionMatches && existing.enabled !== desiredEnabled) {
      adapter.setEnabled(plan.identity, desiredEnabled, { expected: existing });
    } else {
      adapter.install(definition, { replaceOwned: existing?.exists === true, expected: existing, enabled: desiredEnabled });
      if (!desiredEnabled) adapter.setEnabled(plan.identity, false);
    }
    const readback = adapter.read(plan.identity);
    if (!verifiedState(readback, definition, { enabled: desiredEnabled })) {
      throw new Error("daily refresh exact readback did not match the installed definition");
    }
    if (desiredEnabled) adapter.verifyRuntime?.(readback.definition, definition);
    return Object.freeze({ installed: true, enabled: desiredEnabled, verified: true, definition, readback, changed: true });
  } catch (error) {
    // A refused compare-before-write is not our partial install. Rollback must
    // not overwrite the concurrent edit that caused this refusal.
    if (error?.code === "DAILY_REFRESH_CONCURRENT_EDIT") throw error;
    try {
      const partial = adapter.read(plan.identity);
      requireOwned(partial);
      if (existing?.exists) {
        adapter.install(existing.definition, { replaceOwned: partial?.exists === true, expected: partial, enabled: existing.enabled === true });
        if (existing.enabled !== true) adapter.setEnabled(plan.identity, false);
        const restored = adapter.read(plan.identity);
        if (!verifiedState(restored, existing.definition, { enabled: existing.enabled === true })) {
          throw new Error("the prior definition did not read back exactly");
        }
      } else if (partial?.exists) {
        adapter.remove(plan.identity, { expected: partial });
        if (adapter.read(plan.identity)?.exists) throw new Error("the partial definition still exists");
      }
    } catch (rollbackError) {
      throw new Error(`${error.message}; rollback also failed: ${rollbackError.message}`, { cause: error });
    }
    throw error;
  }
}

export function installDailyRefreshSchedule(plan, options = {}) {
  const saved = reconcileDailyRefreshSchedule(plan, { ...options, enabled: true });
  if (saved.definition.platform === "win32" && !options.buildScheduleDefinition && plan.sources?.length)
    ensureMailRefreshSchedule(plan.manifest_path, plan, options);
  return saved;
}

export function statusDailyRefreshSchedule(plan, options = {}) {
  plan = registeredDailyPlan(plan);
  const platform = options.platform ?? process.platform;
  const adapter = adapterFor(plan, options);
  const state = adapter.read(plan.identity);
  requireOwned(state);
  if (!state?.exists) return Object.freeze({
    ...dailyObservationStatus(plan, { enabled: false }, null, null, options),
    installed: false, enabled: false, verified: true, identity: plan.identity,
  });
  const definitionOptions = { ...options, includeOwnerLogon: options.includeOwnerLogon !== false };
  const expected = buildDailyRefreshDefinition(plan, withRegisteredMacApp(plan, state, definitionOptions));
  const registeredNode = registeredNodeDetails(state.definition, platform, options);
  const registeredForm = platform === "win32" ? registeredWindowsForm(state.definition)
    : { macCatchUp: state.definition?.native_contract?.catch_up === true };
  const registeredPlanDefinition = registeredNode.usable
    ? buildDailyRefreshDefinition(plan, { ...definitionOptions, nodePath: registeredNode.path, ...registeredForm })
    : null;
  const nativeHash = state.definition?.native_definition_hash;
  const missingRetry = expected.retry && !state.definition?.retry;
  const registeredPlanMatches = Boolean(registeredPlanDefinition && nativeHash &&
    (!state.definition?.retry || (sameRetry(state.definition.retry, registeredPlanDefinition.retry) &&
      state.definition.retry.native_contract_valid && (state.retry_enabled ?? state.enabled) === state.enabled)) &&
    state.loaded_definition_matches !== false &&
    state.definition?.definition_hash === registeredPlanDefinition.definition_hash &&
    nativeHash === registeredPlanDefinition.native_definition_hash);
  const nodePathChanged = registeredPlanMatches &&
    !sameExecutablePath(registeredNode.path, expected.node_path, platform);
  let attention = !registeredNode.present
    ? "daily schedule Node binary is missing; run brain daily on <manifest> to repair it"
    : !registeredNode.usable
      ? "daily schedule Node binary is not executable; run brain daily on <manifest> to repair it"
    : nodePathChanged
      ? "daily schedule needs refresh (Node changed)"
      : null;
  const runnerPath = platform === "win32"
    ? registeredWindowsRunner(state.definition)
    : state.definition?.native_contract?.arguments?.[1];
  let runnerUsable = false;
  try {
    const launcher = findStableLauncher({ ...options, platform });
    const target = launcher && runnerPath && sameExecutablePath(runnerPath, launcher, platform)
      ? (lstatSync(launcher).isFile() && stableLauncherTarget(launcher, "daily")) : runnerPath;
    const readable = path => Boolean(path && statSync(path).isFile() && (accessSync(path, fsConstants.R_OK), true));
    // Windows starts the host first. Without that file no load ever begins.
    const host = registeredForm.windowsHostPath;
    runnerUsable = (options.runnerPathUsable ?? readable)(target) === true &&
      (!host || (options.windowsHostUsable ?? readable)(host) === true);
  } catch {}
  if (!runnerUsable) attention ||= platform === "win32" ? WINDOWS_DAILY_TOOLS_MISSING
    : "daily schedule runner is missing or unreadable; repair the installed runtime before turning daily imports on again";
  // The host of another release, or the older host, still runs. Refresh it anyway.
  if (registeredPlanMatches && registeredForm.windowsHostPath !== undefined && nativeHash !== expected.native_definition_hash) {
    attention ||= "daily schedule needs refresh (windowless host)";
  }
  if (registeredPlanMatches && (missingRetry || (platform === "darwin" && expected.native_contract.catch_up && !registeredForm.macCatchUp)))
    attention ||= "daily schedule needs refresh (same-day catch-up)";
  let runtime = state.runtime || null;
  try { if (adapter.runtime) runtime = adapter.runtime(plan.identity, state); } catch { runtime = { known: false }; }
  const nativeFired = runtime?.known === true && runtime.fired !== null
    ? typeof runtime.fired === "boolean" ? runtime.fired : platform === "win32" ? Boolean(runtime.last_run_at || runtime.running) : undefined
    : undefined;
  const summary = { enabled: state.enabled === true, plan_matches_registered_definition: registeredPlanMatches,
    registered_node_usable: registeredNode.usable, catch_up: registeredForm.macCatchUp === true || Boolean(state.definition?.retry) };
  return Object.freeze({
    ...dailyObservationStatus(plan, summary, runtime, runnerUsable, options),
    native_fired: nativeFired,
    native_last_run_at: runtime?.known === true ? runtime.last_run_at : undefined,
    native_exit_code: nativeFired === true && runtime.running !== true ? runtime.exit_code : undefined,
    installed: true,
    enabled: state.enabled === true,
    verified: verifiedState(state, expected, { enabled: state.enabled === true }),
    definition_matches_plan: sameRetry(state.definition?.retry, expected.retry) &&
      state.definition?.definition_hash === expected.definition_hash &&
      state.definition?.native_definition_hash === expected.native_definition_hash,
    plan_matches_registered_definition: registeredPlanMatches,
    registered_node_path: registeredNode.path,
    registered_node_realpath: registeredNode.realpath,
    registered_node_present: registeredNode.present,
    registered_node_usable: registeredNode.usable,
    node_path_changed: nodePathChanged,
    needs_refresh: attention !== null,
    attention,
    identity: plan.identity,
    state,
  });
}

export function pauseDailyRefreshSchedule(plan, options = {}) {
  const adapter = adapterFor(plan, options);
  const state = adapter.read(plan.identity);
  requireOwned(state);
  if (options.expectedState && !sameObservedState(state, options.expectedState)) {
    throw concurrentScheduleEdit("the daily task changed before pause; nothing was changed");
  }
  if (!state?.exists) return Object.freeze({ identity: plan.identity, exists: false, enabled: false, definition: null });
  const snapshot = Object.freeze({ identity: plan.identity, exists: true, enabled: state.enabled === true, definition: state.definition });
  if (state.enabled || state.retry_enabled) adapter.setEnabled(plan.identity, false, { expected: state });
  const readback = adapter.read(plan.identity);
  if (!readback?.exists || readback.owned !== true || readback.enabled !== false || readback.retry_enabled === true ||
      (state.definition?.retry?.native_contract_valid
        ? !sameRetry(state.definition.retry, readback.definition?.retry)
        : state.definition?.retry?.definition_hash !== readback.definition?.retry?.definition_hash) ||
      readback.definition?.definition_hash !== state.definition?.definition_hash) {
    throw new Error("daily refresh pause exact readback failed");
  }
  return snapshot;
}

export function restoreDailyRefreshSchedule(snapshot, options = {}) {
  const adapter = options.adapter || createNativeDailyRefreshAdapter(options);
  if (!snapshot?.exists) return Object.freeze({ restored: false, verified: true });
  const state = adapter.read(snapshot.identity);
  requireOwned(state);
  const requireWindowsRestoreDefinition = (current, definition = snapshot.definition) => {
    if (snapshot.definition?.platform !== "win32") return;
    if (!verifiedState(current, definition, { enabled: current?.enabled === true })) {
      throw concurrentScheduleEdit("the daily definition changed before restore; nothing was enabled or replaced");
    }
  };
  // A multi-task registration can deliberately replace this task before a
  // later step fails. Rollback may use that caller's verified replacement as
  // its comparison target, never a newly observed foreign edit.
  if (state?.exists) {
    requireWindowsRestoreDefinition(state, options.expectedReplacement?.definition || snapshot.definition);
    if (options.expectedReplacement && !sameObservedState(state, options.expectedReplacement)) {
      throw concurrentScheduleEdit("the daily replacement changed before restore; nothing was enabled or replaced");
    }
  }
  if (!state?.exists || state.definition?.definition_hash !== snapshot.definition?.definition_hash ||
      ((snapshot.definition?.platform === "win32" || options.expectedReplacement) &&
        !sameNativeDefinition(state.definition, snapshot.definition))) {
    adapter.install(snapshot.definition, { replaceOwned: state?.exists === true, expected: state, enabled: snapshot.enabled === true });
  }
  const current = adapter.read(snapshot.identity);
  requireWindowsRestoreDefinition(current);
  // A Mac job can be switched on and still not be loaded. Then switching it on loads it.
  if (current?.enabled !== (snapshot.enabled === true) || (current?.enabled && current.loaded === false)) {
    adapter.setEnabled(snapshot.identity, snapshot.enabled === true, { expected: current });
  }
  const readback = adapter.read(snapshot.identity);
  if (!verifiedState(readback, snapshot.definition, { enabled: snapshot.enabled === true })) {
    throw new Error("daily refresh restore exact readback failed");
  }
  return Object.freeze({ restored: true, verified: true, enabled: snapshot.enabled === true });
}

export function removeDailyRefreshSchedule(plan, options = {}) {
  const adapter = adapterFor(plan, options);
  const state = adapter.read(plan.identity);
  requireOwned(state);
  if (!state?.exists) return Object.freeze({ removed: false, verified: true });
  if (state.definition?.platform === "win32" && options.expectedReplacement && !sameObservedState(state, options.expectedReplacement)) {
    throw concurrentScheduleEdit("the daily definition changed before rollback removal; nothing was removed");
  }
  adapter.remove(plan.identity, { expected: state });
  if (adapter.read(plan.identity)?.exists) throw new Error("daily refresh removal exact readback failed");
  return Object.freeze({ removed: true, verified: true });
}

export async function runUpdateWithDailyRefreshPaused({
  scheduler,
  plan,
  runUpdate,
  verifyFinal,
  recomputePlan,
} = {}) {
  if (!scheduler || typeof runUpdate !== "function" || typeof verifyFinal !== "function" || typeof recomputePlan !== "function") {
    throw new TypeError("the update schedule transaction dependencies are incomplete");
  }
  const snapshot = scheduler.snapshotAndPause(plan);
  try {
    const result = await runUpdate();
    const final = await verifyFinal(result);
    if (final?.active !== true || final?.query_ready !== true || final?.pending !== 0) {
      throw new Error("the updated Brain is not active, query-ready, and queue zero; daily imports remain paused");
    }
    if (result?.status === "noop" || result?.status === "rolled-back") {
      scheduler.restore(snapshot);
      return result;
    }
    const updatedPlan = await recomputePlan();
    if (!updatedPlan?.ready) throw new Error("the updated daily refresh plan is not ready; daily imports remain paused");
    const reconciled = scheduler.reconcile(updatedPlan, snapshot);
    if (reconciled?.verified !== true) throw new Error("the updated daily refresh schedule did not pass exact readback");
    return result;
  } catch (error) {
    if (error?.safe_to_restore === true) scheduler.restore(snapshot);
    else scheduler.leavePaused?.(snapshot, error);
    throw error;
  }
}

export function createNativeDailyRefreshAdapter({
  platform = process.platform,
  home = homedir(),
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  spawn = spawnSync,
  environment = process.env,
  taskSpec = null,
  onTaskXmlDecode,
  onRetryTaskXmlDecode,
} = {}) {
  if (platform === "darwin") return macAdapter({ home, uid, spawn });
  if (platform === "win32") {
    const options = { home, spawn, environment, taskSpec, onTaskXmlDecode };
    if (taskSpec && !taskSpec.retryName) return windowsAdapter(options);
    const primary = windowsAdapter(options, { paired: true });
    const retry = windowsAdapter({ ...options, onTaskXmlDecode: onRetryTaskXmlDecode,
      taskSpec: { name: taskSpec?.retryName ?? retryName, marker: retryMarker, observe: observeRetry } }, { paired: true });
    return pairedWindowsAdapter(primary, retry, home);
  }
  throw new Error(`daily refresh scheduling is not supported on ${platform}`);
}

// Expose one schedule to update, rollback, pause and removal. Native actions
// retain the same compare-before-write checks and per-user mutation lock.
// The primary is the admission authority. Disable it first and enable it last.
function pairedWindowsAdapter(primary, retry, home) {
  function read(identity) {
    const state = primary.read(identity);
    if (!state?.owned || !identity.principal?.startsWith("sid:")) return state;
    const later = retry.read(identity);
    if (!later?.exists) return state; // An older daily remains runnable.
    requireOwned(later);
    return { ...state, retry_enabled: later.enabled, definition: { ...state.definition, retry: later.definition } };
  }
  const single = state => {
    if (!state?.definition?.retry) return state;
    const { retry: _later, ...definition } = state.definition;
    return { ...state, definition };
  };
  const laterState = state => state?.definition?.retry ? {
    exists: true, owned: true, enabled: state.retry_enabled ?? state.enabled, definition: state.definition.retry,
  } : null;
  function changeRetry(identity, before, desired, enabled) {
    if (desired) {
      if (!verifiedState(before, desired, { enabled })) {
        retry.install(desired, { replaceOwned: Boolean(before), expected: before, enabled });
      }
      if (!verifiedState(retry.read(identity), desired, { enabled })) throw new Error("daily retry readback failed");
    } else if (before) {
      retry.remove(identity, { expected: before });
      if (retry.read(identity)?.exists) throw new Error("daily retry removal failed");
    }
  }
  return {
    ...primary, read,
    runtime(identity, state) {
      const morning = primary.runtime(identity);
      if (!state?.retry_enabled || !state.definition.retry?.native_contract_valid) return morning;
      const later = retry.runtime(identity);
      // A late success supersedes a morning exit error. A missing observation
      // cannot prove a missed start, even if the other task has never run.
      if (!morning.known || !later.known) return { known: false };
      const latest = later.last_run_at && (!morning.last_run_at ||
        Date.parse(later.last_run_at) > Date.parse(morning.last_run_at)) ? later : morning;
      const next = [morning.next_run_at, later.next_run_at].filter(Boolean).sort((a,b) => Date.parse(a) - Date.parse(b));
      const fired = morning.fired || later.fired ? true : morning.fired === false && later.fired === false ? false : null;
      return { ...latest, fired, running: morning.running || later.running, next_run_at: next[0] ?? null };
    },
    install(definition, { expected = null, replaceOwned = false, enabled = true } = {}) {
      return withWindowsTaskMutationLock(home, definition.identity, () => {
        const { identity } = definition;
        const previous = laterState(expected);
        if (definition.retry || previous) {
          const current = retry.read(identity);
          requireOwned(current);
          if (!sameObservedState(current, previous)) throw concurrentScheduleEdit("daily retry changed before installation");
        }
        if (previous && !definition.retry) changeRetry(identity, previous, null, false);
        primary.install(definition, { expected: single(expected), replaceOwned, enabled });
        if (definition.retry) changeRetry(identity, previous, definition.retry, enabled);
      });
    },
    // Callers hold the state of both tasks. Compare all of it here, then start
    // the daily alone; the retry keeps its own times.
    start(identity, { expected } = {}) {
      return withWindowsTaskMutationLock(home, identity, () => {
        const state = read(identity);
        requireOwned(state);
        if (!sameObservedState(state, expected)) throw concurrentScheduleEdit("the background task changed before its first start");
        primary.start(identity, { expected: single(state) });
      });
    },
    setEnabled(identity, enabled, { expected } = {}) {
      return withWindowsTaskMutationLock(home, identity, () => {
        const state = read(identity);
        requireOwned(state);
        if (expected && !sameObservedState(state, expected)) throw concurrentScheduleEdit("daily tasks changed before restore");
        const later = laterState(state);
        if (!enabled) primary.setEnabled(identity, false, { expected: single(state) });
        if (later && later.enabled !== enabled) retry.setEnabled(identity, enabled, { expected: later });
        if (enabled) primary.setEnabled(identity, true, { expected: single(state) });
      });
    },
    remove(identity, { expected } = {}) {
      return withWindowsTaskMutationLock(home, identity, () => {
        const current = read(identity);
        if (!sameObservedState(current, expected)) throw concurrentScheduleEdit("the daily definition changed before removal");
        changeRetry(identity, laterState(current), null, false);
        primary.remove(identity, { expected: single(current) });
      });
    },
  };
}

function markerOf(serialized, exact = false) {
  const text = String(serialized || "");
  const match = text.match(/financial-brain-daily-refresh-v1:(v1-[a-f0-9]+):(sha256:[a-f0-9]{64})/u);
  if (exact && match?.[0] !== text) return null;
  return match ? { identity: match[1], definition_hash: match[2] } : null;
}

function updateTransactionPath(identity, { home = homedir() } = {}) {
  const id = String(identity?.id || "");
  if (!/^v1-[a-f0-9]{8,64}$/u.test(id)) throw new TypeError("a valid daily refresh identity is required");
  return join(resolve(home), ".brain", "daily-update-transactions", `${id}.json`);
}

export { updateTransactionPath as dailyRefreshUpdateTransactionPath };

function transactionContext(identityOrPlan, options = {}) {
  const identity = identityOrPlan?.identity?.id ? identityOrPlan.identity : identityOrPlan;
  const manifestPath = identityOrPlan?.manifest_path || options.manifestPath || null;
  return { identity, manifestPath };
}

function durableLegacySnapshots(entries = []) {
  return Object.freeze((entries || []).map((entry) => Object.freeze({
    kind: String(entry.kind || ""),
    sourceKey: String(entry.sourceKey || ""),
    ...(entry.provider ? { provider: String(entry.provider) } : {}),
    snapshot: entry.snapshot || null,
  })));
}

export function writeDailyRefreshUpdateTransaction(input = {}, options = {}) {
  const { plan, snapshot, phase, legacySnapshots = [] } = input;
  if (!new Set(["preparing", "paused", "recovery_required"]).has(phase)) {
    throw new TypeError("a valid daily update transaction phase is required");
  }
  if (!plan?.identity?.id || !snapshot || snapshot.identity?.id !== plan.identity.id) {
    throw new TypeError("the daily update snapshot does not match the plan identity");
  }
  const now = options.now ? options.now() : new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError("the daily update transaction clock is invalid");
  const path = updateTransactionPath(plan.identity, options);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  let prior = null;
  if (existsSync(path)) {
    try { prior = JSON.parse(readFileSync(path, "utf8")); } catch {
      throw new Error("the daily update transaction receipt is malformed");
    }
    if (!prior || typeof prior !== "object" || Array.isArray(prior)) {
      throw new Error("the daily update transaction receipt is malformed");
    }
  }
  if (input.remoteMutationMayHaveStarted !== undefined && typeof input.remoteMutationMayHaveStarted !== "boolean") {
    throw new TypeError("the daily update remote mutation intent is invalid");
  }
  // Monotonic across retries. Older receipts cannot prove that their update
  // stopped before dispatch, so absence of the marker must fail closed.
  const remoteMutationMayHaveStarted = input.remoteMutationMayHaveStarted === true ||
    (prior !== null && prior.remote_mutation_may_have_started !== false);
  const transactionId = /^[a-f0-9]{32}$/u.test(String(prior?.transaction_id || ""))
    ? prior.transaction_id
    : randomBytes(16).toString("hex");
  const authorizedDefinition = Object.hasOwn(input, "authorizedDefinition")
    ? input.authorizedDefinition
    : prior?.authorized_definition ?? snapshot.definition ?? null;
  const reconciliation = Object.freeze({
    daily_definition: input.reconciliation?.daily_definition ?? prior?.reconciliation?.daily_definition ?? "pending",
    source_expectations: input.reconciliation?.source_expectations ?? prior?.reconciliation?.source_expectations ?? "pending",
  });
  if ((authorizedDefinition !== null &&
       (authorizedDefinition?.identity?.id !== plan.identity.id ||
        !/^sha256:[a-f0-9]{64}$/u.test(String(authorizedDefinition?.definition_hash || "")) ||
        !/^sha256:[a-f0-9]{64}$/u.test(String(authorizedDefinition?.native_definition_hash || "")))) ||
      !new Set(["pending", "verified"]).has(reconciliation.daily_definition) ||
      !new Set(["pending", "verified"]).has(reconciliation.source_expectations)) {
    throw new TypeError("the daily update recovery authorization is invalid");
  }
  const receipt = Object.freeze({
    schema_version: 1,
    kind: "daily_refresh_update_transaction",
    identity: plan.identity,
    transaction_id: transactionId,
    manifest_path_hash: plan.manifest_path_hash,
    manifest_content_hash: plan.manifest_content_hash,
    source_plan_hash: plan.source_plan_hash,
    phase,
    remote_mutation_may_have_started: remoteMutationMayHaveStarted,
    updated_at: now.toISOString(),
    snapshot: Object.freeze({
      exists: snapshot.exists === true,
      enabled: snapshot.enabled === true,
      identity: snapshot.identity,
      definition: snapshot.definition || null,
    }),
    authorized_definition: authorizedDefinition,
    reconciliation,
    recovery: input.recovery ?? prior?.recovery ?? null,
    legacy_snapshots: durableLegacySnapshots(legacySnapshots),
    bridge_snapshots: input.bridgeSnapshots ?? prior?.bridge_snapshots ?? [],
  });
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    // Windows can briefly hold the previous receipt open (scan, index, sync).
    replaceFileWithRetrySync(temporary, path, { platform: options.platform });
    chmodSync(path, 0o600);
    writeBrainRecoveryFence({
      manifestPath: plan.manifest_path,
      transactionId,
      platform: options.platform,
      machineLockRoot: options.machineLockRoot,
    });
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
  return receipt;
}

export function readDailyRefreshUpdateTransaction(identityOrPlan, options = {}) {
  const { identity, manifestPath } = transactionContext(identityOrPlan, options);
  const path = updateTransactionPath(identity, options);
  const fence = manifestPath ? readBrainRecoveryFence({
    manifestPath,
    platform: options.platform,
    machineLockRoot: options.machineLockRoot,
  }) : null;
  if (!existsSync(path)) {
    return fence ? Object.freeze({
      schema_version: 1,
      kind: "daily_refresh_update_transaction",
      phase: "recovery_required",
      shared_fence: true,
      transaction_id: fence.transaction_id,
      identity,
    }) : null;
  }
  const state = lstatSync(path);
  if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1 || state.size > 1024 * 1024) {
    throw new Error("the daily update transaction receipt is unsafe");
  }
  if (process.platform !== "win32" && (state.mode & 0o077) !== 0) {
    throw new Error("the daily update transaction receipt is not private");
  }
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch {
    throw new Error("the daily update transaction receipt is malformed");
  }
  if (value?.schema_version !== 1 || value?.kind !== "daily_refresh_update_transaction" ||
      value?.identity?.id !== identity.id ||
      !/^[a-f0-9]{32}$/u.test(String(value?.transaction_id || "")) ||
      !new Set(["preparing", "paused", "recovery_required"]).has(value?.phase)) {
    throw new Error("the daily update transaction receipt is malformed");
  }
  if (Object.hasOwn(value, "remote_mutation_may_have_started") &&
      typeof value.remote_mutation_may_have_started !== "boolean") {
    throw new Error("the daily update transaction receipt is malformed");
  }
  const authorizedDefinition = value.authorized_definition ?? value.snapshot?.definition ?? null;
  const reconciliation = value.reconciliation ?? {
    daily_definition: "pending",
    source_expectations: "pending",
  };
  if ((authorizedDefinition !== null &&
       (authorizedDefinition?.identity?.id !== identity.id ||
        !/^sha256:[a-f0-9]{64}$/u.test(String(authorizedDefinition?.definition_hash || "")) ||
        !/^sha256:[a-f0-9]{64}$/u.test(String(authorizedDefinition?.native_definition_hash || "")))) ||
      !new Set(["pending", "verified"]).has(reconciliation?.daily_definition) ||
      !new Set(["pending", "verified"]).has(reconciliation?.source_expectations)) {
    throw new Error("the daily update transaction receipt is malformed");
  }
  if (fence && fence.transaction_id !== value.transaction_id) {
    throw new Error("the daily update transaction does not match the Brain recovery fence");
  }
  if (manifestPath && !fence) return null;
  return Object.freeze({
    ...value,
    remote_mutation_may_have_started: value.remote_mutation_may_have_started !== false,
    authorized_definition: authorizedDefinition,
    reconciliation: Object.freeze(reconciliation),
  });
}

export function clearDailyRefreshUpdateTransaction(identityOrPlan, options = {}) {
  const { identity, manifestPath } = transactionContext(identityOrPlan, options);
  const path = updateTransactionPath(identity, options);
  if (!existsSync(path)) {
    const fence = manifestPath ? readBrainRecoveryFence({
      manifestPath,
      platform: options.platform,
      machineLockRoot: options.machineLockRoot,
    }) : null;
    if (fence) throw new Error("the Brain recovery fence has no local schedule transaction");
    return false;
  }
  const state = lstatSync(path);
  if (!state.isFile() || state.isSymbolicLink() || state.nlink !== 1) {
    throw new Error("the daily update transaction receipt is unsafe");
  }
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch {
    throw new Error("the daily update transaction receipt is malformed");
  }
  // Keep bridge recovery evidence after completion without leaving a fence
  // that would prevent the owner from approving the permanent daily task.
  if (value.bridge_snapshots?.length || value.legacy_snapshots?.some(entry => entry.snapshot?.savedDefinitions)) {
    const history = join(dirname(path), "history");
    mkdirSync(history, { recursive: true, mode: 0o700 });
    if (!lstatSync(history).isDirectory() || lstatSync(history).isSymbolicLink() ||
        !/^[a-f0-9]{32}$/u.test(String(value.transaction_id))) {
      throw new Error("the daily update history is unsafe");
    }
    chmodSync(history, 0o700);
    const archive = join(history, `${value.transaction_id}.json`);
    const temporary = `${archive}.tmp-${randomBytes(8).toString("hex")}`;
    try {
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      replaceFileWithRetrySync(temporary, archive, { platform: options.platform });
    } finally {
      try { unlinkSync(temporary); } catch {}
    }
  }
  if (manifestPath) {
    clearBrainRecoveryFence({
      manifestPath,
      transactionId: value.transaction_id,
      platform: options.platform,
      machineLockRoot: options.machineLockRoot,
    });
  }
  // The fence is already gone, so a brief Windows hold on the finished receipt
  // must not turn completed work into a failure at its last step.
  removeFileWithRetrySync(path, { platform: options.platform });
  return true;
}

function decodeXml(value) {
  return String(value || "").replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
}

function sameNames(actual, expected) {
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

function macCalendar(clock, catchUp) {
  const slot = offset => `<dict><key>Hour</key><integer>${(clock.hour + offset) % 24}</integer><key>Minute</key><integer>${clock.minute}</integer></dict>`;
  return catchUp ? `<array>${[0, 2, 4, 6, 8].map(slot).join("")}</array>` : slot(0);
}

// launchd associates background activity with the signed app that runs it.
// The executable determines the only permitted extra key and its value.
export const isMacRuntimeApp = path => typeof path === "string" && posixPath.isAbsolute(path) &&
  posixPath.resolve(path) === path && !/[\x00-\x1f\x7f]/u.test(path) &&
  path.endsWith("/Financial Brain.app/Contents/MacOS/Financial Brain");
const appIdentifier = "<key>AssociatedBundleIdentifiers</key><array><string>ai.financialbrain.runtime</string></array>\n";

function macPlist(name, nodePath, args, clock, marker, catchUp = false) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${xml(name)}</string>\n${isMacRuntimeApp(nodePath) ? appIdentifier : ""}<key>ProgramArguments</key><array><string>${xml(nodePath)}</string>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>\n<key>StartCalendarInterval</key>${macCalendar(clock, catchUp)}\n<key>RunAtLoad</key><true/>\n<key>ProcessType</key><string>Background</string>\n<!-- ${marker} -->\n</dict></plist>\n`;
}

function observedMacContract(serialized) {
  const argumentsBlock = String(serialized).match(/<key>ProgramArguments<\/key><array>([\s\S]*?)<\/array>/iu)?.[1] || "";
  const argumentsList = [...argumentsBlock.matchAll(/<string>([\s\S]*?)<\/string>/giu)].map((match) => decodeXml(match[1]));
  const calendar = String(serialized).split("<key>StartCalendarInterval</key>")[1]?.split("<key>RunAtLoad</key>")[0]?.trim() || "";
  const catchUp = calendar.startsWith("<array>");
  const integerAfter = (key) => Number(calendar.match(new RegExp(`<key>${key}<\\/key><integer>(\\d+)<\\/integer>`, "iu"))?.[1]);
  const contract = {
    label: String(serialized).match(/<key>Label<\/key><string>([\s\S]*?)<\/string>/iu) ?
      decodeXml(String(serialized).match(/<key>Label<\/key><string>([\s\S]*?)<\/string>/iu)[1]) : null,
    arguments: argumentsList,
    hour: integerAfter("Hour"),
    minute: integerAfter("Minute"),
    ...(catchUp ? { catch_up: true } : {}),
    run_at_load: /<key>RunAtLoad<\/key><true\s*\/>/iu.test(serialized),
    process_type: String(serialized).match(/<key>ProcessType<\/key><string>([\s\S]*?)<\/string>/iu) ?
      decodeXml(String(serialized).match(/<key>ProcessType<\/key><string>([\s\S]*?)<\/string>/iu)[1]) : null,
  };
  const keys = [...String(serialized).matchAll(/<key>([^<]+)<\/key>/gu)].map((match) => match[1]);
  const app = keys.includes("AssociatedBundleIdentifiers");
  const valid = (!app || (isMacRuntimeApp(argumentsList[0]) && serialized.includes(appIdentifier + "<key>ProgramArguments</key>"))) &&
    argumentsList.length === 6 && contract.hour < 24 && contract.minute < 60 &&
    calendar === macCalendar(contract, catchUp) &&
    [...String(serialized).matchAll(/<key>ProgramArguments<\/key>/giu)].length === 1 &&
    [...String(serialized).matchAll(/<key>StartCalendarInterval<\/key>/giu)].length === 1 &&
    [...String(serialized).matchAll(/<key>Label<\/key>/giu)].length === 1 &&
    sameNames(keys, ["Label", ...(app ? ["AssociatedBundleIdentifiers"] : []), "ProgramArguments", "StartCalendarInterval", ...Array(catchUp ? 5 : 1).fill(["Hour", "Minute"]).flat(), "RunAtLoad", "ProcessType"]);
  return { valid, contract };
}

function definitionFromNative(identity, serialized, platform, options = {}) {
  let observed = platform === "win32"
    ? observedWindowsContract(serialized, options)
    : observedMacContract(serialized);
  if (platform === "win32" && !observed.valid && identity.principal?.startsWith("sid:")) {
    observed = observedWindowsContract(serialized, { ...options, dailyLogonOwnerSid: identity.principal.slice(4) });
  }
  const marker = markerOf(platform === "win32" ? observed.description : serialized, platform === "win32");
  return {
    platform,
    identity,
    definition_hash: marker?.definition_hash || null,
    native_contract: observed.contract,
    native_definition_hash: observed.valid
      ? hash(JSON.stringify(immutableNativeContract(platform, observed.contract)))
      : null,
    native_contract_valid: observed.valid,
    serialized,
  };
}

function loadedMacProgramMatches(serialized, output) {
  const expected = observedMacContract(serialized);
  if (!expected.valid) return false;
  const text = String(output || "");
  const match = text.match(/^\s*program\s*=\s*(.+?)\s*$/imu);
  const block = text.match(/^\s*arguments\s*=\s*\{([\s\S]*?)^\s*\}\s*$/imu)?.[1] || null;
  if (!match || block === null || match[1] !== expected.contract.arguments[0]) return false;
  const observedArguments = block.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
    .map((line) => line.replace(/^\d+\s*=\s*/u, ""));
  return observedArguments.length === expected.contract.arguments.length &&
    observedArguments.every((argument, index) => argument === expected.contract.arguments[index]);
}

/** Same lock as on Windows: it recovers from a dead owner. launchd kills the daily
 * job when an update inside it pauses that job. Up to 0.4.81 this left an EMPTY
 * folder behind for ever; no launchctl change takes ten minutes, so clear it. */
function withScheduleMutationLock(home, identity, task) {
  const path = join(resolve(home), ".brain", "schedule-mutations", `${identity.id}.lock`);
  const left = lstatSync(path, { throwIfNoEntry: false });
  if (left?.isDirectory() && Date.now() - left.mtimeMs > 10 * 60_000) {
    try { rmdirSync(path); } catch { /* not empty: a named owner decides below */ }
  }
  return withWindowsTaskMutationLock(home, identity, task, { platform: "darwin" });
}

function macAdapter({ home, uid, spawn }) {
  if (!Number.isInteger(uid) || uid < 0) throw new Error("the macOS user id is unavailable");
  const launchctl = (args) => {
    const result = runLocalCheck(spawn, "/bin/launchctl", args, {
      encoding: "utf8", timeout: LOCAL_CHECK_MS, killSignal: "SIGKILL",
      env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    }, { retry: false });
    if (result?.error) throw result.error;
    return result;
  };
  const pathOf = (identity) => join(resolve(home), "Library", "LaunchAgents", `com.financialbrain.daily.${identity.id}.plist`);
  const serviceOf = (identity) => `gui/${uid}/com.financialbrain.daily.${identity.id}`;
  const read = (identity) => {
    const path = pathOf(identity);
    if (!existsSync(path)) return null;
    const fileState = lstatSync(path);
    if (!fileState.isFile() || fileState.isSymbolicLink() || fileState.nlink !== 1 ||
        (typeof process.getuid === "function" && fileState.uid !== process.getuid())) {
      throw new Error("the macOS daily refresh definition is unsafe");
    }
    const serialized = readFileSync(path, "utf8");
    const status = launchctl(["print", serviceOf(identity)]);
    if (status?.status !== 0 && status?.status !== 1 && status?.status !== 113) {
      throw new Error("the macOS daily refresh service could not be inspected");
    }
    const disabledState = launchctl(["print-disabled", `gui/${uid}`]);
    if (disabledState?.status !== 0) throw new Error("the macOS daily refresh disabled state could not be inspected");
    // macOS through 26 prints "=> true" for a disabled service; macOS 27
    // prints "=> disabled" (and "=> enabled" for an enabled one).
    const disabled = new RegExp(`"?com\\.financialbrain\\.daily\\.${identity.id}"?\\s*=>\\s*(?:true|disabled)\\b`, "u").test(String(disabledState.stdout || ""));
    const definition = definitionFromNative(identity, serialized, "darwin");
    return {
      exists: true,
      owned: markerOf(serialized)?.identity === identity.id,
      enabled: !disabled,
      runtime: {
        known: status?.status === 0,
        fired: (() => {
          const runs = /^\s*runs = (\d+)\s*$/mu.exec(String(status.stdout || ""));
          return runs ? Number(runs[1]) > 0 : undefined;
        })(),
        running: /(?:^|\n)\s*state = running\s*(?:\n|$)/u.test(String(status.stdout || "")),
        signal: /last terminating signal = (?:[^\n:]+: )?(\d+)/u.test(String(status.stdout || ""))
          ? Number(String(status.stdout).match(/last terminating signal = (?:[^\n:]+: )?(\d+)/u)[1]) : null,
        exit_code: /last exit code = (-?\d+)/u.test(String(status.stdout || ""))
          ? Number(String(status.stdout).match(/last exit code = (-?\d+)/u)[1]) : null,
      },
      loaded: status?.status === 0,
      loaded_definition_matches: status?.status === 0
        ? loadedMacProgramMatches(serialized, status.stdout)
        : null,
      definition,
    };
  };
  return {
    read,
    install(definition, { replaceOwned = false, expected = null, enabled = true } = {}) {
      return withScheduleMutationLock(home, definition.identity, () => {
        const path = pathOf(definition.identity);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const staged = `${path}.tmp-${process.pid}`;
        try {
          writeFileSync(staged, definition.serialized, { mode: 0o600, flag: "wx" });
          const current = read(definition.identity);
          if (!sameObservedState(current, expected)) throw concurrentScheduleEdit("the daily definition changed before installation; nothing was replaced");
          if (current?.exists) {
            requireOwned(current);
            if (!replaceOwned) throw new Error("the owned daily definition appeared during installation; nothing was replaced");
            requireUnchangedMutationRead(
              read,
              definition.identity,
              current,
              "the daily definition changed immediately before replacement; nothing was replaced",
            );
            launchctl(["bootout", serviceOf(definition.identity)]);
          }
          requireUnchangedMutationRead(
            read,
            definition.identity,
            current,
            "the daily definition changed immediately before installation; nothing was replaced",
            { definitionOnly: true },
          );
          renameSync(staged, path);
          const installed = read(definition.identity);
          if (!installed?.exists || installed.owned !== true ||
              installed.definition?.definition_hash !== definition.definition_hash ||
              installed.definition?.native_definition_hash !== definition.native_definition_hash) {
            throw new Error("the installed daily definition changed before launchd enable; nothing was loaded");
          }
          const toggled = launchctl([enabled ? "enable" : "disable", serviceOf(definition.identity)]);
          requireUnchangedMutationRead(
            read,
            definition.identity,
            installed,
            "the installed daily definition changed before launchd bootstrap; nothing was loaded",
            { definitionOnly: true },
          );
          const loaded = enabled ? launchctl(["bootstrap", `gui/${uid}`, path]) : { status: 0 };
          if (toggled?.status !== 0 || loaded?.status !== 0) throw new Error("launchd refused the daily refresh definition");
        } finally {
          try { unlinkSync(staged); } catch {}
        }
      });
    },
    setEnabled(identity, enabled) {
      return withScheduleMutationLock(home, identity, () => {
        const current = read(identity);
        requireOwned(current);
        requireUnchangedMutationRead(
          read,
          identity,
          current,
          `the daily definition changed immediately before ${enabled ? "restore" : "pause"}; nothing was changed`,
        );
        if (enabled) {
          const enabledResult = launchctl(["enable", serviceOf(identity)]);
          if (enabledResult?.status !== 0) throw new Error("launchd could not persistently enable daily refresh");
          requireUnchangedMutationRead(
            read,
            identity,
            current,
            "the daily definition changed before launchd bootstrap; nothing was loaded",
            { definitionOnly: true },
          );
          const loaded = launchctl(["bootstrap", `gui/${uid}`, pathOf(identity)]);
          if (loaded?.status !== 0) throw new Error("launchd could not restore daily refresh");
        } else {
          const stopped = launchctl(["bootout", serviceOf(identity)]);
          // 3 is macOS 27's "No such process": the job was not loaded, so it is stopped already.
          if (![0, 1, 3, 113].includes(stopped?.status)) throw new Error("launchd could not pause daily refresh");
          requireUnchangedMutationRead(
            read,
            identity,
            current,
            "the daily definition changed before launchd disable; nothing else was changed",
            { definitionOnly: true },
          );
          const disabled = launchctl(["disable", serviceOf(identity)]);
          if (disabled?.status !== 0) throw new Error("launchd could not persistently disable daily refresh");
        }
      });
    },
    // Without -k a job that already runs is left alone.
    start(identity, { expected } = {}) {
      return withScheduleMutationLock(home, identity, () => {
        const current = read(identity);
        requireOwned(current);
        if (!sameObservedState(current, expected) || !current.enabled) throw concurrentScheduleEdit("the background job changed before its first start");
        if (launchctl(["kickstart", serviceOf(identity)])?.status !== 0) throw new Error("launchd could not start the background job");
      });
    },
    // The saved helper has finished and released the lifecycle lease. A
    // bootout can terminate this process immediately, so remove its plist
    // first, under the same lock as registration. Never stop another PID.
    retireFinishedRecovery(identity, entry, manifestPath, hash) {
      return withScheduleMutationLock(home, identity, () => {
        const state = read(identity);
        if (!state?.owned || !state.loaded_definition_matches || !state.runtime.running) return;
        const def = state.definition;
        const contract = def.native_contract;
        const name = `com.financialbrain.daily.${identity.id}`;
        if (!def.native_contract_valid || def.definition_hash !== hash ||
            def.serialized !== macPlist(name, contract.arguments[0], [entry, "run", manifestPath, "--definition-hash", hash],
              contract, `${OWNER_MARKER}:${identity.id}:${hash}`)) return;
        const service = serviceOf(identity);
        const live = launchctl(["print", service]);
        if (live?.status !== 0 || !loadedMacProgramMatches(def.serialized, live.stdout) ||
            /^\s*pid = (\d+)\s*$/mu.exec(live.stdout)?.[1] !== String(process.pid)) return;
        requireUnchangedMutationRead(read, identity, state, "The recovery task changed before cleanup.");
        unlinkSync(pathOf(identity));
        if (launchctl(["bootout", service])?.status !== 0 && launchctl(["print", service])?.status !== 113) {
          writeFileSync(pathOf(identity), def.serialized, { mode: 0o600, flag: "wx" });
          throw new Error("The saved task could not be checked.");
        }
      });
    },
    // Only the explicit daily repair path may retire an old companion.
    // It can predate the current manifest hash, so compare the complete native
    // envelope and loaded arguments, not just a label or a new plan hash.
    retireIdleRecovery(identity, plan, assertIdle) {
      return withScheduleMutationLock(home, identity, () => {
        const service = serviceOf(identity);
        const file = pathOf(identity);
        const absent = () => launchctl(["print", service])?.status === 113;
        const unsafe = () => { throw new Error("Update recovery retirement could not be verified. Ask your installer to check it."); };
        assertIdle();
        for (const directory of [dirname(dirname(file)), dirname(file)]) {
          const entry = lstatSync(directory, { throwIfNoEntry: false });
          if (entry && (!entry.isDirectory() || entry.uid !== uid)) unsafe();
        }
        const state = read(identity);
        if (!state) {
          if (lstatSync(file, { throwIfNoEntry: false }) || !absent()) unsafe();
          return "absent";
        }
        const def = state.definition;
        const contract = def.native_contract;
        const [node, entry, action, manifest, flag, hash] = contract.arguments;
        const name = `com.financialbrain.daily.${identity.id}`;
        const root = join(resolve(home), ".brain", "update-recovery", plan.identity.id);
        if (!state.owned || !state.loaded_definition_matches || !def.native_contract_valid ||
            !posixPath.isAbsolute(node) || dirname(dirname(entry)) !== root ||
            !/^code-[a-zA-Z0-9]{6}$/u.test(posixPath.basename(dirname(entry))) ||
            entry !== join(dirname(entry), "run.mjs") || manifest !== plan.manifest_path ||
            action !== "run" || flag !== "--definition-hash" || hash !== def.definition_hash ||
            contract.hour !== dailyClock(plan.cron).hour || contract.minute !== dailyClock(plan.cron).minute ||
            def.serialized !== macPlist(name, node, contract.arguments.slice(1), contract,
              `${OWNER_MARKER}:${identity.id}:${hash}`)) unsafe();
        const latest = requireUnchangedMutationRead(read, identity, state, "The recovery definition changed before retirement.");
        if (latest.runtime?.running) unsafe();
        assertIdle();
        const idle = launchctl(["print", service]);
        if (idle?.status !== 0 || !loadedMacProgramMatches(def.serialized, idle.stdout) ||
            !/^\s*state = not running\s*$/mu.test(idle.stdout)) unsafe();
        if (launchctl(["bootout", service])?.status !== 0 || !absent()) unsafe();
        requireUnchangedMutationRead(read, identity, state, "The recovery file changed during retirement.", { definitionOnly: true });
        assertIdle();
        if (!absent()) unsafe();
        unlinkSync(file);
        if (lstatSync(file, { throwIfNoEntry: false }) || !absent()) unsafe();
        return "removed";
      });
    },
    remove(identity, { expected = null } = {}) {
      return withScheduleMutationLock(home, identity, () => {
        const current = read(identity);
        requireOwned(current);
        if (!sameObservedState(current, expected)) throw new Error("the daily definition changed before removal; nothing was removed");
        requireUnchangedMutationRead(
          read,
          identity,
          current,
          "the daily definition changed immediately before removal; nothing was removed",
        );
        launchctl(["bootout", serviceOf(identity)]);
        requireUnchangedMutationRead(
          read,
          identity,
          current,
          "the daily definition changed before its file could be removed; nothing was removed",
          { definitionOnly: true },
        );
        unlinkSync(pathOf(identity));
      });
    },
  };
}

export function parseWindowsTaskInventory(output) {
  const rows = String(output || "")
    .replace(/^\ufeff/u, "")
    .split(/\r\n|[\r\n]/u)
    .filter((line) => !/^\s*$/u.test(line));
  if (!rows.length) throw new DailyRefreshInspectionError();
  const names = rows.map((line) => {
    const fields = [];
    let index = 0;
    while (index < line.length) {
      if (line[index] !== '"') throw new DailyRefreshInspectionError();
      index += 1;
      let field = "";
      let closed = false;
      while (index < line.length) {
        if (line[index] === '"' && line[index + 1] === '"') { field += '"'; index += 2; continue; }
        if (line[index] === '"') { index += 1; closed = true; break; }
        field += line[index++];
      }
      if (!closed || (index < line.length && line[index] !== ",")) {
        throw new DailyRefreshInspectionError();
      }
      fields.push(field);
      if (index < line.length) {
        index += 1;
        if (index === line.length) throw new DailyRefreshInspectionError();
      }
    }
    // /Query without /V has exactly these three columns. The localized next-run
    // time and status may legitimately be empty or N/A; only the task name is
    // required to prove that a complete row participates in the inventory.
    if (fields.length !== 3 || !fields[0]) throw new DailyRefreshInspectionError();
    return fields[0];
  });
  return Object.freeze(names);
}

export const windowsTaskIdentity = name => name.toLowerCase();

export function readWindowsTaskInventory(inventory) {
  if (inventory?.status !== 0 || String(inventory.stderr ?? "").trim()) {
    throw new DailyRefreshInspectionError();
  }
  return parseWindowsTaskInventory(inventory.stdout);
}

export function windowsTaskAbsenceConfirmed(name, result, inventory, nativeOptions) {
  // The inventory can omit tasks the caller cannot read. Require the targeted
  // query to explicitly report absence too. schtasks uses the same exit code
  // for different failures, so confirm unrecognized messages through COM.
  if (result.status !== 1 || String(result.stdout ?? "").trim() || readWindowsTaskInventory(inventory)
    .some(candidate => windowsTaskIdentity(candidate) === windowsTaskIdentity(name))) return false;
  return /^ERROR: The system cannot find the (?:file|path) specified\.$/u.test(String(result.stderr ?? "").trim()) ||
    windowsTaskMissingByCode(name, nativeOptions);
}

function windowsAdapter({ home, spawn, environment, taskSpec = null, onTaskXmlDecode }, { paired = false } = {}) {
  // Only pairedWindowsAdapter can use these two private task adapters. It
  // acquires the identity lock before the first read and holds it across both
  // writes. A single task takes the same lock here. Never nest the lock.
  const mutate = paired ? (_home, _identity, task) => task() : withWindowsTaskMutationLock;
  const taskName = taskSpec?.name || ((identity) => `\\Financial Brain\\Daily ${identity.id}`);
  const systemRoot = environment.SystemRoot || environment.SYSTEMROOT || environment.WINDIR;
  // Unit tests on another host inject the process runner. A real Windows process
  // must use the OS-owned executable directly because the allowlisted child
  // environment deliberately has no PATH.
  if (process.platform === "win32" && !win32Path.isAbsolute(String(systemRoot || ""))) {
    throw new DailyRefreshInspectionError("the Windows system runtime directory is unavailable");
  }
  const command = win32Path.isAbsolute(String(systemRoot || ""))
    ? win32Path.join(systemRoot, "System32", "schtasks.exe")
    : "fixture-windows-schtasks";
  const childEnvironment = {};
  if (systemRoot) childEnvironment.SystemRoot = systemRoot;
  if (environment.WINDIR) childEnvironment.WINDIR = environment.WINDIR;
  const run = (args) => {
    let result;
    try {
      // A cold scheduler can stall either the named query or the inventory.
      // Only reads can be repeated. A timed-out write may already have run.
      result = runLocalCheck(spawn, command, args, {
        encoding: args.includes("/XML") ? null : "utf8",
        windowsHide: true,
        env: childEnvironment,
        timeout: LOCAL_CHECK_MS,
        maxBuffer: 4 * 1024 * 1024,
      }, { retry: args[0] === "/Query" });
    } catch {
      throw new DailyRefreshInspectionError("the Windows scheduler operation failed to return; its outcome is unknown and requires recovery");
    }
    // A timeout can follow a successful native mutation. It cannot prove an
    // absent task, even if a later inventory happens to omit it.
    if (!result || result.error || result.signal || result.status === null) {
      throw new DailyRefreshInspectionError("the Windows scheduler operation timed out or was interrupted; its outcome is unknown and requires recovery");
    }
    return result;
  };
  let currentUser;
  const resolveUserId = (user) => {
    if (currentUser === undefined) {
      const result = spawn(win32Path.join(systemRoot || "", "System32", "whoami.exe"),
        ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, env: childEnvironment, timeout: 60_000, maxBuffer: 16384 });
      if (!result || result.error || result.signal || result.status === null) {
        throw new DailyRefreshInspectionError("the Windows principal lookup has an unknown outcome; keep the recovery state");
      }
      const match = result?.status === 0 && String(result.stdout || "").trim()
        .match(/^"((?:[^"]|"")*)","(S-1-\d+(?:-\d+)+)"$/u);
      currentUser = match ? { name: match[1].replaceAll('""', '"'), sid: match[2] } : null;
    }
    if (!currentUser) return user;
    return currentUser.name.includes("\\") && currentUser.name.toLowerCase() === user.toLowerCase() ? currentUser.sid : user;
  };
  const read = (identity) => {
    const name = taskName(identity);
    const result = run(["/Query", "/TN", name, "/XML"]);
    if (result?.status !== 0) {
      const inventory = run(["/Query", "/FO", "CSV", "/NH"]);
      if (windowsTaskAbsenceConfirmed(name, result, inventory, { spawn, systemRoot, environment: childEnvironment })) return null;
      throw new DailyRefreshInspectionError();
    }
    let serialized;
    try {
      serialized = decodeWindowsTaskXml(result.stdout, {
        spawn, systemRoot, environment: childEnvironment, taskName: name, onDecode: onTaskXmlDecode,
      });
    } catch (cause) {
      throw new DailyRefreshInspectionError(cause?.code === "WINDOWS_TASK_POWERSHELL_RESTRICTED"
        ? cause.message : "the Windows daily refresh task XML could not be decoded losslessly");
    }
    const definition = taskSpec?.observe ? taskSpec.observe(identity, serialized, { resolveUserId })
      : definitionFromNative(identity, serialized, "win32", { resolveUserId });
    const marker = taskSpec?.marker ? taskSpec.marker(serialized) : markerOf(windowsTaskDescription(serialized), true);
    if (marker?.identity === identity.id && typeof definition.native_contract?.task_enabled !== "boolean") {
      throw new DailyRefreshInspectionError("the Windows daily refresh task enabled state could not be inspected");
    }
    return {
      exists: true,
      owned: marker?.identity === identity.id,
      enabled: definition.native_contract?.task_enabled === true,
      definition,
    };
  };
  return {
    read,
    /** Read only: this user's other permanent daily tasks. What they run is for the caller to judge. */
    otherDailies(identity) {
      const { principal } = identity;
      const found = { tasks: [], unclear: 0 };
      if (taskSpec || !principal?.startsWith("sid:")) return found;
      const prefix = taskName({ id: "" });
      // A task with several triggers has several rows.
      for (const name of new Set(readWindowsTaskInventory(run(["/Query", "/FO", "CSV", "/NH"])))) {
        const id = name.slice(prefix.length);
        if (!/^v1-[a-f0-9]{24}$/u.test(id) || name !== taskName({ id }) || id === identity.id) continue;
        const other = { id, principal };
        try {
          const state = this.read(other);
          if (state?.owned && state.definition.native_contract_valid &&
              state.definition.native_contract.user_id === principal.slice(4)) found.tasks.push({ identity: other, state });
          else if (state) found.unclear += 1;
        } catch { found.unclear += 1; }
      }
      return found;
    },
    prepareLegacyDailyRollback(path, { keepHost = false } = {}) {
      const launcher = win32Path.resolve(path);
      const principal = dailyRefreshPrincipal({ platform: "win32", spawn, environment });
      const prefix = taskName({ id: "" });
      for (const name of readWindowsTaskInventory(run(["/Query", "/FO", "CSV", "/NH"]))) {
        const id = name.slice(prefix.length);
        if (!/^v1-[a-f0-9]{24}$/u.test(id) || name !== taskName({ id })) continue;
        const identity = { id, principal };
        const state = this.read(identity);
        const old = state?.definition;
        const native = old?.native_contract;
        if (!state?.owned || !old.native_contract_valid || native.user_id !== principal.slice(4) ||
            registeredWindowsRunner(old) !== launcher) continue;
        if (keepHost || !registeredHostPath(native)) {
          if (old.retry) {
            const { retry: _later, ...definition } = old;
            restoreDailyRefreshSchedule({ ...state, identity, definition }, { adapter: this, expectedReplacement: state });
          }
          continue;
        }
        // Only rewrap the exact generated action. Keep its owner, trigger, hash and paused state.
        const action = windowsNodeAction(native);
        const args = hiddenDailyArguments(action.command, action.arguments.slice(windowsDailyPrefix.length), null);
        const serialized = old.serialized
          .replace(/<Command>[^<]*<\/Command>/u, () => "<Command>" + xml(dailyHost) + "</Command>")
          .replace(/<Arguments>[^<]*<\/Arguments>/u, () => "<Arguments>" + xml(args) + "</Arguments>");
        const definition = definitionFromNative(identity, serialized, "win32", { resolveUserId });
        if (!definition.native_contract_valid || definition.native_contract.command !== dailyHost ||
            definition.definition_hash !== old.definition_hash || registeredWindowsRunner(definition) !== launcher)
          throw new Error("Could not prepare the daily task for rollback");
        restoreDailyRefreshSchedule({ ...state, identity, definition }, { adapter: this, expectedReplacement: state });
      }
    },
    ...(spawn === spawnSync && process.platform === "win32" ? {
      verifyRuntime(observed, definition) {
        const runner = registeredWindowsRunner(observed);
        const paths = [observed.native_contract.command, nodePathFromDefinition(observed, "win32"), definition.brain_path, runner];
        const { windowsHostPath: host } = registeredWindowsForm(observed);
        if (host) paths.push(host);
        if (definition.stable_launcher) {
          paths.push(stableLauncherTarget(runner, "cli"), stableLauncherTarget(runner, "daily"));
        }
        const result = paths.every(Boolean) && verifyWindowsRuntime(paths, environment);
        if (result !== "verified") throw new Error(result === "context"
          ? WINDOWS_UPDATE_PAGE_GUIDANCE : WINDOWS_DAILY_TOOLS_MISSING);
      },
    } : {}),
    runtime(identity) {
      if (!/^v1-[a-z0-9]+$/u.test(identity.id) || !win32Path.isAbsolute(String(systemRoot || ""))) return { known: false };
      const locator = Buffer.from(taskName(identity), "utf16le").toString("base64");
      const script = [
        "$ErrorActionPreference='Stop'",
        `$name=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${locator}'))`,
        "$scheduler=New-Object -ComObject 'Schedule.Service'",
        "$scheduler.Connect()",
        "$task=$scheduler.GetFolder('\\').GetTask($name)",
        "function Time($date) { if ($date.Year -gt 2000) { $date.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') } }",
        "@{known=$true;running=($task.State -eq 4);exit_code=[long]$task.LastTaskResult;last_run_at=(Time $task.LastRunTime);next_run_at=(Time $task.NextRunTime)} | ConvertTo-Json -Compress",
      ].join("; ");
      try {
        const result = runLocalCheck(spawn, win32Path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
          { encoding: "utf8", windowsHide: true, env: childEnvironment, timeout: LOCAL_CHECK_MS, maxBuffer: 16384 });
        if (result?.status !== 0) return { known: false };
        const value = JSON.parse(String(result.stdout || ""));
        if (value.known !== true || typeof value.running !== "boolean" || !Number.isInteger(value.exit_code)) return { known: false };
        // PowerShell 5.1 can serialize the absence of a COM date as {}.
        // Require an actual date or a known scheduler result before claiming a run state.
        const asTime = date => typeof date === "string" && Number.isFinite(Date.parse(date)) ? date : null;
        const last_run_at = asTime(value.last_run_at);
        const hasNotRun = value.exit_code === 0x41303; // SCHED_S_TASK_HAS_NOT_RUN
        const fired = value.running || last_run_at !== null ? true : hasNotRun ? false : null;
        return { ...value, fired, last_run_at, next_run_at: asTime(value.next_run_at),
          exit_code: hasNotRun || value.exit_code === 0x41301 ? null : value.exit_code };
      } catch { return { known: false }; }
    },
    install(definition, { replaceOwned = false, expected = null, enabled = true } = {}) {
      return mutate(home, definition.identity, () => {
        const directory = join(resolve(home), ".brain", "schedules");
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, `daily-${definition.identity.id}-${process.pid}.xml`);
        try {
          // Paused replacements must never be runnable between /Create and
          // readback. Task Enabled is mutable and excluded from the native hash.
          const serialized = enabled ? definition.serialized : definition.serialized.replace(
            /<Settings>([\s\S]*?)<\/Settings>/u,
            (_all, settings) => `<Settings>${settings.replace(/<Enabled>.*?<\/Enabled>/u, "<Enabled>false</Enabled>")}</Settings>`,
          );
          writeFileSync(path, `\ufeff${serialized.replace(/^\ufeff+/u, "")}`, { encoding: "utf16le", mode: 0o600, flag: "wx" });
          const current = read(definition.identity);
          if (!sameObservedState(current, expected)) throw concurrentScheduleEdit("the daily definition changed before installation; nothing was replaced");
          if (current?.exists) {
            requireOwned(current);
            if (!replaceOwned) throw new Error("the owned daily definition appeared during installation; nothing was replaced");
          }
          requireUnchangedMutationRead(
            read,
            definition.identity,
            current,
            "the daily definition changed immediately before installation; nothing was replaced",
          );
          // schtasks has no compare-and-create/replace primitive. Keep this
          // final owned-definition read immediately adjacent to the mutation.
          const result = run(["/Create", ...(current?.exists ? ["/F"] : []), "/TN", taskName(definition.identity), "/XML", path]);
          if (result?.status !== 0) throw new Error("Task Scheduler refused the daily refresh definition");
        } finally {
          try { unlinkSync(path); } catch {}
        }
      });
    },
    start(identity,{expected}={}) {
      return mutate(home,identity,()=>{
        const current=read(identity);requireOwned(current);
        if(!sameObservedState(current,expected) || !current.enabled)throw concurrentScheduleEdit("the background task changed before its first start");
        requireUnchangedMutationRead(read,identity,current,"the background task changed immediately before its first start");
        const result=run(["/Run","/TN",taskName(identity)]);
        if(result?.status!==0)throw new Error("Task Scheduler could not start the background task");
      });
    },
    setEnabled(identity, enabled, { expected } = {}) {
      return mutate(home, identity, () => {
        // In the paired case, expected is the first read inside the lock.
        // Keep the second read immediately adjacent to the native change.
        const current = paired ? expected : read(identity);
        requireOwned(current);
        if (expected !== undefined && !sameObservedState(current, expected)) {
          throw concurrentScheduleEdit("the daily definition changed before restore; nothing was enabled");
        }
        requireUnchangedMutationRead(
          read,
          identity,
          current,
          `the daily definition changed immediately before ${enabled ? "restore" : "pause"}; nothing was changed`,
        );
        // schtasks has no compare-and-change primitive. Keep this final
        // owned-definition read immediately adjacent to the mutation.
        const result = run(["/Change", "/TN", taskName(identity), enabled ? "/ENABLE" : "/DISABLE"]);
        if (result?.status !== 0) throw new Error(`Task Scheduler could not ${enabled ? "restore" : "pause"} daily refresh`);
      });
    },
    remove(identity, { expected = null } = {}) {
      return mutate(home, identity, () => {
        const current = read(identity);
        requireOwned(current);
        if (!sameObservedState(current, expected)) throw new Error("the daily definition changed before removal; nothing was removed");
        requireUnchangedMutationRead(
          read,
          identity,
          current,
          "the daily definition changed immediately before removal; nothing was removed",
        );
        // schtasks has no compare-and-delete primitive. Keep this final
        // owned-definition read immediately adjacent to the mutation.
        const result = run(["/Delete", "/F", "/TN", taskName(identity)]);
        if (result?.status !== 0) throw new Error("Task Scheduler could not remove daily refresh");
      });
    },
  };
}
