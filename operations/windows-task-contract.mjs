/** Semantic Task Scheduler readback. No DTDs, loose descendant lookups or XML execution. */
import { join, resolve, win32 } from "node:path";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { LOCAL_FILE_LOCKED, publishDirectoryWithRetrySync } from "./rename-retry.mjs";

export const WINDOWS_DAILY_TASK_CONTRACT_VERSION = Object.freeze({ calendar: 4, ownerLogon: 5 });

const NS = "http://schemas.microsoft.com/windows/2004/02/mit/task";
const SID = /^S-1-\d+(?:-\d+)+$/u;
const invalid = () => { throw new Error("invalid task XML contract"); };

function utf16Encoding(value) {
  if ((value[0] === 0xff && value[1] === 0xfe) || (value[0] === 0x3c && value[1] === 0)) return "utf-16le";
  if ((value[0] === 0xfe && value[1] === 0xff) || (value[0] === 0 && value[1] === 0x3c)) return "utf-16be";
  return null;
}

// Opt-in probe evidence contains no task fields or native errors. Inspect only
// the declaration for encoding; it never selects the actual decoder branch.
function reportDecodeBytes(value, branch, onDecode) {
  if (typeof onDecode !== "function") return;
  const bom = value.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? "utf-8"
    : value[0] === 0xff && value[1] === 0xfe ? "utf-16le"
    : value[0] === 0xfe && value[1] === 0xff ? "utf-16be" : null;
  const encoding = utf16Encoding(value);
  const count = sequence => {
    let total = 0;
    for (let offset = 0; (offset = value.indexOf(sequence, offset)) !== -1; offset += sequence.length) total++;
    return total;
  };
  const wire = text => {
    const bytes = Buffer.from(text, encoding ? "utf16le" : "ascii");
    return encoding === "utf-16be" ? bytes.swap16() : bytes;
  };
  // Bound declaration inspection and tolerate a partial final code unit here
  // only. The decoder below still rejects truncated or malformed Unicode.
  const prefix = value.subarray(0, Math.min(value.length, 1024));
  const units = prefix.subarray(0, prefix.length - prefix.length % 2);
  const text = encoding ? (encoding === "utf-16be" ? Buffer.from(units).swap16() : units).toString("utf16le")
    : prefix.toString("latin1").replace(/^\xef\xbb\xbf/u, "");
  const declaration = text.replace(/^\ufeff/u, "").match(/^<\?xml\s[^\r\n]*?\?>/u)?.[0];
  const declared = declaration?.match(/\bencoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]{0,39})\1/u)?.[2] || null;
  onDecode(Object.freeze({
    branch, byte_length: value.length, first_16_hex: value.subarray(0, 16).toString("hex"), bom,
    nul_count: count(Buffer.from([0])), cr_count: count(wire("\r")), crlf_count: count(wire("\r\n")),
    crcrlf_count: count(wire("\r\r\n")), declared_encoding: declared,
  }));
}

export function windowsTaskMissingByCode(taskName, { spawn, systemRoot, environment } = {}) {
  if (typeof spawn !== "function" || !win32.isAbsolute(String(systemRoot || "")) ||
      typeof taskName !== "string" || !taskName.startsWith("\\") || /[\0\r\n]/u.test(taskName)) return false;
  const locator = Buffer.from(taskName, "utf16le").toString("base64");
  // Only GetTask may establish absence. A missing COM component or a
  // connection failure says nothing about the named task. PowerShell may
  // wrap the COM exception, so check its inner exceptions for the HRESULT.
  const script = [
    "$ErrorActionPreference='Stop'",
    "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 73 }",
    "$ProgressPreference='SilentlyContinue'",
    `$p=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${locator}'))`,
    "$s=New-Object -ComObject 'Schedule.Service'",
    "$s.Connect()",
    "$folder=$s.GetFolder('\\')",
    "try { $null=$folder.GetTask($p) } catch {",
    "  for ($e=$_.Exception; $null -ne $e; $e=$e.InnerException) {",
    "    if ($e.HResult -in @(-2147024894, -2147024893)) { exit 44 }",
    "  }",
    "  exit 1",
    "}",
    "exit 0",
  ].join("\n");
  // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND) maps to
  // a dedicated exit status. All other outcomes leave inspection unknown.
  try {
    const result = spawn(win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { encoding: null, windowsHide: true, env: environment, timeout: 60000, killSignal: "SIGKILL", maxBuffer: 1048576 });
    return result?.status === 44 && !result.error && !result.signal &&
      !result.stdout?.length && !result.stderr?.length;
  } catch {
    return false;
  }
}

