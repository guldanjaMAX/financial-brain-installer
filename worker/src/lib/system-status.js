/**
 * What the owner is allowed to know about their own brain's condition.
 *
 * WHY A PROJECTION AND NOT A PROXY
 *
 * `diagnose`, `freshness` and `vectorReadiness` are admin-key routes, and the
 * key that reads them can also ingest, purge, reindex and drain. A client-facing
 * page that asked for it would be training people to hand out that credential,
 * which is the same reasoning that put the bank feed and the ledger in front of
 * the key gate. So the owner gets a curated view, composed here, over their
 * passkey session.
 *
 * Three things are deliberately NOT passed through:
 *
 *  - `finding.action`. Every diagnose remedy is a `brain` CLI command the owner
 *    cannot run. Showing it as their to-do makes the product look broken and
 *    them look responsible. Each problem carries `fix_owner: "installer"`
 *    instead, which is the true answer.
 *  - `source.name`. It is a slug constrained to [a-z0-9_-], not a label. It is
 *    translated here so no surface has to guess.
 *  - `finding.samples`. The owner may see their own documents elsewhere; a
 *    status summary is not where a list of filenames belongs.
 *
 * THE INVARIANT, same as the ledger transport
 *
 * A sub-read that failed must not appear as a zero. `documents: 0` is the most
 * dangerous number in this file: an empty corpus and an unreachable diagnose
 * look identical once a failure is flattened, and "your brain holds nothing" is
 * a very different sentence from "we could not check". A failed read names
 * itself in `unavailable` and its keys are ABSENT.
 */

import { ocrEnabled } from "./ocr.js";
import { dailyHealthCauses, dailyMissedSentence } from "./health-causes.js";
import { reviewedDriveScope } from "./drive-history-protocol.js";
import { backendOf, D1 } from "./store.js";
import { ownerSourceStatus, sourceStatusLabels, ownerStatusSummary, sourceTiming } from "./owner-source-status.js";
import { settleMeaningSearch, sourceCoverageFromEvidence } from "./source-coverage.js";
import { CUSTOM_API_CONFIG_REASONS } from "./custom-api-visibility.js";

/** Slug to something a person can read. The slug is never rendered. */
const SOURCE_LABELS = {
  curated: "Files you uploaded",
  drive: "Google Drive",
  message: "Messages",
  gmail: "Email",
  calendar: "Calendar",
  zoom: "Meeting recordings",
  imap: "Email",
  imessage: "Messages",
  whatsapp: "WhatsApp",
  "iphone-backup": "Messages",
  dropbox: "Dropbox",
  box: "Box",
  microsoft: "Microsoft 365",
  notion: "Notion",
  slack: "Slack",
  hubspot: "HubSpot",
  quickbooks: "QuickBooks",
  plaid: "Banking transactions",
  custom_api: "Custom business API",
};

/** Kinds are a small closed set and make a better fallback than a slug. */
const KIND_LABELS = {
  bank_activity: "Bank activity",
  upload: "Files you uploaded",
  drive: "Google Drive",
  message: "Messages",
  email: "Email",
  gmail: "Email",
  calendar: "Calendar",
  zoom: "Meeting recordings",
  imap: "Email",
  imessage: "Messages",
  whatsapp: "WhatsApp",
  "iphone-backup": "Messages",
  dropbox: "Dropbox",
  box: "Box",
  microsoft: "Microsoft 365",
  notion: "Notion",
  slack: "Slack",
  hubspot: "HubSpot",
  quickbooks: "QuickBooks",
  plaid: "Banking transactions",
  custom_api: "Custom business API",
};

const COVERAGE_STATES = Object.freeze({
  starter_context: new Set(["preparing", "ready", "degraded"]),
  live_updates: new Set(["catching_up", "current", "stale", "unavailable"]),
  history: new Set(["not_started", "running", "complete", "needs_attention", "unknown"]),
  meaning_search: new Set(["projecting", "ready", "degraded", "unknown"]),
});

const COVERAGE_FALLBACK = Object.freeze({
  starter_context: "degraded",
  live_updates: "unavailable",
  history: "unknown",
  meaning_search: "degraded",
});

