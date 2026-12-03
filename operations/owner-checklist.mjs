import { customApiMoveMessage, customApiRedirectMessage } from "../worker/src/lib/custom-api-visibility.js";
import { gmailSetAsideOwnerCopy } from "../worker/src/lib/source-receipt.js";

const sourceLabels = {
  gmail: "Gmail", drive: "Google Drive", calendar: "Calendar", imap: "Email",
  outlook: "Outlook", folder: "Watched folder", zoom: "Zoom", quickbooks: "QuickBooks",
  whatsapp: "WhatsApp", imessage: "iMessage", custom_api: "Business data connection",
};

const installer = "Ask your installer to check it.";
const pass = label => `✔ ${label}`;
const attention = label => `${label} needs attention. ${installer}`;
const singleLine = value => String(value ?? "").replace(/[\x00-\x1f\x7f]/gu, " ").trim();

function checksFirst(rows) {
  return [...new Set([...rows.filter(row => row.startsWith("✔ ")), ...rows.filter(row => !row.startsWith("✔ "))])];
}

const selfcheckLabels = {
  bank: "Bank access", secrets: "Brain service connections", sources: "Saved source connections",
  daily: "Daily update", claude: "Claude Code connection",
};

export function ownerSelfcheckRows(report) {
  return (report?.checks ?? []).filter(check => check.status !== "passed").map(check =>
    ["failed", "changed"].includes(check.status) ? attention(selfcheckLabels[check.category] ?? "A Brain verification check")
      : `${selfcheckLabels[check.category] ?? "A Brain verification check"} could not be verified. ${installer}`);
}

function isEndpointMove(move) {
  if (move === null || typeof move !== "object") return false;
  const prototype = Object.getPrototypeOf(move);
  return (prototype === Object.prototype || prototype === null) &&
    [move.endpoint, move.old_path, move.new_path].every(field => typeof field === "string" && field.trim() !== "");
}

const automaticRefreshOff = "Automatic refresh is not running on this computer. Your saved records are still available; I will check the refresh setup.";
const dailyUnchecked = "Daily update could not be checked. Ask your installer to check it.";
const workerKinds = new Set(["custom_api", "bank_feed", "plaid", "simplefin"]);

function localSourceScheduled(daily, name) {
  return (daily?.runnable === true && daily.sourceNames?.includes(name)) ||
    daily?.replacementSources?.includes(name);
}