/** Never guess a console code page from the XML declaration (often UTF-16). */
export function decodeWindowsTaskXml(value, { spawn, systemRoot, environment, taskName, onDecode } = {}) {
  if (!Buffer.isBuffer(value)) return String(value || "");
  const encoding = utf16Encoding(value);
  const utf8Bom = value.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  const ascii = !encoding && !utf8Bom && value.every(byte => byte < 0x80) ? value.toString("ascii") : null;
  // schtasks can substitute '?' for characters outside the console code page,
  // leaving pure ASCII even though an action path or owner name lost data.
  const argumentsText = ascii?.match(/<Arguments>([^<]*)<\/Arguments>/u)?.[1]?.replaceAll("&quot;", '"') ?? "";
  const argumentsList = argumentsText.match(/"(?:\\.|[^"\\])*"|[^\s"]+/gu) ?? [];
  // The hidden host nests the Node paths inside a quoted PowerShell command.
  // The guarded bootstrap itself has one optional chain, outside the paths.
  const lossyHost = argumentsText.includes("$s.FileName=") && argumentsText.replace("error?.code", "").includes("?");
  const lossyArgument = lossyHost || argumentsList.some(argument => {
    const path = argument.startsWith('"') ? argument.slice(1, -1) : argument;
    return path.includes("?") && win32.isAbsolute(path);
  });
  const exactAscii = ascii !== null && !lossyArgument && !/<(?:Command|WorkingDirectory|UserId)>[^<]*\?/u.test(ascii);
  reportDecodeBytes(value, encoding || (utf8Bom ? "utf-8-bom" : exactAscii ? "ascii" : "com"), onDecode);
  if (encoding) {
    new TextDecoder(encoding, { fatal: true }).decode(value);
    // Preserve receipt serialization; registration normalizes its own BOM.
    return (encoding === "utf-16be" ? Buffer.from(value).swap16() : value).toString("utf16le");
  }
  if (utf8Bom) {
    new TextDecoder("utf-8", { fatal: true }).decode(value);
    return value.toString("utf8");
  }
  if (exactAscii) return ascii;
  // Non-ASCII OEM/ANSI bytes can also look like valid UTF-8. Never guess.
  // Read the same registered task's Unicode XML directly through Task Scheduler
  // COM instead of corrupting paths or replaying lossy XML during rollback.
  if (typeof spawn !== "function" || !win32.isAbsolute(String(systemRoot || "")) ||
      typeof taskName !== "string" || !taskName.startsWith("\\") || /[\0\r\n]/u.test(taskName)) return invalid();
  const locator = Buffer.from(taskName, "utf16le").toString("base64");
  const script = `$ErrorActionPreference='Stop'; if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 73 }; try { $p=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${locator}')); $s=New-Object -ComObject 'Schedule.Service'; $s.Connect(); $x=$s.GetFolder('\\').GetTask($p).Xml; $b=[Text.Encoding]::Unicode.GetPreamble()+[Text.Encoding]::Unicode.GetBytes($x); $o=[Console]::OpenStandardOutput(); $o.Write($b,0,$b.Length); $o.Flush() } catch { exit 1 }`;
  const result = spawn(win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: null, windowsHide: true, env: environment, timeout: 60000, killSignal: "SIGKILL", maxBuffer: 1048576 });
  if (result?.status === 73) throw Object.assign(new Error("PowerShell is restricted on this PC, so daily refresh can't verify its task here"), { code: "WINDOWS_TASK_POWERSHELL_RESTRICTED" });
  if (result?.status !== 0 || !Buffer.isBuffer(result.stdout) || !utf16Encoding(result.stdout)) {
    if (Buffer.isBuffer(result?.stdout)) reportDecodeBytes(result.stdout, "com-output-refused", onDecode);
    return invalid();
  }
  return decodeWindowsTaskXml(result.stdout, { onDecode });
}

