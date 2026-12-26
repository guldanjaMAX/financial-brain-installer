import { unreadInputsOwnerCopy, unreadInputsRemedy } from "../worker/src/lib/unread-inputs.js";
import { DAILY_REENABLE } from "./daily-refresh-observation.mjs";
import { customApiMoveMessage, customApiRedirectMessage } from "../worker/src/lib/custom-api-visibility.js";
import { ownerSourceStatus, ownerStatusLine, ownerStatusSummary, sourceStatusLabels, unreadAttachmentsCopy } from "../worker/src/lib/owner-source-status.js";
import { capital } from "../worker/src/lib/owner-status-words.js";
import { gmailSetAsideOwnerCopy } from "../worker/src/lib/source-receipt.js";
import { ACCEPTANCE_REASON_CODES, isHelpAcceptanceName } from "../help-intake-contract.mjs";
export { ACCEPTANCE_REASON_CODES } from "../help-intake-contract.mjs";
import { cloudSyncLine, cloudSyncStatus } from "../worker/src/lib/cloud-sync-status.js";

const sourceLabels = {
  gmail: "Gmail", drive: "Google Drive", calendar: "Calendar", imap: "Email",
  upload: "Saved files", bank_activity: "Bank activity", outlook: "Outlook", folder: "Watched folder", zoom: "Zoom", quickbooks: "QuickBooks",
  whatsapp: "WhatsApp", imessage: "iMessage", custom_api: "Business data connection",
};

const help = 'Say "Help with my Brain" in Claude.';
const pass = label => `✔ ${label}`;
const attention = label => `${label} needs attention. ${help}`;
const singleLine = value => String(value ?? "").replace(/[\x00-\x1f\x7f]/gu, " ").trim();

function checksFirst(rows) {
  return [...new Set([...rows.filter(row => row.startsWith("✔ ")), ...rows.filter(row => !row.startsWith("✔ "))])];
}

// These lines say how a source stands. Nobody has to do anything about them.
const settled = ["✔ ", "Catching up: ", "Saved copy: ", "Still coming in: "];
export const isOpenPoint = row => !settled.some(label => row.startsWith(label));

// Rows an owner can do something about, the most pressing kind first.
const ownerAsks = [/ could not connect\b|^Your AI connection /u, /^Needs you: /u, /Say "Help with my Brain"/u, /\bAsk your installer\b/u];

/** The last words of an update: reopen, then at most one thing that needs the
 * owner. The rows above it name everything, so nothing is lost here. */
export function ownerUpdateEnding({ assistant = "Claude", rows = [], first } = {}) {
  const open = rows.filter(isOpenPoint);
  const one = first ?? ownerAsks.map(ask => open.find(row => ask.test(row))).find(Boolean);
  return [`Close ${assistant} and open it again.`, one].filter(Boolean).join("\n");
}

const selfcheckLabels = {
  bank: "Bank access", secrets: "Brain service connections", sources: "Saved source connections",
  daily: "Daily update", claude: "Claude Code connection",
};

export function ownerSelfcheckRows(report) {
  return (report?.checks ?? []).filter(check => check.status !== "passed").map(check =>
    ["failed", "changed"].includes(check.status) ? attention(selfcheckLabels[check.category] ?? "A Brain verification check")
      : `${selfcheckLabels[check.category] ?? "A Brain verification check"} could not be verified. ${help}`);
}

function isEndpointMove(move) {
  if (move === null || typeof move !== "object") return false;
  const prototype = Object.getPrototypeOf(move);
  return (prototype === Object.prototype || prototype === null) &&
    [move.endpoint, move.old_path, move.new_path].every(field => typeof field === "string" && field.trim() !== "");
}

const automaticRefreshOff = `Automatic refresh is not running on this computer. Your saved records are still available. ${help}`;
const dailyUnchecked = `Daily update could not be checked. ${help}`;
const workerKinds = new Set(["custom_api", "bank_feed", "plaid", "simplefin"]);

function localSourceScheduled(daily, name) {
  return (daily?.runnable === true && daily.sourceNames?.includes(name)) ||
    daily?.replacementSources?.includes(name);
}