const ownerCount = (value) => {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) && Number(value) >= 0
    ? Math.floor(Number(value))
    : null;
};

const ownerDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};

function ownerCoverageFor(source, vectors) {
  const raw = settleMeaningSearch(
    source.coverage || sourceCoverageFromEvidence(source),
    vectors,
  );
  const dimension = (name) => {
    const value = String(raw?.[name]?.state || "");
    return { state: COVERAGE_STATES[name].has(value) ? value : COVERAGE_FALLBACK[name] };
  };
  return {
    starter_context: dimension("starter_context"),
    live_updates: dimension("live_updates"),
    history: dimension("history"),
    meaning_search: dimension("meaning_search"),
    confirmed_range: {
      from: ownerDate(raw?.confirmed_range?.from),
      through: ownerDate(raw?.confirmed_range?.through),
    },
    target_range: {
      from: ownerDate(raw?.target_range?.from),
      through: ownerDate(raw?.target_range?.through),
    },
    current_window: raw?.current_window && typeof raw.current_window === "object"
      ? { from: ownerDate(raw.current_window.from), through: ownerDate(raw.current_window.through) }
      : null,
    counts: {
      seen: ownerCount(raw?.counts?.seen),
      accepted: ownerCount(raw?.counts?.accepted),
      refused: ownerCount(raw?.counts?.refused),
      failed: ownerCount(raw?.counts?.failed),
    },
    last_progress_at: ownerDate(raw?.last_progress_at),
    projection_pending: ownerCount(raw?.projection_pending),
    waiting_on_owner_machine: raw?.waiting_on_owner_machine === true,
  };
}

function labelFor(source) {
  // Kind is the connector authority. A customer may choose a source name that
  // collides with a built-in slug, so name-first lookup can turn a local upload
  // called "drive" into a false Google Drive provenance claim.
  if (source.kind) return KIND_LABELS[source.kind] || "Another source";
  return SOURCE_LABELS[source.name] || "Another source";
}

const zoneLabel = (value) => String(value || "")
  .trim()
  .replace(/[_-]+/g, " ")
  .replace(/\b\w/g, (letter) => letter.toUpperCase())
  .slice(0, 80);

function ownerAccessZone(source) {
  if (source.state === "unregistered" || source.kind === "unregistered") {
    return { state: "unregistered", label: null };
  }
  const label = zoneLabel(source.zone);
  return label
    ? { state: "assigned", label }
    : { state: "unassigned", label: null };
}

const exactNonnegativeCount = (value) =>
  Number.isSafeInteger(value) && value >= 0;

/**
 * A diagnose object is not proof merely because the call returned an object.
 * In particular, diagnose deliberately returns `complete:false` with null
 * totals when D1 could not run its checks. Projecting that report would turn
 * "unknown" back into the customer-visible zero counts this status endpoint
 * exists to prevent.
 */
function completeDiagnoseProjection(report) {
  return report?.complete === true &&
    Array.isArray(report.findings) &&
    Array.isArray(report.unavailable_checks) &&
    report.unavailable_checks.length === 0 &&
    ["documents", "chunks", "sources"].every((key) =>
      exactNonnegativeCount(report.totals?.[key])) &&
    ["crit", "warn", "info", "ok", "unavailable"].every((key) =>
      exactNonnegativeCount(report.summary?.[key])) &&
    report.summary.unavailable === 0;
}

// Scope describes the last recorded selection, not proof of coverage. Count
// selections per source. Never send identifiers or paths to the browser.
async function driveSettings(env, now) {
  const { results } = await env.DB.prepare(
    "SELECT scope, last_ingest_at FROM sources WHERE kind='drive' LIMIT 101"
  ).all();
  if (!results?.length || results.length > 100) return null;
  let selections = 0;
  let latest = null;
  for (const row of results) {
    if (selections !== null) {
      try { selections += reviewedDriveScope(row.scope).root_folder_ids.length; }
      catch { selections = null; }
    }
    const stamp = row.last_ingest_at;
    const at = typeof stamp === "string" ? Date.parse(stamp) : NaN;
    if (Number.isFinite(at) && at <= now && new Date(at).toISOString() === stamp &&
        (latest === null || stamp > latest)) latest = stamp;
  }
  return { folder_selections: selections, last_ingest_at: latest,
    ...(results.length > 1 ? { multiple_sources: true } : {}) };
}