function decode(value) {
  return value.replace(/&([^;]+);/gu, (_entity, name) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (Object.hasOwn(named, name)) return named[name];
    if (/^#(?:[0-9]+|x[0-9a-f]+)$/iu.test(name)) {
      const code = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
    }
    return invalid();
  });
}

// The OS has already validated this XML, but fixtures, damaged definitions and
// duplicate fields must still fail closed. Preserve leaf whitespace: argv is exact.
function parse(serialized) {
  const text = String(serialized || "").replace(/^\ufeff/u, "");
  if (text.length > 262144 || /<!DOCTYPE|<!ENTITY/iu.test(text)) return invalid();
  const document = { children: [], text: "" };
  const stack = [document];
  const tokens = text.match(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<[^>]*>|[^<]+/gu) || [];
  if (tokens.join("") !== text) return invalid();
  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<\?xml\s/u.test(token)) continue;
    const parent = stack.at(-1);
    if (!token.startsWith("<")) { parent.text += decode(token); continue; }
    const closing = token.match(/^<\/([A-Za-z][A-Za-z0-9]*)\s*>$/u);
    if (closing) {
      if (stack.length < 2 || parent.name !== closing[1]) return invalid();
      stack.pop(); continue;
    }
    const opening = token.match(/^<([A-Za-z][A-Za-z0-9]*)([\s\S]*?)(\/?)>$/u);
    if (!opening) return invalid();
    const attributes = {};
    let rest = opening[2];
    while (rest.trim()) {
      const attr = rest.match(/^\s+([A-Za-z][A-Za-z0-9:]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/u);
      if (!attr || Object.hasOwn(attributes, attr[1])) return invalid();
      attributes[attr[1]] = decode(attr[2] ?? attr[3]);
      rest = rest.slice(attr[0].length);
    }
    const allowedAttributes = { Task: ["xmlns", "version"], Principal: ["id"], Actions: ["Context"], CalendarTrigger: ["id"], Exec: ["id"] };
    if (Object.keys(attributes).some(name => !(allowedAttributes[opening[1]] || []).includes(name))) return invalid();
    const node = { name: opening[1], attributes, children: [], text: "" };
    parent.children.push(node);
    if (!opening[3]) stack.push(node);
  }
  if (stack.length !== 1 || document.text.trim() || document.children.length !== 1) return invalid();
  const root = document.children[0];
  if (root.name !== "Task" || root.attributes.xmlns !== NS) return invalid();
  return root;
}

function children(node, allowed, required = []) {
  if (!node || node.text.trim()) return invalid();
  const found = {};
  for (const child of node.children) {
    if (!allowed.includes(child.name) || Object.hasOwn(found, child.name)) return invalid();
    found[child.name] = child;
  }
  if (required.some(name => !found[name])) return invalid();
  return found;
}
function leaf(node, fallback = null) {
  if (!node) return fallback;
  if (node.children.length || Object.keys(node.attributes).length) return invalid();
  return node.text;
}
function bool(node, fallback) {
  const value = leaf(node);
  if (value === null) return fallback;
  if (["true", "1"].includes(value)) return true;
  if (["false", "0"].includes(value)) return false;
  return invalid();
}
function integer(node, fallback) {
  const value = leaf(node);
  if (value === null) return fallback;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) return invalid();
  return Number(value);
}
function duration(value) {
  const match = String(value).match(/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/u);
  if (!match || !match.slice(1).some(Boolean)) return invalid();
  const seconds = Number(match[1] || 0) * 86400 + Number(match[2] || 0) * 3600 + Number(match[3] || 0) * 60 + Number(match[4] || 0);
  if (!Number.isSafeInteger(seconds)) return invalid();
  return seconds % 60 === 0 ? `PT${seconds / 60}M` : `PT${seconds}S`;
}