export function ownerSourceRows(sources, { daily, workerSchedule, now = Date.now(), details = false, onSummary } = {}) {
  const statuses = [];
  const rows = checksFirst(sources.flatMap(source => {
    const kind = source.kind;
    const label = Object.hasOwn(sourceLabels, kind) ? sourceLabels[kind] : "Source";
    // The number of the page, when this report has it. A second count of the same mailbox would only confuse.
    const mail = kind === "gmail" && !source.unread_attachments?.emails ? unreadAttachmentsCopy(source.unread_attachments) : null;
    const unreadCopy = mail === null ? unreadInputsOwnerCopy(source.unread_inputs) : mail && `${capital(mail)}.`;
    const unread = !unreadCopy ? [] : details ? [unreadCopy, unreadInputsRemedy(source.unread_inputs)].filter(Boolean) : [unreadCopy];
    const scheduled = workerKinds.has(kind)
      ? workerSchedule === true && source.worker_refresh === "active"
      : localSourceScheduled(daily, source.name);
    let status = source.owner_status && ((!source.owner_status.delayed && source.owner_status.tier !== "catching_up") || scheduled)
      ? source.owner_status : ownerSourceStatus(source, { label, scheduled: scheduled === true, now });
    // Before the first successful pull there is no check date. Only a live
    // schedule and a recent rate-limit receipt justify promising a retry.
    if (kind === "custom_api" && scheduled && status.tier === "catching_up" &&
        source.load_state?.id === "nothing_yet" && !source.load_state.overdue && source.continuation === "rate_limited") {
      const retry = ownerSourceStatus({ ...source, load_state: undefined },
        { label: sourceStatusLabels(sources).get(source), scheduled, now });
      if (retry.tier === "catching_up") status = retry;
    }
    statuses.push(status);
    const moves = kind === "custom_api" && Array.isArray(source.endpoint_moves)
      ? source.endpoint_moves.filter(isEndpointMove).map(move => singleLine(customApiMoveMessage(move))) : [];
    const redirect = kind === "custom_api" && typeof source.redirect_address === "string"
      ? [singleLine(customApiRedirectMessage(source.redirect_address))] : [];
    const told = status.unread_reported || mail && status.sentence.toLowerCase().includes(mail);
    return [`${status.tier === "ok" ? "✔ " : ""}${ownerStatusLine(status)}`, ...(told && !details ? [] : unread), ...redirect, ...moves];
  }));
  if (statuses.length > 1) onSummary?.(ownerStatusSummary(statuses));
  return rows;
}

export function ownerCloudSyncRows(connections) {
  const labels = { plaid: "Plaid bank", simplefin: "SimpleFIN bank", microsoft: "Outlook" };
  const checks = Array.isArray(connections) ? connections : [];
  const positions = new Map();
  return checks.flatMap(connection => {
    const check = cloudSyncStatus(connection?.provider, connection?.code, connection?.last_attempt_at, connection?.last_success_at, connection?.http_status, connection?.try_again);
    const line = cloudSyncLine(check);
    if (!line) return [];
    const position = (positions.get(check.provider) ?? 0) + 1;
    positions.set(check.provider, position);
    const many = checks.filter(candidate => candidate?.provider === check.provider).length > 1;
    const label = many ? `${labels[check.provider]} ${position}` : labels[check.provider];
    const row = `${label} · ${line}`;
    return [check.code ? row : pass(row)];
  });
}

const access = "Brain access protection";
const retrieval = ["Document search", "Document search is working"];
const answer = ["Document answers", "The Brain answered the document check"];
const model = ["The configured answer model", "The configured answer model is working"];
const acceptanceLabels = new Map([
  ["health responds", ["Brain connection", "Brain is online"]],
  ["unauthenticated request is refused", [access, "Private records require authorized access"]],
  ["wrong key is refused", [access, "Invalid access is blocked"]],
  ["correct key is accepted", [access, "Authorized access works"]],
  ["credential gate refuses a token", [access, "Credentials are blocked from storage"]],
  ["refusal does not echo the secret", [access, "Credentials are kept out of responses"]],
  ["corpus summary", ["Saved records", "Saved records are available"]],
  ["corpus is not empty", ["Saved records", "Saved records are available"]],
  ["embedding backlog is small", ["Search indexing", "No records are waiting to be indexed"]],
  ["storage backend matches manifest", ["Brain storage", "Brain storage is connected"]],
  ["semantic index is query-ready", retrieval],
  ["semantic retrieval is active", retrieval],
  ["think uses semantic retrieval", retrieval],
  ["probe coverage", retrieval],
  ["think endpoint", answer],
  ["think response contract", answer],
  ["think returns an answer", answer],
  ["answer carries inline citations", ["Answer sources", "Answers cite their sources"]],
  ["schema is migrated", ["Brain database", "Brain database setup is recorded"]],
  ["deployed version matches the manifest", ["Installed version", "The expected version is online"]],
  ["daily spend cap configured", ["Daily spending limit", "Daily spending limit is set"]],
  ["every source expected to refresh is current", ["Source updates", "Sources are up to date"]],
  ["install state records the running version", ["Local version record", "The local version record is current"]],
  ["configured answer model returned an answer", model],
  ["configured answer model matches", model],
]);

