import { healthCausesEnabled, healthAge } from './health-causes.js';
import { bankAccessWrappingKeyConfigured } from "./bank-feed.js";
import { BANK_PENDING_OVERDUE_SECONDS, bankConnectionHealth } from "./bank-feed-health.js";

const CACHE_MS = 60_000;
const MAX_BANK_LINKS = 64;
const ANSWER_LOG_WINDOW = 256;
const unknown = Object.freeze({ bank: "unknown", answers: "unknown" });
const cache = new WeakMap();
const ANSWER_CHECK_LABEL = "answer-check-outcome";
const ACTIVE_RECONCILIATION = new Set(["pending", "running", "retryable"]);

export function answerCheckModels(env) {
  // Packaged deploys set this binding explicitly. The built-in default keeps
  // direct and unbound invocations on the public no-key path.
  const answer = env.ANSWER_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  return [answer, env.GATE_MODEL || answer];
}

export async function recordAnswerCheck(db, answer, gate) {
  const statuses = [answer.status, gate.status];
  // An unchecked built-in model cannot be evidence of success. A known
  // failure still takes precedence when its sibling was unchecked.
  const status = statuses.some(value => value !== "ok" && value !== "built_in") ? "error"
    : statuses.every(value => value === "ok") ? "ok" : "unknown";
  const stamp = new Date().toISOString();
  cache.delete(db);
  await db.prepare(`
    INSERT INTO llm_call_log (ts,day,label,model,status,est_cost_usd_micros)
    VALUES (?,?,?,?,?,0)
  `).bind(stamp, stamp.slice(0, 10), ANSWER_CHECK_LABEL,
    JSON.stringify([answer.model, gate.model]), status).run();
  cache.delete(db);
}

function evidenceTime(value) {
  if (typeof value !== "string") return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const canonical = new Date(parsed).toISOString();
  return value === canonical || value === canonical.replace(/\.000Z$/, "Z") ? parsed : NaN;
}

function bankSchedules(row) {
  const schedules = [];
  if (row.has_simplefin) schedules.push([row.next_pull_at]);
  if (ACTIVE_RECONCILIATION.has(row.reconciliation_state)) {
    schedules.push(row.provider_retry_not_before === null ? [row.due_at]
      : [row.due_at, row.provider_retry_not_before]);
  }
  return schedules;
}

function healthyBankLink(row, now) {
  const success = evidenceTime(row.last_successful_sync_at);
  if (row.status !== "connected" || !Number.isFinite(success) || success > now ||
      bankConnectionHealth(row, now).state !== "healthy") return false;

  // Validate each required clock before combining it with an optional
  // provider cooldown. A valid sibling must never hide a malformed clock.
  return bankSchedules(row).every(fields => {
    const times = fields.map(evidenceTime);
    return times.every(Number.isFinite) &&
      now - Math.max(...times) <= BANK_PENDING_OVERDUE_SECONDS * 1000;
  });
}

function publicBankReason(row, keyConfigured, now) {
  if (!keyConfigured) return 'key_missing';
  if (row.last_error_code === 'BANK_ACCESS_REFERENCE_UNREADABLE') return 'access_unreadable';
  const health=bankConnectionHealth(row,now);
  if (health.needs_sign_in) return 'login_required';
  if (['RATE_LIMIT_EXCEEDED','simplefin_daily_request_limit','simplefin_rate_limited'].includes(row.last_error_code)) return 'rate_limited';
  if (row.last_error_code) return 'provider_error';
  if (health.overdue) return 'overdue';
  if (!row.last_successful_sync_at) return 'waiting';
  if (!Number.isFinite(evidenceTime(row.last_successful_sync_at)) || evidenceTime(row.last_successful_sync_at)>now) return 'invalid_evidence';
  if (row.status !== 'connected') return 'provider_error';
  if (bankSchedules(row).some(fields => fields.some(value => !Number.isFinite(evidenceTime(value))))) return 'invalid_evidence';
  return 'overdue';
}

function bankStatement(db, tenant) {
  // The live-item index scopes the scan. Each joined status row is keyed by
  // tenant and item. Keep account, institution and credential columns out.
  return db.prepare(`
    SELECT i.status,i.connected_at,h.last_attempt_at,h.last_successful_sync_at,
      CASE WHEN r.last_error_code='BANK_ACCESS_REFERENCE_UNREADABLE'
        THEN r.last_error_code ELSE h.last_error_code END AS last_error_code,
      c.item_ref IS NOT NULL AS has_simplefin,c.next_pull_at,
      r.state AS reconciliation_state,r.due_at,r.provider_retry_not_before
    FROM bank_feed_items i
    LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
    LEFT JOIN plaid_reconciliation r ON r.tenant_id=i.tenant_id AND r.item_ref=i.item_ref
    LEFT JOIN simplefin_connections c ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
    WHERE i.tenant_id=? AND i.removed_at IS NULL LIMIT ?
  `).bind(tenant, MAX_BANK_LINKS + 1);
}
function bankFlag({ results }, keyConfigured, now) {
  if (results.length === 0) return {bank:'none',bank_reason:'none',bank_links_needing_attention:0};
  const reasons=results.filter(row=>!keyConfigured || !healthyBankLink(row,now)).map(row=>publicBankReason(row,keyConfigured,now));
  const overflow=results.length>MAX_BANK_LINKS;
  const priority=['key_missing','access_unreadable','login_required','rate_limited','provider_error','invalid_evidence','overdue','waiting'];
  return {bank:reasons.length?'needs_attention':overflow?'unknown':'ok',
    bank_reason:priority.find(reason=>reasons.includes(reason)) || (overflow?'unknown':'none'),
    bank_links_needing_attention:overflow?null:reasons.length};
}