export function windowsTaskDescription(serialized) {
  try {
    const root = parse(serialized);
    const registrations = root.children.filter(node => node.name === "RegistrationInfo");
    if (registrations.length !== 1) return null;
    const descriptions = registrations[0].children.filter(node => node.name === "Description");
    return descriptions.length === 1 ? leaf(descriptions[0]) : null;
  } catch { return null; }
}

function taskEnabled(serialized) {
  try {
    const root = parse(serialized);
    const settings = root.children.filter(node => node.name === "Settings");
    if (settings.length !== 1) return null;
    const enabled = settings[0].children.filter(node => node.name === "Enabled");
    if (enabled.length > 1) return null;
    return bool(enabled[0], true);
  } catch { return null; }
}

export const DAILY_CATCHUP_REPETITION = Object.freeze({ interval: "PT2H", duration: "PT7H" });

export function observedWindowsContract(serialized, { dailyRetry = false, repetition = false, dailyLogonOwnerSid = null, historyLoadOwnerSid = null, resolveUserId = value => value } = {}) {
  try {
    const root = parse(serialized);
    const task = children(root, ["RegistrationInfo", "Triggers", "Principals", "Settings", "Actions"], ["Triggers", "Principals", "Settings", "Actions"]);
    const registration = task.RegistrationInfo && children(task.RegistrationInfo,
      ["Description", "URI", "Date", "Author", "Version", "Source", "Documentation"]);
    // Metadata never authorizes execution. A marker is accepted only from the
    // single Description, not a comment, action argument, or extra sibling.
    const description = registration ? leaf(registration.Description) : null;
    const actions = children(task.Actions, ["Exec"], ["Exec"]);
    const exec = children(actions.Exec, ["Command", "Arguments", "WorkingDirectory"], ["Command", "Arguments"]);
    if (leaf(exec.WorkingDirectory, "") !== "") return invalid();
    if (dailyRetry) {
      if (repetition || dailyLogonOwnerSid !== null || historyLoadOwnerSid !== null) return invalid();
      repetition = true;
    }
    const historyLoad=historyLoadOwnerSid!==null;
    if(historyLoad) {if(!SID.test(historyLoadOwnerSid) || dailyLogonOwnerSid!==null || !repetition)return invalid();dailyLogonOwnerSid=historyLoadOwnerSid;}
    if (dailyLogonOwnerSid !== null && (repetition && !historyLoad || !SID.test(dailyLogonOwnerSid))) return invalid();
    const triggerNames = dailyLogonOwnerSid === null ? ["CalendarTrigger"] : ["CalendarTrigger", "LogonTrigger", ...(historyLoad?["EventTrigger"]:[])];
    const triggers = children(task.Triggers, triggerNames, triggerNames);
    const calendar = children(triggers.CalendarTrigger, ["StartBoundary", "Enabled", "ScheduleByDay", ...(repetition ? ["Repetition"] : [])], ["StartBoundary", "ScheduleByDay", ...(repetition ? ["Repetition"] : [])]);
    const day = children(calendar.ScheduleByDay, ["DaysInterval"], ["DaysInterval"]);
    // The product renders a local wall time without an offset. Preserve its
    // full date; only zero fractional seconds are an equivalent spelling.
    const boundary = leaf(calendar.StartBoundary)?.match(/^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.0+)?$/u);
    if (!boundary) return invalid();
    const principals = children(task.Principals, ["Principal"], ["Principal"]);
    const principal = children(principals.Principal, ["UserId", "LogonType", "RunLevel", "ProcessTokenSidType"], ["LogonType"]);
    if (leaf(principal.ProcessTokenSidType, "Default") !== "Default") return invalid();
    if (task.Actions.attributes.Context && task.Actions.attributes.Context !== principals.Principal.attributes.id) return invalid();
    const user = leaf(principal.UserId);
    // Resolve aliases from OS evidence. Never equate two domains by stripping
    // their prefixes, or infer an owner from the desktop environment.
    const resolvedUser = user === null || SID.test(user) ? user : resolveUserId(user);
    const settings = children(task.Settings, [
      "MultipleInstancesPolicy", "DisallowStartIfOnBatteries", "StopIfGoingOnBatteries", "AllowHardTerminate",
      "StartWhenAvailable", "RunOnlyIfNetworkAvailable", "IdleSettings", "AllowStartOnDemand", "Enabled",
      "Hidden", "RunOnlyIfIdle", "WakeToRun", "ExecutionTimeLimit", "Priority",
      "DisallowStartOnRemoteAppSession", "UseUnifiedSchedulingEngine", "Volatile",
    ]);
    for (const name of ["DisallowStartOnRemoteAppSession", "Volatile"]) {
      if (bool(settings[name], false) !== false) return invalid();
    }
    // Windows 11 selects the unified engine when it registers this definition.
    // The engine is not an execution permission; both native boolean forms
    // retain the same action, cadence, principal and runtime limits below.
    bool(settings.UseUnifiedSchedulingEngine, false);
    const idle = settings.IdleSettings ? children(settings.IdleSettings, ["Duration", "WaitTimeout", "StopOnIdleEnd", "RestartOnIdle"]) : {};
    const contract = {
      command: leaf(exec.Command), arguments: leaf(exec.Arguments),
      start_boundary: boundary[1],
      trigger_enabled: bool(calendar.Enabled, true), days_interval: integer(day.DaysInterval),
      user_id: resolvedUser, logon_type: leaf(principal.LogonType), run_level: leaf(principal.RunLevel, "LeastPrivilege"),
      start_when_available: bool(settings.StartWhenAvailable, false),
      multiple_instances_policy: leaf(settings.MultipleInstancesPolicy, "IgnoreNew"),
      execution_time_limit: duration(leaf(settings.ExecutionTimeLimit, "PT72H")), task_enabled: bool(settings.Enabled, true),
      disallow_start_on_batteries: bool(settings.DisallowStartIfOnBatteries, true),
      stop_on_batteries: bool(settings.StopIfGoingOnBatteries, true), allow_hard_terminate: bool(settings.AllowHardTerminate, true),
      run_only_if_network_available: bool(settings.RunOnlyIfNetworkAvailable, false),
      stop_on_idle_end: bool(idle.StopOnIdleEnd, true), restart_on_idle: bool(idle.RestartOnIdle, false),
      allow_start_on_demand: bool(settings.AllowStartOnDemand, true), hidden: bool(settings.Hidden, false),
      run_only_if_idle: bool(settings.RunOnlyIfIdle, false), wake_to_run: bool(settings.WakeToRun, false), priority: integer(settings.Priority, 7),
    };
    if (dailyLogonOwnerSid !== null) {
      const logon = children(triggers.LogonTrigger, ["Enabled", "Delay", "UserId"], ["Delay", "UserId"]);
      // Task Scheduler may return the account name for a trigger registered
      // with a SID. Apply the same OS-backed resolution as for the principal.
      const logonUser = leaf(logon.UserId);
      const userId = SID.test(logonUser) ? logonUser : resolveUserId(logonUser);
      const delay = duration(leaf(logon.Delay));
      const enabled = bool(logon.Enabled, true);
      if (userId !== dailyLogonOwnerSid || resolvedUser !== userId || delay !== "PT1M" || !enabled ||
          !contract.trigger_enabled || contract.days_interval !== 1) return invalid();
      contract.logon_trigger = { user_id: userId, delay, enabled };
    }
    if(historyLoad) {
      const event=children(triggers.EventTrigger,["Enabled","Subscription","Delay"],["Subscription","Delay"]);
      if(!bool(event.Enabled,true))return invalid();
      contract.wake_trigger={subscription:leaf(event.Subscription),delay:duration(leaf(event.Delay))};
    }
    if (repetition) {
      const repeat = children(calendar.Repetition, ["Interval", "Duration", "StopAtDurationEnd"], ["Interval", "Duration"]);
      if (dailyRetry) {
        const expected = DAILY_CATCHUP_REPETITION;
        if (contract.wake_to_run || !contract.trigger_enabled || contract.days_interval !== 1 ||
            duration(leaf(repeat.Interval)) !== duration(expected.interval) ||
            duration(leaf(repeat.Duration)) !== duration(expected.duration) ||
            bool(repeat.StopAtDurationEnd, false) !== false) return invalid();
        Object.assign(contract, { repetition_interval: expected.interval, repetition_duration: expected.duration, stop_at_duration_end: false });
      } else {
        // Preserve the public repetition shape used by the QuickBooks scheduler.
        Object.assign(contract, { repetition_interval: leaf(repeat.Interval), repetition_duration: leaf(repeat.Duration), stop_at_duration_end: bool(repeat.StopAtDurationEnd, false) });
      }
    }
    return { valid: true, contract, description };
  } catch {
    // Execution drift must not masquerade as a disabled task during update
    // pause. Read this independent state even when another field is invalid.
    return { valid: false, contract: { task_enabled: taskEnabled(serialized) }, description: windowsTaskDescription(serialized) };
  }
}


