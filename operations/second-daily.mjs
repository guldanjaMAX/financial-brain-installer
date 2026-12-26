/** A second daily update of the same Brain, left behind on Windows.
 *
 * The daily task is named after the strongest identifier in a settings file. A
 * settings file without a database ID, or with an earlier one, gives another
 * name. An update then moves one task and the other keeps running the older
 * program every morning. One computer can also hold several real Brains, so a
 * task counts only when the settings file it names can be read and its Worker,
 * account and domain are all exactly ours. Everything else is left unnamed. */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { win32 } from "node:path";
import {
  createNativeDailyRefreshAdapter, pauseDailyRefreshSchedule, registeredWindowsTarget, restoreDailyRefreshSchedule,
} from "./daily-refresh-scheduler.mjs";
import { ownerClock } from "./owner-checklist.mjs";
import { stableLauncherTarget } from "./stable-runtime.mjs";

const SETTINGS_LIMIT = 4 * 1024 * 1024;

const list = items => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** Every sentence an owner can see about this. */
export const SECOND_DAILY_WORDS = Object.freeze({
  found: times => `Your Brain has ${times.length === 2 ? "two" : times.length} daily updates on, ` +
    `${times.length === 2 && times[0] === times[1] ? `both at ${times[0]}` : `at ${list(times)}`}. ` +
    'Say "Help with my Brain" in Claude to keep just one.',
  askOff: (older, kept) => `Shall I switch off the older ${older} update? Your ${kept} update stays on, and I can switch the older one back on any time.`,
  onlyOlder: names => `Only the older update includes ${list(names)}.`,
  off: (older, kept) => `Done. The older ${older} update is off. Your ${kept} update stays on.`,
  askOn: (older, count) => `Shall I switch the older ${older} update back on?` +
    (count > 1 ? ` Your Brain will then have ${count === 2 ? "two" : count} daily updates on.` : ""),
  on: older => `Done. The older ${older} update is on again.`,
  noneOn: "I found no second daily update for your Brain. Nothing was changed.",
  noneOff: "I found no switched-off daily update for your Brain. Nothing was changed.",
  onlyOne: older => `I left the ${older} update on, because your other daily update is not ready. Nothing was changed.`,
  notOlder: other => `I could not confirm that the ${other} update is the older one, so I left it on. Nothing was changed.`,
  changed: "Your daily updates changed since I asked, so I changed nothing. I'll check again and ask once more.",
  unconfirmed: 'Windows did not confirm the change. Say "Check my Brain" in Claude to see which updates are on.',
  unreadable: "I could not check the daily updates in Windows. Nothing was changed.",
  windowsOnly: "This switch is only for Windows. Nothing was changed.",
});

function readSettings(path) {
  if (!statSync(path).isFile() || statSync(path).size > SETTINGS_LIMIT) throw new Error("not a settings file");
  return readFileSync(path, "utf8");
}

const text = value => typeof value === "string" && value.trim() === value && value ? value : null;

/** All three points, or null. A missing point can never match. */
function brainPoints(m) {
  const points = [m?.brain?.worker_name, m?.infrastructure?.cloudflare?.account_id, m?.brain?.domain].map(text);
  return points.every(Boolean) ? points : null;
}

const semver = value => /^(\d+)\.(\d+)\.(\d+)$/u.exec(value ?? "")?.slice(1).map(Number) ?? null;
function compareVersions(left, right) {
  const [a, b] = [semver(left), semver(right)];
  if (!a || !b) return null;
  const at = a.findIndex((part, index) => part !== b[index]);
  return at < 0 ? 0 : Math.sign(a[at] - b[at]);
}

/** The version of the program that a task starts, or null when it cannot be read. */
function programVersion(runner) {
  let program = runner;
  try {
    if (win32.basename(runner).toLowerCase() === "brain.mjs") program = stableLauncherTarget(runner, "daily") ?? runner;
    const { name, version } = JSON.parse(readFileSync(win32.join(win32.dirname(win32.dirname(program)), "package.json"), "utf8"));
    if (name === "brain-installer" && semver(version)) return version;
  } catch { /* The folder that every Windows release has to itself still names it. */ }
  return /[\\/]FinancialBrain-v(\d+\.\d+\.\d+)[\\/]/u.exec(program)?.[1] ?? null;
}

