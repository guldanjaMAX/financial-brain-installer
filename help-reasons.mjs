import { HELP_CALENDAR_CODES } from "./help-intake-contract.mjs";
import { CUSTOM_API_CONFIG_REASONS } from "./worker/src/lib/custom-api-visibility.js";
import { HELP_BANK_CODES } from "./worker/src/lib/help-bank-codes.js";
import { SOURCE_RECEIPT_ISSUE_CODES } from "./worker/src/lib/source-receipt.js";
import { HELP_SOURCE_KINDS } from "./help-diagnostics.mjs";
import { helpProviderForSource, providerHelpCode, providerHelpCodes } from "./worker/src/lib/help-provider-diagnostics.js";

const sourceCodes = new Set([...HELP_CALENDAR_CODES, ...SOURCE_RECEIPT_ISSUE_CODES, ...Object.keys(CUSTOM_API_CONFIG_REASONS), "DRIVE_CHECKPOINT_PENDING",
  "DAILY_SOURCE_DEFERRED", "DAILY_SOURCE_PARTIAL", "DAILY_SOURCE_UNAVAILABLE", "GMAIL_CONTINUATION",
  "BANK_SYNC_NEEDS_ATTENTION", "SOURCE_STALE", "SCHEDULE_OFF", "NOT_RECORDED", "CHECK_OK"]);
const lifecycleCodes = new Set(["COMMAND_FAILED", "CONFIG_INVALID", "AUTH_EXPIRED",
  "CLOUDFLARE_OAUTH_REAUTH_REQUIRED", "MIGRATION_FAILED", "UPGRADE_FAILED", "SCHEDULE_INSTALL_FAILED",
  "SCHEDULE_RUN_FAILED", "INTERNAL_ERROR", "SETUP_PROGRESS_SAVED", "UPDATE_PROGRESS_SAVED"]);
const stages = new Set(["launcher", "broker", "engine", "preflight", "discovery", "lock", "inventory",
  "pause", "bookmark", "migrate", "deploy", "verify", "selfcheck", "daily", "capture", "assistant",
  "provision", "complete"]);
const results = new Set(["started", "completed", "failed", "interrupted"]);
const transactions = new Set(["none", "preparing", "paused", "recovery_required"]);
const routineResults = new Set(["completed", "failed", "running", "skipped", "never"]);
const sourceKinds = new Set(HELP_SOURCE_KINDS);
const pick = (set, value) => set.has(value) ? value : "other";
const yesNo = value => value === true ? "yes" : value === false ? "no" : "other";
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : "other";
const exit = value => Number.isInteger(value) && value >= -2147483648 && value <= 4294967295 ? value : "other";
export const helpLifecycleCode = value => pick(lifecycleCodes, value);

function hour(value, now) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)) return "other";
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time > now || new Date(time).toISOString().slice(0, 19) !== value.slice(0, 19)) return "other";
  return value.slice(0, 13) + "Z";
}

export const HELP_REASONS_HEADER = "Reason codes (times in UTC hours)";

export function helpLifecycleReason(label, run, now) {
  if (!run) return null;
  const result = pick(results, run.result);
  const code = run.code ?? (result === "started" ? (label === "Setup" ? "SETUP_PROGRESS_SAVED" : "UPDATE_PROGRESS_SAVED") : undefined);
  return [`Reason ${label}: ${helpLifecycleCode(code)}`, `stage ${pick(stages, run.step)}`,
    `result ${result}`, `at ${hour(run.at, now)}`, `exit ${exit(run.exit_code)}`,
    `saved step ${pick(stages, run.saved_step)}`].join(" | ");
}