/** Publish owner metadata atomically and recover only a proven dead owner. */
export function withWindowsTaskMutationLock(home, identity, task, {
  platform = process.platform,
  busyMessage = "this owned daily schedule is already being changed; no concurrent mutation was attempted",
} = {}) {
  if (!/^[a-z0-9-]{1,100}$/u.test(identity?.id || "")) throw new Error("invalid Windows task lock identity");
  const root = join(resolve(home), ".brain", "schedule-mutations");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const path = join(root, `${identity.id}.lock`);
  const token = randomBytes(16).toString("hex");
  const owner = `owner-${process.pid}-${token}.json`;
  const pending = join(root, `.${identity.id}-${token}.pending`);
  const busy = () => new Error(busyMessage);
  // A nonempty directory is the atomic acquisition unit. Killing a process
  // between mkdir and writing its owner can no longer publish an orphan lock.
  mkdirSync(pending, { mode: 0o700 });
  try {
    writeFileSync(join(pending, owner), JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
    try {
      const state = lstatSync(path);
      if (!state.isDirectory() || state.isSymbolicLink()) throw busy();
      const entries = readdirSync(path);
      // Old empty locks and malformed ownership are not evidence of a dead process.
      if (entries.length !== 1 || !/^owner-[1-9][0-9]*-[a-f0-9]{32}\.json$/u.test(entries[0])) throw busy();
      const previousPath = join(path, entries[0]);
      const previousState = lstatSync(previousPath);
      if (!previousState.isFile() || previousState.isSymbolicLink() || previousState.nlink !== 1) throw busy();
      const previous = JSON.parse(readFileSync(previousPath, "utf8"));
      if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0 ||
          entries[0] !== `owner-${previous.pid}-${previous.token}.json` || !Number.isFinite(Date.parse(previous.started_at))) throw busy();
      let dead = false;
      try { process.kill(previous.pid, 0); } catch (error) { dead = error?.code === "ESRCH"; }
      if (!dead) throw busy();
      // Unlink only that owner's unpredictable filename. Competing reclaimers
      // cannot delete a successor's nonempty directory or its owner record.
      try { unlinkSync(previousPath); } catch (error) { if (error?.code !== "ENOENT") throw error; }
      try { rmdirSync(path); } catch (error) { if (error?.code !== "ENOENT") throw busy(); }
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    // A scanner can briefly hold the new owner record; a taken name stays busy.
    try { publishDirectoryWithRetrySync(pending, path, { platform }); }
    catch (error) { throw error?.supportCode === LOCAL_FILE_LOCKED ? error : busy(); }
  } finally {
    try { unlinkSync(join(pending, owner)); } catch {}
    try { rmdirSync(pending); } catch {}
  }
  const release = () => {
    try { unlinkSync(join(path, owner)); } catch {}
    try { rmdirSync(path); } catch {}
  };
  const signals = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]
    .filter(([signal]) => process.listenerCount(signal) === 0)
    .map(([signal, code]) => [signal, () => { release(); process.exit(code); }]);
  process.once("exit", release);
  for (const [signal, handler] of signals) process.once(signal, handler);
  const finish = () => {
    process.removeListener("exit", release);
    for (const [signal, handler] of signals) process.removeListener(signal, handler);
    release();
  };
  let result;
  try { result = task(); } catch (error) { finish(); throw error; }
  if (result instanceof Promise) return result.finally(finish);
  finish();
  return result;
}