const enabledSources = m => Object.entries(m?.corpora ?? {})
  .filter(([key, value]) => !key.startsWith("_") && value?.enabled === true).map(([key]) => key);
const sourceNames = { google_drive: "Google Drive", calendar: "Calendar", gmail: "Gmail", imap: "Email", imessage: "iMessage",
  whatsapp: "WhatsApp", quickbooks: "QuickBooks", quickbooks_desktop: "QuickBooks Desktop", microsoft: "Microsoft",
  zoom: "Zoom", granola: "Granola", upload: "saved files", local_folder: "a watched folder" };
const sourceName = key => Object.hasOwn(sourceNames, key) ? sourceNames[key] : key.replaceAll("_", " ");

/** Read only. Null when there is nothing to look at: not Windows, or a scheduler that cannot list its tasks. */
export function readSecondDailies(manifest, status, options = {}) {
  if ((options.platform ?? process.platform) !== "win32" || !status?.identity) return null;
  const adapter = options.adapter ?? createNativeDailyRefreshAdapter(options);
  const points = brainPoints(manifest);
  if (typeof adapter.otherDailies !== "function" || !points) return null;
  const found = { on: [], off: [], unclear: 0 };
  let others;
  try { others = adapter.otherDailies(status.identity); } catch { return { ...found, unclear: null }; }
  found.unclear = others.unclear;
  for (const { identity, state } of others.tasks) {
    const target = registeredWindowsTarget(state.definition);
    let settings, theirs;
    try {
      settings = JSON.parse((options.readSettings ?? readSettings)(target.settings_file));
      theirs = brainPoints(settings);
    } catch { /* An unreadable file proves nothing about the task. */ }
    if (!theirs) { found.unclear += 1; continue; }
    if (theirs.some((point, index) => point !== points[index])) continue; // Another real Brain.
    const { start_boundary, trigger_enabled } = state.definition.native_contract;
    const time = ownerClock(start_boundary);
    if (!time || trigger_enabled !== true) { found.unclear += 1; continue; }
    const paused = !state.enabled && state.retry_enabled !== true;
    if (!state.enabled && !paused) { found.unclear += 1; continue; }
    found[paused ? "off" : "on"].push({
      identity, state, time, start: start_boundary, settings, settings_file: target.settings_file,
      program_version: programVersion(target.runner),
    });
  }
  for (const rows of [found.on, found.off]) rows.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  return found;
}

const ownStart = status => status.state?.definition?.native_contract?.start_boundary ?? "";
const taskName = identity => `\\Financial Brain\\Daily ${identity.id}`;
const project = row => Object.freeze({ time: row.time, program_version: row.program_version,
  task_name: taskName(row.identity), settings_file: row.settings_file });

/** The one line for status, checkup and update, or null. */
export function secondDailySentence(status, found) {
  if (!status?.installed || !status.enabled || !found?.on.length) return null;
  const starts = [ownStart(status), ...found.on.map(row => row.start)].sort();
  return SECOND_DAILY_WORDS.found(starts.map(ownerClock).filter(Boolean));
}

/** The status receipt with the second task named. One Brain with one task keeps the same receipt. */
export function withSecondDailies(status, manifest, options) {
  // Two are on only when our own is on, so nothing else is read without it.
  const found = status?.enabled ? readSecondDailies(manifest, status, options) : null;
  const sentence = secondDailySentence(status, found);
  if (!sentence && !(found && found.unclear !== 0)) return status;
  return Object.freeze({
    ...status,
    ...(sentence ? { second_dailies: Object.freeze(found.on.map(project)), attention: status.attention ?? sentence } : {}),
    ...(found.unclear !== 0 ? { other_dailies_unclear: found.unclear ?? "unknown" } : {}),
  });
}