export function buildHelpReasonLines(checkup, now) {
  const { diagnostics: d = {}, dailyEvidence, sources } = checkup;
  const rows = [];
  for (const label of ["Update", "Setup"]) {
    const row = helpLifecycleReason(label, d[label.toLowerCase()], now);
    if (row) rows.push(row);
  }
  const daily = d.daily_proof ?? dailyEvidence?.reasonEvidence;
  const dailyIssues = Array.isArray(daily?.issues) ? daily.issues : [];
  if (daily) {
    const code = daily.present === false || daily.enabled === false ? "SCHEDULE_OFF"
      : Number.isInteger(daily.exit_code) && daily.exit_code !== 0 ? "SCHEDULE_RUN_FAILED" : "other";
    rows.push([`Reason daily schedule: ${code}`, `present ${yesNo(daily.present)}`,
      `enabled ${yesNo(daily.enabled)}`, `fired ${yesNo(daily.fired)}`,
      `last fired ${hour(daily.last_run_at, now)}`, `exit ${exit(daily.exit_code)}`,
      `update checkpoint ${pick(transactions, daily.transaction)}`].join(" | "));
  }
  for (const [index, bank] of (Array.isArray(d.bank) ? d.bank : []).entries()) {
    if (!bank || (bank.state === "connected" && !bank.last_good_run_at)) continue;
    rows.push(`Reason bank ${index + 1}: ${HELP_BANK_CODES.includes(bank.reason_code) ? bank.reason_code : "other"} | last attempt ${hour(bank.last_attempt_at, now)} | last success ${hour(bank.last_good_run_at, now)}`);
  }
  for (const [index, source] of (Array.isArray(sources) ? sources : []).entries()) {
    if (!source) continue;
    const match = typeof source.name === "string" ? dailyIssues.find(item => item?.source === source.name) : undefined;
    const dailyTime = match ? Date.parse(match.observed_at ?? daily.last_attempt_at) : NaN;
    const sourceTime = Date.parse(source.last_attempt_at);
    const useDaily = Number.isFinite(dailyTime) && dailyTime <= now && !(dailyTime <= Date.parse(source.last_good_run_at)) && (!Number.isFinite(sourceTime) || dailyTime > sourceTime);
    const provider = helpProviderForSource(source.kind);
    const providerCode = providerHelpCode(provider, source.provider_error_code ?? source.reason_code);
    const recorded = useDaily ? match.issue_code : providerCode ??
      (source.last_attempt_code === "other" ? undefined : source.last_attempt_code) ?? source.issue_code ?? source.reason_code;
    const code = recorded && !["CHECK_OK", "NOT_RECORDED"].includes(recorded) ? recorded
      : source.state === "stale" ? "SOURCE_STALE"
      : source.state === "unscheduled" && source.schedule_present === false ? "SCHEDULE_OFF" : recorded;
    const present = source.schedule_present;
    const fired = source.schedule_fired;
    rows.push([`Reason source ${index + 1}: ${code === "INSTALL_DRIVE_SPACE_LOW" ? "INDEX_WRITE_FAILED" : providerHelpCode(provider, code) ?? pick(sourceCodes, code)}`,
      `last attempt ${hour(useDaily ? match.observed_at ?? daily.last_attempt_at : source.last_attempt_at, now)}`,
      `last success ${hour(source.last_good_run_at, now)}`, `schedule present ${yesNo(present)}`,
      `task fired ${yesNo(fired)}`, `refused ${count(useDaily ? undefined : source.last_attempt_refused)}`,
      `failed ${count(useDaily ? undefined : source.failed_documents)}`, `kind ${pick(sourceKinds, source.kind)}`].join(" | "));
  }
  return rows;
}

/** These are explicit Claude observations tied to ordinals in the reviewed checkup. */
export function helpRoutineLines(observations, diagnostics, now) {
  if (!Array.isArray(observations) || observations.length > 32) return [];
  const sources = new Set([...diagnostics.matchAll(/^Reason source ([1-9]\d*): /gmu)].map(match => Number(match[1])));
  const seen = new Set();
  const rows = [];
  for (const row of observations) {
    if (!sources.has(row?.source) || seen.has(row.source)) continue;
    seen.add(row.source);
    rows.push(`Reason Claude routine for source ${row.source}: present ${yesNo(row.present)} | last run ${hour(row.present === true ? row.last_run_at : undefined, now)} | result ${row.present === true ? pick(routineResults, row.result) : "other"}`);
  }
  return rows;
}

const dt = "(?:other|\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3])Z)";
const truth = "(?:yes|no|other)";
const counter = "(?:other|0|[1-9]\\d{0,9})";
const exitValue = "(?:other|0|-?[1-9]\\d{0,9})";
const allowed = values => `(?:other|${[...values].map(value => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})`;
const sourceProviderCodes = new Set(HELP_SOURCE_KINDS.flatMap(kind => providerHelpCodes(helpProviderForSource(kind))));
const validReasonLines = [
  `bank [1-9]\\d*: ${allowed(HELP_BANK_CODES)} \\| last attempt ${dt} \\| last success ${dt}`,
  `daily schedule: ${allowed(["SCHEDULE_OFF", "SCHEDULE_RUN_FAILED"])} \\| present ${truth} \\| enabled ${truth} \\| fired ${truth} \\| last fired ${dt} \\| exit ${exitValue} \\| update checkpoint ${allowed(transactions)}`,
  `source [1-9]\\d*: ${allowed([...sourceCodes, ...sourceProviderCodes])} \\| last attempt ${dt} \\| last success ${dt} \\| schedule present ${truth} \\| task fired ${truth} \\| refused ${counter} \\| failed ${counter} \\| kind ${allowed(sourceKinds)}`,
  `(?:Update|Setup): ${allowed(lifecycleCodes)} \\| stage ${allowed(stages)} \\| result ${allowed(results)} \\| at ${dt} \\| exit ${exitValue} \\| saved step ${allowed(stages)}`,
  `Claude routine for source [1-9]\\d*: present ${truth} \\| last run ${dt} \\| result ${allowed(routineResults)}`,
].map(pattern => new RegExp(`^Reason ${pattern}$`, "u"));

export function validHelpReasonLine(line) {
  if (line === HELP_REASONS_HEADER) return true;
  if (!validReasonLines.some(pattern => pattern.test(line))) return false;
  const source = /^Reason source \d+: (\S+) .* \| kind (\S+)$/u.exec(line);
  if (source && source[1] !== "other" && !sourceCodes.has(source[1]) &&
      !providerHelpCode(helpProviderForSource(source[2]), source[1])) return false;
  for (const match of line.matchAll(/\b(\d{4}-\d{2}-\d{2}T\d{2})Z\b/gu)) {
    if (hour(match[1] + ":00:00Z", Infinity) === "other") return false;
  }
  for (const match of line.matchAll(/\b(exit|refused|failed) (-?\d+)/gu)) {
    if ((match[1] === "exit" ? exit(Number(match[2])) : count(Number(match[2]))) === "other") return false;
  }
  return true;
}