// A daily receipt records a past attempt. It cannot attest to the current
// machine scheduler, or a next run. The OCR gate is the deployed policy.
export async function ownerBrainSettings(env, now = Date.now()) {
  const active = backendOf(env) === D1 && env.VECTOR_DRAIN_MODE !== "paused-for-upgrade";
  const [receipt, drive] = await Promise.all([
    dailyHealthCauses(env, active, now),
    active ? driveSettings(env, now).catch(() => null) : null,
  ]);
  const age = receipt.daily_last_run_age_h;
  return {
    ocr_enabled: ocrEnabled(env),
    daily: Number.isSafeInteger(age) ? { age_hours: age, result: receipt.daily_last_result } : null,
    drive,
  };
}

export async function ownerSystemStatus(env, deps, { now = Date.now() } = {}) {
  const unavailable = [];
  const out = {};

  const [health, diag, fresh, vectors, cloud, daily] = await Promise.all([
    (async () => deps.health(env))().catch(() => null),
    deps.diagnose(env).catch(() => null),
    deps.freshness(env).catch(() => null),
    deps.vectorReadiness(env).catch(() => null),
    deps.cloudChecks?.(env),
    dailyHealthCauses(env, backendOf(env) === D1 && env.VECTOR_DRAIN_MODE !== "paused-for-upgrade", now),
  ]);

  // `accepting_documents` absent is a third answer, not a default to yes. A
  // brain that cannot say whether it is accepting documents has not said yes.
  out.accepting_documents = typeof health?.accepting_documents === "boolean"
    ? health.accepting_documents
    : null;
  out.status = health?.status ?? null;
  out.drain_mode = health?.vector_drain_mode ?? null;
  if (!health) unavailable.push("health");

  if (completeDiagnoseProjection(diag)) {
    out.documents = diag.totals.documents;
    out.chunks = diag.totals.chunks;
    out.problem_counts = {
      crit: diag.summary.crit,
      warn: diag.summary.warn,
      info: diag.summary.info,
    };
    out.problems = (diag.findings || [])
      .filter((f) => f.severity === "crit" || f.severity === "warn")
      .map((f) => ({
        id: f.id,
        area: f.area,
        severity: f.severity,
        count: Number(f.count || 0),
        title: f.title,
        detail: f.detail,
        // Every diagnose remedy is an operator command. Saying so is the
        // difference between "you have a task" and "someone owes you a fix".
        fix_owner: "installer",
      }));
  } else if (diag?.complete === false) {
    // A bounded partial report can carry counts and problems that were
    // positively observed. It cannot turn an unknown count into zero, surface
    // the meta warning itself as a corpus defect, or publish a clean problem
    // register while some checks remain unavailable.
    if (exactNonnegativeCount(diag.totals?.documents)) out.documents = diag.totals.documents;
    if (exactNonnegativeCount(diag.totals?.chunks)) out.chunks = diag.totals.chunks;
    const unavailableIds = new Set(Array.isArray(diag.unavailable_checks)
      ? diag.unavailable_checks.map(String)
      : []);
    const confirmedFindings = Array.isArray(diag.findings)
      ? diag.findings.filter((finding) =>
          finding?.incomplete !== true && finding?.observable !== false &&
          ["coverage", "integrity", "efficiency"].includes(finding?.area) &&
          !unavailableIds.has(String(finding?.id || "")))
      : [];
    const confirmedProblems = confirmedFindings
      .filter((finding) => finding.severity === "crit" || finding.severity === "warn");
    if (confirmedProblems.length) {
      out.problem_counts = {
        crit: confirmedFindings.filter((finding) => finding.severity === "crit").length,
        warn: confirmedFindings.filter((finding) => finding.severity === "warn").length,
        info: confirmedFindings.filter((finding) => finding.severity === "info").length,
      };
      out.problems = confirmedProblems.map((finding) => ({
        id: finding.id,
        area: finding.area,
        severity: finding.severity,
        count: Number(finding.count || 0),
        title: finding.title,
        detail: finding.detail,
        fix_owner: "installer",
      }));
    }
    unavailable.push("diagnose");
  } else {
    unavailable.push("diagnose");
  }

  if (fresh && fresh.unavailable !== true && Array.isArray(fresh.sources)) {
    // Older or partially migrated freshness projections do not carry zone at
    // all. Treat that as one unavailable sub-read and omit every per-source
    // access_zone field; mixing known-looking nulls with missing proof would
    // turn "could not check" into "owner-only".
    const zonesAvailable = fresh.sources.every((source) => Object.hasOwn(source, "zone"));
    if (!zonesAvailable) unavailable.push("zones");
    const labels = sourceStatusLabels(fresh.sources, labelFor);
    out.sources = (fresh.sources || []).map((s) => ({
      label: labels.get(s),
      kind: s.kind,
      state: s.state,
      owner_status: s.owner_status || ownerSourceStatus(s, { label: labels.get(s), now }),
      ...(Number.isSafeInteger(s.content_pending_count)?{content_pending_count:s.content_pending_count}:{}),
      documents: Number(s.documents || 0),
      days_since_ingest: s.days_since_ingest ?? null,
      last_check_at: ownerDate(s.last_check_at),
      newest_item_at: ownerDate(s.newest_item_at),
      timing: sourceTiming(s, now),
      reason: s.reason ?? null,
      ...(s.state === "broken" && ["reconnect_google", "retry_refresh"].includes(s.repair_action)
        ? { repair_action: s.repair_action, fix_owner: "installer",
            ...(s.refresh_mode === "cloud" ? { refresh_mode: "cloud" } : {}) } : {}),
      ...(s.sign_in ? { sign_in: s.sign_in } : {}),
      ...(s.reconnect_url ? { reconnect_url: s.reconnect_url } : {}),
      ...(s.kind === "custom_api" && Object.hasOwn(CUSTOM_API_CONFIG_REASONS, s.issue_code)
        ? { issue_code: s.issue_code } : {}),
      automatable: !!s.automatable,
      coverage: ownerCoverageFor(s, vectors),
      ...(zonesAvailable ? { access_zone: ownerAccessZone(s) } : {}),
      ...(s.name === "outlook" && s.kind === "microsoft" && cloud?.outlook?.length ? { cloud_checks:cloud.outlook } : {}),
      ...(s.name === "bank_activity" && s.kind === "bank_activity" && cloud?.banks?.length ? { cloud_checks:cloud.banks } : {}),
    }));
    // A daily that did not happen comes first: the lines below can still look fine.
    out.source_status_summary = [dailyMissedSentence(daily), ownerStatusSummary(out.sources.map(s => s.owner_status))]
      .filter(Boolean).join(" ");
  } else {
    unavailable.push("freshness");
    unavailable.push("zones");
  }

  const storage = await deps.storage?.(env, now).catch(() => null);
  if (storage) out.source_status_summary = [out.source_status_summary, storage].filter(Boolean).join(" ");

  if (vectors) {
    const expected = Number.isSafeInteger(vectors.expected_vectors) && vectors.expected_vectors >= 0
      ? vectors.expected_vectors
      : null;
    const visible = Number.isSafeInteger(vectors.actual_vectors) && vectors.actual_vectors >= 0
      ? vectors.actual_vectors
      : null;
    out.vectors = {
      ready: !!vectors.ready,
      expected,
      visible,
      pending: Number(vectors.pending || 0),
      pending_is_capped: vectors.pending_is_capped === true,
      percent_visible: expected !== null && expected > 0 && visible !== null
        ? Math.floor((visible / expected) * 100)
        : null,
    };
  } else {
    unavailable.push("vectors");
  }

  out.unavailable = unavailable;
  return out;
}