/** Older is proven, never assumed from the time or the name. */
function isOlder(row, own, manifest, manifestPath) {
  const target = registeredWindowsTarget(own.state?.definition);
  const program = compareVersions(row.program_version, target && programVersion(target.runner));
  if (program === null || program > 0) return false;
  // The same file now gives another name, so its earlier task is the stale one.
  if (row.settings_file.toLowerCase() === String(manifestPath).toLowerCase()) return true;
  const saved = compareVersions(row.settings?.brain?.version, manifest.brain?.version);
  return program < 0 ? saved !== 1 : saved === -1;
}

const ready = own => own.installed && own.enabled && own.state?.owned === true &&
  own.plan_matches_registered_definition === true && own.registered_node_usable === true && own.registered_runner_usable === true;

/** Switch one older task off, or on again. Without the approval of exactly this
 * change it only says what it would do. The task is never deleted. */
export function changeSecondDaily(action, { manifest, plan, readOwn, approve = null, options = {} }) {
  const words = SECOND_DAILY_WORDS;
  const off = action === "second-off";
  const kept = message => ({ status: "unchanged", message });
  if ((options.platform ?? process.platform) !== "win32") return kept(words.windowsOnly);
  const own = readOwn();
  const found = readSecondDailies(manifest, own, options);
  if (!found || found.unclear === null) return kept(words.unreadable);
  const side = off ? "on" : "off";
  const row = found[side].find(entry => isOlder(entry, own, manifest, plan.manifest_path)) ?? found[side][0];
  if (!row) return kept(approve ? words.changed : off ? words.noneOn : words.noneOff);
  if (off && !ready(own)) return kept(words.onlyOne(row.time));
  if (!isOlder(row, own, manifest, plan.manifest_path)) return kept(off ? words.notOlder(row.time) : words.noneOff);
  const { definition } = row.state;
  const approval = createHash("sha256").update(JSON.stringify([action, brainPoints(manifest), row.identity, row.settings_file,
    row.program_version, definition.definition_hash, definition.native_definition_hash, definition.retry?.native_definition_hash ?? null,
    own.identity, own.state?.definition?.native_definition_hash ?? null])).digest("hex").slice(0, 16);
  const ownTime = ownerClock(ownStart(own));
  const ours = new Set(enabledSources(manifest));
  const onlyOlder = enabledSources(row.settings).filter(key => !ours.has(key));
  const receipt = { task: project(row), ...(onlyOlder.length ? { sources_only_in_older: onlyOlder } : {}) };
  if (approve === null) {
    const names = onlyOlder.map(sourceName);
    return { status: "needs_owner_yes", approval, ...receipt, message: off
      ? [...(names.length ? [words.onlyOlder(names)] : []), words.askOff(row.time, ownTime)].join(" ")
      : words.askOn(row.time, found.on.length + (own.enabled ? 2 : 1)) };
  }
  if (approve !== approval) return kept(words.changed);
  const adapter = options.adapter ?? createNativeDailyRefreshAdapter(options);
  try {
    if (off) pauseDailyRefreshSchedule({ identity: row.identity }, { ...options, adapter, expectedState: row.state });
    else restoreDailyRefreshSchedule({ identity: row.identity, exists: true, enabled: true, definition },
      { ...options, adapter, expectedReplacement: row.state });
    const now = readSecondDailies(manifest, own, options);
    if (!now?.[off ? "off" : "on"].some(entry => entry.identity.id === row.identity.id)) throw new Error("the older task did not read back");
    if (off && !ready(readOwn())) {
      // Never leave this Brain without a daily update.
      restoreDailyRefreshSchedule({ identity: row.identity, exists: true, enabled: true, definition }, { ...options, adapter });
      return kept(words.onlyOne(row.time));
    }
  } catch (error) {
    // Only a task that still stands exactly as before proves that nothing changed.
    const untouched = readSecondDailies(manifest, own, options)?.[side].some(entry => entry.identity.id === row.identity.id);
    if (untouched && error?.code === "DAILY_REFRESH_CONCURRENT_EDIT") return kept(words.changed);
    return { status: "unconfirmed", ...receipt, message: words.unconfirmed };
  }
  return { status: off ? "switched_off" : "switched_on", ...receipt, message: off ? words.off(row.time, ownTime) : words.on(row.time) };
}