const internalChecks = new Set([
  "document boundary reading", "document answer probe", "think money hand-off",
  "answer citation discipline", "gap analysis present", "think degrades cleanly",
  "credential gate version recorded",
  "configured answer model ran",
]);

const reasonCodes = new Set(ACCEPTANCE_REASON_CODES);
const failureReasons = new Map([
  ["think response contract", "answer-contract-invalid"],
  ["answer carries inline citations", "answer-citations-missing"],
  ["gap analysis present", "answer-gaps-missing"],
  ["think endpoint", "answer-http-failed"],
  ["corpus is not empty", "corpus-empty"],
]);

/** Project already-sanitized failure receipts for support; reject free text. */
export function safeAcceptanceFailures(failures) {
  return (Array.isArray(failures) ? failures : []).slice(0, 1000).map(row => ({
    name: isHelpAcceptanceName(row?.name) ? row.name : "acceptance check",
    reason_code: reasonCodes.has(row?.reason_code) ? row.reason_code : "acceptance-check-failed",
  }));
}

/** Preserve failed row identity without question text, source names or details. */
export function acceptanceFailureDiagnostics({ results = [] } = {}) {
  let probe = 0;
  return safeAcceptanceFailures(results.flatMap(row => {
    const savedQuestion = row.name.startsWith("probe: ");
    if (savedQuestion) probe++;
    if (row.status !== "fail") return [];
    const index = row.diagnostic?.probe_index ?? probe;
    return [{ name: savedQuestion ? `saved question #${index}`
      : row.name.startsWith("freshness: ") ? "source freshness" : row.name,
    reason_code: row.diagnostic?.reason_code ?? failureReasons.get(row.name) ?? "acceptance-check-failed" }];
  }));
}

export function acceptanceDiagnostics({ results }) {
  // Keep the reviewed diagnostic copy only. Probe names can contain questions.
  return results.filter(row => (internalChecks.has(row.name) && row.status !== "fail") ||
    (row.name === "think response contract" && row.status === "warn"));
}

export function ownerAcceptanceRows({ results, sources }, scheduling = {}) {
  const rows = [];
  const failed = new Set();
  const warned = new Set();
  for (const row of results) {
    if (row.status === "skip" || (internalChecks.has(row.name) && row.status !== "fail")) continue;
    if (Array.isArray(sources) && (row.name.startsWith("freshness: ") ||
        (sources.length > 0 && row.name === "every source expected to refresh is current"))) continue;
    const [label, passed] = acceptanceLabels.get(row.name) ??
      (row.name.startsWith("probe: ") ? retrieval
        : row.name.startsWith("answer unavailable at ") || internalChecks.has(row.name) ? answer
        : ["A Brain verification check", ""]);
    if (row.status === "pass") {
      if (passed) rows.push({ label, text: pass(passed) });
    } else if (row.name === "embedding backlog is small" && row.status === "warn") {
      rows.push({ label, text: "Search indexing is still in progress." });
    } else if (row.name === "corpus is not empty" && row.status === "warn") {
      rows.push({ label, text: "No documents saved yet. Load your first documents, then check an answer with its source." });
    } else if (row.status === "warn") {
      warned.add(label);
      rows.push({ label, text: label === retrieval[0]
        ? "Document search warning: some checks were limited; matching records may be missing."
        : label === answer[0]
          ? "Document answer warning: this check was limited; some answer capabilities could not be verified."
          : `${label} warning: this check could not be fully verified.` });
    } else if (row.status === "fail") {
      failed.add(label);
    }
  }
  return checksFirst([
    ...rows.filter(row => !failed.has(row.label) &&
      !(warned.has(row.label) && row.text.startsWith("✔ "))).map(row => row.text),
    ...(Array.isArray(sources) ? ownerSourceRows(sources, scheduling) : []),
    ...[...failed].map(attention),
  ]);
}