export function ownerSourceRows(sources, { daily, workerSchedule } = {}) {
  return checksFirst(sources.flatMap(source => {
    const name = singleLine(source.name);
    const kind = source.kind;
    const label = Object.hasOwn(sourceLabels, kind) ? sourceLabels[kind] : "Source";
    const subject = name && name !== kind ? `${label} (${name})` : label;
    const setAside = kind === "gmail" && gmailSetAsideOwnerCopy(source);
    const unreadable = kind === "gmail" && Number.isSafeInteger(source.gmail_unreadable_count) && source.gmail_unreadable_count > 0
      ? [`${source.gmail_unreadable_count} Gmail message(s) could not be read and were skipped.`] : [];
    const omissions = setAside
      ? [...unreadable, `${subject} ${source.state === "ok" ? "ok, " : ""}${setAside}.`] : unreadable;
    if (source.state === "manual") return omissions;
    const scheduled = workerKinds.has(kind)
      ? workerSchedule === true && source.worker_refresh === "active"
      : localSourceScheduled(daily, source.name);
    if (source.state === "unscheduled" && !scheduled) return omissions;
    if (scheduled && source.continuation === "rate_limited") {
      return [`${subject} will continue on its next scheduled run.`, ...omissions];
    }
    const providerUnauthorized = source.last_failure?.http_status === 401 &&
      !["gmail_unknown", "gmail_ingest_batch", "gmail_saved_mail_check", "gmail_coverage_check"]
        .includes(source.last_failure?.operation_class);
    if (kind === "gmail" && (source.issue_code === "AUTH_EXPIRED" || providerUnauthorized)) {
      return ["Reconnect your Google account, then refresh Gmail again.", ...omissions];
    }
    if (source.continuation === "checking_saved_mail") {
      return [scheduled ? subject + " will continue checking saved messages on its next scheduled run."
        : "Run the Gmail refresh again to continue checking saved messages.", ...omissions];
    }
    if (source.continuation === "catching_up" && !scheduled) {
      return ["Run the Gmail refresh again to continue loading older messages.", ...omissions];
    }
    if (source.state === "indexing" || (scheduled && source.continuation === "catching_up")) {
      return [scheduled ? `${subject} is catching up and will finish on its own.`
        : `${subject} has more records to process.`, ...omissions];
    }
    const moves = kind === "custom_api" && Array.isArray(source.endpoint_moves)
      ? source.endpoint_moves.filter(isEndpointMove).map(move => singleLine(customApiMoveMessage(move))) : [];
    if (setAside && source.state === "ok") return omissions;
    if (source.state === "ok" && !source.continuation && source.source_status !== "ready_with_warnings" &&
        source.coverage?.history?.state !== "needs_attention") {
      return omissions.length ? omissions : [pass(`${subject} is up to date`), ...moves];
    }
    if (kind === "custom_api" && typeof source.redirect_address === "string") {
      return [singleLine(customApiRedirectMessage(source.redirect_address)), ...moves];
    }
    if (kind === "drive" && source.state === "review" && source.source_status === "error" &&
        Number.isSafeInteger(source.drive_partial_failed_count) && source.drive_partial_failed_count > 0) {
      const count = source.drive_partial_failed_count;
      return [`${subject} saved some files; ${count} ${count === 1 ? "file still needs" : "files still need"} attention. Ask your installer to check Drive sync status for each reason and retry those files.`];
    }
    // Omission measurements survive a later failed run. Do not imply that an
    // unreadable message explains that run's separate operational failure.
    const unreadableAction = kind === "gmail" && source.state === "broken" && omissions.length
      ? ["Unreadable messages are set aside. Provide readable copies to include them; ask your installer to check the separate refresh failure."] : [];
    return [`${subject} could not finish updating. ${installer}`, ...moves, ...omissions, ...unreadableAction];
  }));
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

// A support note is a closed vocabulary, never a redacted question or error.
export const ACCEPTANCE_REASON_CODES = Object.freeze([
  "bounded-keyword-recovery-failed", "projection-catching-up", "projection-incomplete",
  "vector-query-failed", "keyword-and-vector-query-failed", "keyword-query-failed",
  "answer-contract-invalid", "answer-citations-missing", "answer-gaps-missing",
  "answer-http-failed", "corpus-empty", "acceptance-check-failed", "acceptance-check-unavailable",
]);
const acceptanceNames = new Set([...acceptanceLabels.keys(), ...internalChecks,
  "source freshness", "acceptance check", "full acceptance test"]);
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
    name: acceptanceNames.has(row?.name) || /^saved question #[1-9]\d{0,3}$/u.test(row?.name)
      ? row.name : "acceptance check",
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
  return results.filter(row => internalChecks.has(row.name) && row.status !== "fail");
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
    return "The Brain update is paused. Ask your installer to finish it.";
  }
  if (check.status === "warn") return `${label} warning: this check could not be fully verified.`;
  return attention(label);
}

export function ownerDailyRow(job) {
  if (!job) return null;
  if (!job.present) return null;
  if (!job.enabled) return "Daily update is off.";
  const start = job.schedule?.[0];
  // The scheduler projects HH:MM on macOS and a local start boundary on Windows.
  const clock = typeof start === "string" &&
    start.match(/^(?:\d{4}-\d{2}-\d{2}T)?([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/u);
  if (!clock || job.schedule[1] !== 1) return pass("Daily update is on");
  const [, hours, minutes] = clock;
  const localTime = `${Number(hours) % 12 || 12}:${minutes} ${Number(hours) < 12 ? "AM" : "PM"}`;
  return pass(`Daily update on, scheduled for ${localTime}`);
}

export function ownerDailyRefreshRow(daily) {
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
    bankConnected && pass("Bank connected"),
    bankNeedsAttention && attention("Bank access"),
    ...wired.map(name => pass(`${name} connection verified`)),
    ...attentionItems,
  ].filter(Boolean));
}
