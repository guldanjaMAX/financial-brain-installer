import { SUPPORT_ERROR_CODES } from "./support-journal.mjs";

// A closed projection: never copy details, fixes, names, IDs, model names or errors.
const CHECKS = new Set(["Node", "Install drive", "Install session", "wrangler", "Network", "wrangler login",
  "Cloudflare:", "Cloudflare token", "Cloudflare credential", "Cloudflare plan:", "Vectorize",
  "Answer model", "Claude Code", "Codex", "Windows credential protection", "Google connection",
  "upgrade state", "Anthropic Worker key", "migration checksums", "Bank feed", "priority slice", "Other check",
  "Daily update", "Answer check", "Owner checklist"]);
const KINDS = new Set(["upload", "drive", "message", "email", "gmail", "imap", "calendar", "folder", "outlook",
  "imessage", "whatsapp", "iphone-backup", "zoom", "plaid", "simplefin", "bank_feed", "bank_activity",
  "quickbooks", "custom_api", "dropbox", "box", "hubspot", "microsoft", "notion", "obsidian", "slack", "Other source"]);
const STATES = new Set(["ok", "never_synced", "stale", "broken", "review", "indexing", "manual", "unscheduled", "unregistered", "unknown"]);
const CODES = new Set(SUPPORT_ERROR_CODES);
const REASONS = new Set([...CODES, "CHECK_OK", "CHECK_WARN", "CHECK_FAIL", "CHECK_UNKNOWN"]);
const STATUS = { ok: "pass", warn: "attention", fail: "fail" };
const BANK_STATES = new Set(["connected", "not-connected", "sign-in-required", "reconnect-required", "waiting", "attention", "unknown"]);
export const HELP_PASSED = "The checkup passed. Help is still requested.";
export const HELP_ATTENTION = "The checkup completed and found items needing attention. Help is still needed.";
const INCOMPLETE = "The check did not finish. Help is still needed.";
const FIXED = new Set(["Checkup items: unavailable", "Source freshness: unknown", "Source freshness: none",
  "Source freshness: truncated", "Bank connection: off", "Bank connection: observed-ok", ...[...BANK_STATES].map(state => `Bank connection: ${state}`),
  "Claude answers: off", "Claude answers: on", "Claude answers: configured-unverified", "Claude answers: unknown",
  "Update state: ready", "Update state: paused", "Update state: unknown"]);

export function safeHelpErrorCode(value) { return CODES.has(value) ? value : "unknown"; }

function day(value, observedAt = Infinity) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(value)) return "unknown";
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && stamp <= observedAt && new Date(stamp).toISOString().slice(0, 10) === value.slice(0, 10)
    ? value.slice(0, 10) : "unknown";
}

export function isHelpDiagnosticLine(line) {
  if (FIXED.has(line)) return true;
  if (line.startsWith("Last error code: ")) return ["none", "unknown"].includes(line.slice(17)) || CODES.has(line.slice(17));
  const check = /^Check (.+): (pass|attention|fail) \(([A-Z_0-9]+)\)$/u.exec(line);
  if (check) return CHECKS.has(check[1]) && REASONS.has(check[3]);
  const source = /^Source ([1-9]\d{0,5}) (.+): ([a-z_]+); last good run: (unknown|\d{4}-\d{2}-\d{2})$/u.exec(line);
  return !!source && KINDS.has(source[2]) && STATES.has(source[3]) && (source[4] === "unknown" || day(source[4]) === source[4]);
}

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
    kind: KINDS.has(source?.kind) ? source.kind : "Other source",
    state: STATES.has(source?.state) ? source.state : "unknown",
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
  const sourceLines = freshness?.length ? freshness.map((row, index) =>
    `Source ${index + 1} ${row.kind}: ${row.state}; last good run: ${row.lastGood}`)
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