const doctorLabels = new Map([
  ["Node", "Local runtime"], ["wrangler", "Update tools"], ["Vectorize", "Search service"],
  ["Cloudflare plan:", "Cloudflare plan"], ["priority slice", "First import setup"],
  ["Anthropic Worker key", "Answer model connection"], ["Claude Code", "Claude Code sign-in"],
  ["wrangler login", "Cloudflare sign-in"], ["migration checksums", "Brain database"],
]);

export function ownerDoctorRow(check, { googleExpected = true } = {}) {
  const label = doctorLabels.get(check.name) || singleLine(check.name).replace(/:$/u, "");
  if (!googleExpected && check.name === "Google connection" &&
      check.status === "warn" && check.detail === "not connected") return null;
  if (check.status === "ok") {
    if (check.available === false ||
        /^(?:not (?:in use|required|checked)|isn't installed|setup asks|handoff is complete)/iu.test(check.detail || "")) return null;
    if (check.name === "upgrade state") {
      return check.version ? pass(`Version ${check.version}`) : pass("Brain accepts new records");
    }
    if (check.name === "Claude Code" || check.name === "Codex") return pass(`${label.replace(/ sign-in$/u, "")} is signed in`);
    return pass(`${label} checked`);
  }
  if (check.name === "upgrade state" && check.status === "fail") {
    return 'The Brain update is not finished. Say "Update my Brain" in Claude to finish it.';
  }
  if (check.status === "warn") return `${label} warning: this check could not be fully verified.`;
  return attention(label);
}

/** 8:00 AM, from HH:MM on macOS and a local start boundary on Windows; null for anything else. */
export function ownerClock(start) {
  const clock = typeof start === "string" &&
    start.match(/^(?:\d{4}-\d{2}-\d{2}T)?([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/u);
  if (!clock) return null;
  const [, hours, minutes] = clock;
  return `${Number(hours) % 12 || 12}:${minutes} ${Number(hours) < 12 ? "AM" : "PM"}`;
}

export function ownerDailyRow(job) {
  if (!job) return null;
  if (!job.present) return null;
  if (!job.enabled) return "Daily update is off.";
  const localTime = ownerClock(job.schedule?.[0]);
  if (!localTime || job.schedule[1] !== 1) return pass("Daily update is on");
  return pass(`Daily update on, scheduled for ${localTime}`);
}

export function ownerDailyRefreshRow(daily) {
  if (daily?.reason_code === "definition_obsolete") return DAILY_REENABLE;
  if (!daily?.requiredSources?.some(name => !localSourceScheduled(daily, name))) {
    return daily?.runnable === true ? ownerDailyRow(daily) : null;
  }
  return daily.inspectionUnknown ? dailyUnchecked : automaticRefreshOff;
}

export function ownerUpdateRows({ version, acceptance, daily, workerSchedule, bank, schedulers = [], wired = [], attentionItems = [] }) {
  const connections = bank?.filter(row => row.state !== "removed") ?? [];
  const bankConnected = connections.length > 0 && connections.every(row => row.ok === true && row.state === "connected");
  const bankNeedsAttention = connections.some(row =>
    row.ok === false || ["reauth_required", "permission_revoked", "login_required", "error"].includes(row.state));
  return checksFirst([
    pass(`Version ${version}`),
    ...(acceptance ? ownerAcceptanceRows(acceptance, { daily, workerSchedule }) : []),
    ownerDailyRefreshRow(daily),
    ...schedulers.filter(row => !["daily", "daily-bridge"].includes(row.kind) &&
      ["moved", "already current"].includes(row.state)).map(row => pass(`${row.label} schedule verified`)),
    ...schedulers.filter(row => row.state === "kept as is").map(row => pass(`${row.label} schedule kept as is`)),
    bankConnected && pass("Bank connected"),
    bankNeedsAttention && attention("Bank access"),
    ...wired.map(name => pass(`${name} connection verified`)),
    ...attentionItems,
  ].filter(Boolean));
}
