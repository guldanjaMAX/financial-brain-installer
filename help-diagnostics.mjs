import { CHECKS, KINDS, STATES, STATUS, BANK_STATES, INCOMPLETE, HELP_PASSED, HELP_ATTENTION,
  day, safeHelpErrorCode } from "./help-intake-contract.mjs";
export { HELP_PASSED, HELP_ATTENTION, safeHelpErrorCode } from "./help-intake-contract.mjs";

import { isHelpDiagnosticLine as isIntakeDiagnosticLine } from "./help-intake-contract.mjs";
const RECOVERY_LINE = /^Source [1-9]\d{0,5} recovery: (?:reconnect_google|retry_refresh)$/u;
const extraSource = /^Source [1-9]\d{0,5} (.+): ([a-z_]+); last good run: (unknown|\d{4}-\d{2}-\d{2})$/u;
export function sourceRecoveryLine(source, index) {
  const line = `Source ${index} recovery: ${source?.repair_action}`;
  return source?.state === "broken" && RECOVERY_LINE.test(line) ? line : null;
}
export function isHelpDiagnosticLine(line) {
  const source = extraSource.exec(line);
  return isIntakeDiagnosticLine(line) || RECOVERY_LINE.test(line) || Boolean(source &&
    (source[1] === 'granola' || KINDS.has(source[1])) && (source[2] === 'needs_you' || STATES.has(source[2])) &&
    (source[3] === 'unknown' || day(source[3]) === source[3]));
}
const localKinds = new Set([...KINDS, 'granola']);
const localStates = new Set([...STATES, 'needs_you']);
export const HELP_SOURCE_KINDS = Object.freeze([...localKinds].filter(kind => kind !== 'Other source'));

export function buildHelpDiagnostics({ completed, checks, sources, bankEnabled, bankConnection, claudeConfigured, errorCode }, observedAt) {
  const projected = (Array.isArray(checks) ? checks : []).map(check => {
    const state = Object.hasOwn(STATUS, check?.status ?? "") ? check.status : "warn";
    const explicit = safeHelpErrorCode(check?.issue_code ?? check?.reasonCode);
    return { name: CHECKS.has(check?.name) ? check.name : "Other check", state,
      reason: explicit !== "unknown" ? explicit : `CHECK_${state === "ok" ? "OK" : state === "fail" ? "FAIL" : "WARN"}` };
  });
  // Each production check has a fixed label. Collapse repeated/unrecognised
  // labels conservatively so malformed inventories cannot crowd out the note.
  const byName = new Map();
  const rank = { ok: 0, warn: 1, fail: 2 };
  for (const row of projected) {
    if (!byName.has(row.name) || rank[row.state] > rank[byName.get(row.name).state]) byName.set(row.name, row);
  }
  const rows = [...byName.values()];
  const freshness = Array.isArray(sources) ? sources.map(source => ({
    kind: localKinds.has(source?.kind) ? source.kind : "Other source",
    state: localStates.has(source?.state) ? source.state : "unknown",
    // last_ingest_at can advance after failure; only verified success evidence counts.
    lastGood: day(source?.last_good_run_at, observedAt),
  })) : null;
  const attention = rows.some(row => row.state !== "ok") || !freshness ||
    freshness.some(row => !["ok", "manual", "unscheduled"].includes(row.state));
  let first = completed !== true || !rows.length ? INCOMPLETE : attention ? HELP_ATTENTION : HELP_PASSED;
  const bankSources = freshness?.filter(row => ["plaid", "simplefin", "bank_feed", "bank_activity"].includes(row.kind));
  const bank = bankConnection !== undefined ? BANK_STATES.has(bankConnection) ? bankConnection : "unknown" : bankEnabled === false ? "off" : bankSources?.length
    ? bankSources.every(row => row.state === "ok" && row.lastGood !== "unknown") ? "observed-ok" : "attention" : "unknown";
  if (completed === true && rows.length && ["attention", "sign-in-required", "reconnect-required", "waiting"].includes(bank)) first = HELP_ATTENTION;
  const claudeCheck = rows.find(row => row.name === "Anthropic Worker key");
  const claude = claudeConfigured === false ? "off" : claudeConfigured === true
    ? claudeCheck?.state === "ok" ? "on" : "configured-unverified" : "unknown";
  const update = rows.find(row => row.name === "upgrade state");
  const footer = [`Bank connection: ${bank}`, `Claude answers: ${claude}`,
    `Update state: ${update?.state === "ok" ? "ready" : update?.state === "fail" ? "paused" : "unknown"}`,
    `Last error code: ${safeHelpErrorCode(errorCode)}`];
  const lines = rows.length ? rows.map(row => `Check ${row.name}: ${STATUS[row.state]} (${row.reason})`) : ["Checkup items: unavailable"];
  const sourceLines = freshness?.length ? freshness.flatMap((row, index) => [
    `Source ${index + 1} ${row.kind}: ${row.state}; last good run: ${row.lastGood}`,
    sourceRecoveryLine(sources[index], index + 1),
  ].filter(Boolean))
    : [freshness ? "Source freshness: none" : "Source freshness: unknown"];
  // The existing transport has a 4,000-character summary contract. Make any
  // overflow explicit and keep all standard check rows and the status footer.
  let truncated = false;
  for (const line of sourceLines) {
    if ([first, ...lines, line, ...footer, "Source freshness: truncated"].join("\n").length > 3800) { truncated = true; break; }
    lines.push(line);
  }
  if (truncated) { lines.push("Source freshness: truncated"); if (first === HELP_PASSED) first = HELP_ATTENTION; }
  return [first, ...lines, ...footer].join("\n");
}

export function completeHelpSummary(summary, journal) {
  const lines = summary.split("\n");
  if (!lines.some(line => line.startsWith("Bank connection: "))) {
    lines.push("Checkup items: unavailable", "Source freshness: unknown", "Bank connection: unknown", "Claude answers: unknown", "Update state: unknown");
  }
  let code = "unknown";
  try {
    const events = journal.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    code = events.length ? safeHelpErrorCode(events.at(-1)?.error_code) : "none";
  } catch { /* No raw text is used as a code. */ }
  const current = lines.findIndex(line => line.startsWith("Last error code: "));
  if (current < 0) lines.push(`Last error code: ${code}`);
  else if (lines[current] === "Last error code: unknown") lines[current] = `Last error code: ${code}`;
  return lines.join("\n");
}