// An open balance difference marks the bank for attention. A link that already
// gave its own reason keeps it; the difference has a field of its own.
export function publicBankOverlay(flags, gap) {
  if (!gap) return {};
  const own = flags?.bank === 'needs_attention' && typeof flags.bank_reason === 'string' ? flags.bank_reason : 'tie_out_gap';
  return { bank: 'needs_attention', bank_reason: own, bank_tie_out_reason: 'tie_out_gap' };
}

function answerStatement(db) {
  // Walk the existing integer primary key backwards. The check label has no
  // index, so limit the tail before filtering, including when no check exists.
  return db.prepare(`
    SELECT ts,model,status FROM (
      SELECT id,ts,label,model,status FROM llm_call_log ORDER BY id DESC LIMIT ?
    ) WHERE label=? ORDER BY id DESC LIMIT 1
  `).bind(ANSWER_LOG_WINDOW, ANSWER_CHECK_LABEL);
}
function answerFlag(row, configuration, now, causesEnabled) {
  const age=row?.model === configuration && Number.isFinite(evidenceTime(row?.ts)) ? healthAge(row.ts,now) : null;
  let answers=row?.model !== configuration ? 'unknown' : row?.status === 'ok' ? 'ok'
    : ['blocked','error','timeout'].includes(row?.status) ? 'needs_attention' : 'unknown';
  const reason=row?.model !== configuration ? 'not_checked' : age === null ? 'invalid_evidence'
    : now-evidenceTime(row.ts)>36*3600000 ? 'expired' : answers === 'ok' ? 'checked'
    : answers === 'needs_attention' ? 'check_failed' : 'not_checked';
  if (causesEnabled && ['not_checked','invalid_evidence','expired'].includes(reason)) answers='unknown';
  return {answers,answers_reason:reason,answers_check_age_h:age,answers_check_kind:'model_access'};
}

export async function publicHealthFlags(env, activeD1, now = Date.now()) {
  const causesEnabled=healthCausesEnabled(env);
  const unknownFlags=causesEnabled ? {...unknown,bank_reason:'unknown',bank_links_needing_attention:null,
    answers_reason:'unknown',answers_check_age_h:null,answers_check_kind:'model_access'} : unknown;
  if (!activeD1) return unknownFlags;
  const db = env.DB;
  if (typeof db?.prepare !== "function") return unknownFlags;
  const tenant = String(env.BANK_FEED_TENANT || "primary");
  const keyConfigured = bankAccessWrappingKeyConfigured(env);
  const configuration = JSON.stringify(answerCheckModels(env));
  const cached = cache.get(db);
  if (cached?.tenant === tenant && cached.keyConfigured === keyConfigured &&
      cached.configuration === configuration && cached.causesEnabled === causesEnabled && now >= cached.created && now < cached.expires) {
    return cached.flags;
  }

  let bank = {bank:'unknown',bank_reason:'unknown',bank_links_needing_attention:null};
  let answers = {answers:'unknown',answers_reason:'unknown',answers_check_age_h:null,answers_check_kind:'model_access'};
  let singles = typeof db.batch !== 'function';
  if (!singles) {
    try {
      const [items, logs] = await db.batch([bankStatement(db, tenant), answerStatement(db)]);
      bank = bankFlag(items, keyConfigured, now);
      answers = answerFlag(logs.results[0], configuration, now, causesEnabled);
    } catch (error) {
      // During a rolling migration a missing table should not hide the
      // independent flag. Never fan out on overload.
      if (!/no such (table|column)/i.test(error?.message || '')) return unknownFlags;
      singles = true;
    }
  }
  if (singles) {
    try { bank = bankFlag(await bankStatement(db, tenant).all(), keyConfigured, now); } catch {}
    try { answers = answerFlag(await answerStatement(db).first(), configuration, now, causesEnabled); } catch {}
  }
  const flags = causesEnabled ? {...bank,...answers} : {bank:bank.bank,answers:answers.answers};
  // Cache settled flag values. D1 promises belong to the request that starts them.
  cache.set(db, { tenant, keyConfigured, configuration, causesEnabled, created:now, expires: now + CACHE_MS, flags });
  return flags;
}
