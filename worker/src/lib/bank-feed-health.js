import { readBankBalanceChecks } from './bank-balance-tie-out.js';
import { bankAnswerSql } from './bank-link-answers.js';
import { DISCOVERED_LEDGER_REFERENCE_SQL, MONEY_FEED_ASSIGNMENTS_SQL,
  moneyItemEnvironmentSql, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { verifiedMoneySyncInstant } from './money-confidence.js';
import { helpBankCode, helpHttpFields, helpHttpStatus } from './help-bank-codes.js';
import { providerHelpCode, providerHelpMessage } from './help-provider-diagnostics.js';
import { SIMPLEFIN_NO_ANSWER, SIMPLEFIN_PAYMENT_LINE, cloudSyncLine, cloudSyncStatus, simpleFinGaveNoAnswer, simpleFinNoAnswerLine,
  simpleFinNumberLine } from './cloud-sync-status.js';
import { ownerLedgerDay } from './ledger-question.js';
import { shownDigits } from './money-format.js';

// Operational freshness is independent of webhook delivery and document writes.
// Never copy provider payloads, credentials, or raw error text into this record.
export const BANK_SYNC_SECONDS = 86400;
export const BANK_OVERDUE_SECONDS = 172800;
export const BANK_PENDING_OVERDUE_SECONDS = 43200;

const LOGIN = new Set(['ITEM_LOGIN_REQUIRED','PENDING_EXPIRATION','USER_PERMISSION_REVOKED',
  'ITEM_NOT_FOUND','ACCESS_NOT_GRANTED','INVALID_ACCESS_TOKEN','simplefin_login_required']);
export const bankOwnerRecoveryRequired = code => LOGIN.has(code);
const REPLACE_UNREADABLE_ACTION = 'Open Banks to review the connection.';
export function bankSyncError(code, http = null) {
  const error = bankErrorWords(code);
  // The number of the answer is saved and cleared together with these words, and shown beside them.
  return !helpHttpStatus(http) || error.code === 'simplefin_payment_required' ? error
    : {...error, meaning: error.meaning.replace(/\.$/, ` (HTTP ${http}).`)};
}
const savedHttpStatus = row => row.last_error_code === 'simplefin_payment_required' ? 402
  : helpHttpStatus(Number(/\(HTTP (\d{3})\)\.$/.exec(row.last_error_meaning || '')?.[1]));
const wordsWithoutNumber = row => (row.last_error_meaning || '').replace(/ \(HTTP \d{3}\)\.$/, '.');
function bankErrorWords(code) {
  if(code==='BANK_ACCESS_REFERENCE_UNREADABLE') return {code,meaning:'Needs reconnect. Saved bank access cannot be opened; history is kept.',action:REPLACE_UNREADABLE_ACTION};
  if (bankOwnerRecoveryRequired(code)) return {code, meaning:'Your bank needs you to sign in again.', action:'Sign in again to restore the bank connection.'};
  if (['RATE_LIMIT_EXCEEDED','simplefin_daily_request_limit','simplefin_rate_limited'].includes(code)) return {code, meaning:'Bank sync is rate-limited, retrying later.', action:'Wait for the next sync after the provider limit resets.'};
  if (code === 'simplefin_payment_required') return {code, meaning:SIMPLEFIN_PAYMENT_LINE, action:'Sign in at SimpleFIN and check your plan.'};
  if (code === 'BANK_SYNC_PARTIAL') return {code, meaning:'The bank returned incomplete activity; current coverage is not yet verified.', action:'Wait for the next sync; review the connection if the issue continues.'};
  return {code:'BANK_SYNC_FAILED', meaning:simpleFinGaveNoAnswer(code) ? SIMPLEFIN_NO_ANSWER : 'The bank could not be read on the last attempt.',
    action:'Wait for the next sync; review the connection if the issue continues.'};
}
/** The owner's day of the next try. A try that is already due comes today. */
function nextTryDay(due, now, timeZone) {
  const next = Math.max(Date.parse(due || ''), now), day = time => ownerLedgerDay(time, timeZone)?.day ?? new Date(time).toDateString();
  return Number.isFinite(next) && day(next) === day(now) ? 'today' : 'tomorrow';
}

export function bankAttemptStatement(env, tenantId, itemRef, stamp, cloud = false) {
  if (cloud) return env.DB.prepare(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_attempt_at,last_cloud_attempt_at) VALUES (?,?,?3,?3)
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      last_cloud_attempt_at=MAX(COALESCE(last_cloud_attempt_at,''),excluded.last_cloud_attempt_at)`).bind(tenantId,itemRef,stamp);
  return env.DB.prepare(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_attempt_at) VALUES (?,?,?)
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_attempt_at=excluded.last_attempt_at`)
    .bind(tenantId,itemRef,stamp);
}
export function bankSuccessStatement(env, tenantId, itemRef, stamp, through, proof, cloud = false) {
  if (cloud) return env.DB.prepare(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_successful_sync_at,data_through,last_cloud_success_at)
    SELECT ?1,?2,?3,?4,?3 WHERE EXISTS (${proof.sql})
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_successful_sync_at=excluded.last_successful_sync_at,
      data_through=excluded.data_through,last_error_code=NULL,last_error_meaning=NULL,
      last_cloud_success_at=excluded.last_cloud_success_at,
      last_cloud_error_code=CASE WHEN excluded.last_cloud_success_at>=last_cloud_attempt_at THEN NULL ELSE last_cloud_error_code END
    WHERE last_cloud_success_at IS NULL OR last_cloud_success_at<=excluded.last_cloud_success_at`)
    .bind(tenantId,itemRef,stamp,through,...proof.binds);
  return env.DB.prepare(`INSERT INTO bank_feed_health
    (tenant_id,item_ref,last_successful_sync_at,data_through) SELECT ?,?,?,? WHERE EXISTS (${proof.sql})
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_successful_sync_at=excluded.last_successful_sync_at,
      data_through=excluded.data_through,last_error_code=NULL,last_error_meaning=NULL`)
    .bind(tenantId,itemRef,stamp,through,...proof.binds);
}
export function bankErrorStatement(env, tenantId, itemRef, stamp, code, cloudProvider = null, http = null) {
  const error=bankSyncError(code,http);
  if (cloudProvider) return env.DB.prepare(`INSERT INTO bank_feed_health
    (tenant_id,item_ref,last_attempt_at,last_error_code,last_error_meaning,last_cloud_attempt_at,last_cloud_error_code) VALUES (?1,?2,?3,?4,?5,?3,?6)
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      last_error_code=excluded.last_error_code,last_error_meaning=excluded.last_error_meaning,
      last_cloud_attempt_at=excluded.last_cloud_attempt_at,last_cloud_error_code=excluded.last_cloud_error_code
    WHERE last_cloud_attempt_at IS NULL OR last_cloud_attempt_at<=excluded.last_cloud_attempt_at`)
    .bind(tenantId,itemRef,stamp,helpBankCode(error.code),error.meaning,cloudSyncStatus(cloudProvider,code ?? error.code,stamp,null).code);
  return env.DB.prepare(`INSERT INTO bank_feed_health
    (tenant_id,item_ref,last_attempt_at,last_error_code,last_error_meaning) VALUES (?,?,?,?,?)
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,
      last_error_code=excluded.last_error_code,last_error_meaning=excluded.last_error_meaning`)
    .bind(tenantId,itemRef,stamp,helpBankCode(code),error.meaning);
}

function bankHealthSql(includeRetained, environment, cloudStatus = false) {
  return `SELECT i.item_ref,i.status,i.connected_at,i.removed_at,h.item_ref AS health_item_ref,h.last_attempt_at,h.last_successful_sync_at,
    i.status_detail,i.last_error_at,i.institution_label,CASE WHEN c.item_ref IS NOT NULL THEN 'simplefin' ELSE 'plaid' END AS help_provider,
    h.data_through,COALESCE(h.last_webhook_at,(SELECT MAX(w.received_at) FROM plaid_webhook_events w
      WHERE w.tenant_id=i.tenant_id AND w.item_ref=i.item_ref)) AS last_webhook_at,
    CASE WHEN r.last_error_code='BANK_ACCESS_REFERENCE_UNREADABLE' THEN r.last_error_code ELSE h.last_error_code END AS last_error_code,
    h.last_error_meaning,r.state AS reconciliation_state,
    CASE WHEN r.reason='sync_failure' AND r.updated_at=h.last_attempt_at THEN r.last_error_code END AS sync_error_code,
    COALESCE(c.next_pull_at,NULLIF(MAX(COALESCE(r.due_at,''),COALESCE(r.provider_retry_not_before,'')),'')) AS next_due_at,
    CASE WHEN c.item_ref IS NOT NULL THEN 'pending' ELSE r.state END AS pending_state
    ${cloudStatus ? ',i.refresh_owner,c.item_ref IS NOT NULL AS is_simplefin,h.last_cloud_attempt_at,h.last_cloud_success_at,h.last_cloud_error_code' : ''}
    FROM bank_feed_items i LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
    LEFT JOIN plaid_reconciliation r ON r.tenant_id=i.tenant_id AND r.item_ref=i.item_ref
    LEFT JOIN simplefin_connections c ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
    WHERE i.tenant_id=? AND (i.removed_at IS NULL${includeRetained ? ` OR EXISTS (
      SELECT 1 FROM fin_accounts a WHERE a.tenant_id=i.tenant_id AND a.superseded_by_id IS NULL
        AND a.source_feed='bank-feed:'||i.item_ref)` : ''})
    ${environment ? 'AND '+moneyItemEnvironmentSql('i', environment) : ''} ORDER BY i.item_ref`;
}

export async function bankHealthRows(env, {read=null,includeRetained=false,cloudStatus=false}={}) {
  const tenantId=String(env.BANK_FEED_TENANT || 'primary');
  const load = async withCloudStatus => {
    const sql = bankHealthSql(includeRetained, null, withCloudStatus);
    return read ? read(sql, [tenantId]) : (await env.DB.prepare(sql).bind(tenantId).all()).results;
  };
  try {
    return await load(cloudStatus);
  } catch (error) {
    // Existing bank status is still readable while the cloud columns are being installed.
    if (!cloudStatus || !/no such column:\s*(?:\w+\.)?(?:refresh_owner|last_cloud_(?:attempt_at|success_at|error_code))\b/i.test(String(error?.message))) throw error;
    return load(false);
  }
}
export function bankConnectionHealth(row, now, timeZone) {
  const stamp = new Date(now).getTime();
  const success = Date.parse(row.last_successful_sync_at || '');
  const start = Number.isFinite(success) ? success : Date.parse(row.connected_at || '');
  // An upgrade leaves legacy SimpleFIN health unobserved until a verified pull.
  // The connection's age alone cannot prove that its bank feed stopped syncing.
  const observed = row.health_item_ref != null || Number.isFinite(success) || Boolean(row.last_attempt_at || row.last_error_code);
  const successOverdue = observed && (!Number.isFinite(start) || stamp-start>BANK_OVERDUE_SECONDS*1000);
  const due=Date.parse(row.next_due_at || '');
  const pendingOverdue=observed && ['pending','retryable'].includes(row.pending_state || row.reconciliation_state) &&
    Number.isFinite(due) && stamp-due>BANK_PENDING_OVERDUE_SECONDS*1000;
  const overdue=successOverdue || pendingOverdue;
  const login = ['reauth_required','permission_revoked'].includes(row.status) || bankOwnerRecoveryRequired(row.last_error_code);
  const unreadable=row.last_error_code==='BANK_ACCESS_REFERENCE_UNREADABLE';
  const payment=row.last_error_code==='simplefin_payment_required', http=savedHttpStatus(row), meaning=wordsWithoutNumber(row);
  const again=!unreadable && !login && row.last_error_code && meaning===SIMPLEFIN_NO_ANSWER ? row.try_again ?? nextTryDay(row.next_due_at,stamp,timeZone) : null;
  const action=unreadable ? `${REPLACE_UNREADABLE_ACTION} Saved history is kept.` : login ? 'Open Banks and choose Sign in again.' : payment ? bankSyncError(row.last_error_code).action : 'Wait for the next sync; review the connection if the issue continues.';
  const state=unreadable ? 'needs_reconnect' : login ? 'login_required' : overdue ? 'overdue' : row.last_error_code ? 'error' : !row.last_successful_sync_at ? 'waiting' : 'healthy';
  const line=[unreadable ? 'Needs reconnect. Saved bank access cannot be opened; history is kept.' : login ? 'Your bank needs you to sign in again.' : payment ? SIMPLEFIN_PAYMENT_LINE : successOverdue ? 'No successful bank sync for more than 48 hours.'
    : pendingOverdue ? `The bank sync due at ${row.next_due_at} is more than 12 hours late.`
    : again ? simpleFinNoAnswerLine(again)
    : meaning || (!row.last_successful_sync_at ? 'Waiting for the first complete bank sync.' : 'Bank connection is up to date.'),
    row.last_successful_sync_at ? `Last successful sync: ${row.last_successful_sync_at}.` : 'No successful sync recorded.',
    ...(state==='healthy' || (payment && !login) || (again && !overdue) ? [] : [action])].join(' ');
  return {state,overdue,pending_overdue:pendingOverdue,needs_sign_in:!unreadable && login,needs_reconnect:unreadable,next_due_at:row.next_due_at||null,
    pending_state:row.pending_state||row.reconciliation_state||null,last_attempt_at:row.last_attempt_at||null,last_successful_sync_at:row.last_successful_sync_at||null,
    data_through:row.data_through||null,last_webhook_at:row.last_webhook_at||null,
    last_error_code:row.last_error_code||null,...(http ? {last_http_status:http,http_line:simpleFinNumberLine(http)} : {}),
    ...(again ? {try_again:again} : {}),last_error_meaning:meaning||null,action,status_line:line};
}

export async function bankHealthMap(env, now) {
  const checks = await readBankBalanceChecks(env,{now:new Date(now).getTime(),includeConnectionRefs:true});
  return new Map((await bankHealthRows(env, { cloudStatus: true })).map(row=> {
    const health = bankConnectionHealth(row,now,env.BRAIN_TIMEZONE);
    const selected = checks.checks.filter(c => c.item_ref === row.item_ref);
    health.tie_out_text = checks.unavailable ? checks.coverage_text : selected.map(c => c.text).join(' ');
    health.tie_out_reason = selected.some(c => c.unresolved_gap || ['gap','pending_gap'].includes(c.state)) ? 'tie_out_gap' : null;
    if (health.tie_out_reason) {
      // How many balances differ, and which: compared again today, or still waiting for that comparison.
      const off = selected.filter(c => c.unresolved_gap || ['gap','pending_gap'].includes(c.state))
        .map(c => ({label:c.label,compared:['gap','pending_gap'].includes(c.state),pending:c.state === 'pending_gap',difference:c.last_difference ?? null}));
      health.balance_off = {compared:off.filter(c => c.compared).length,waiting:off.filter(c => !c.compared).length,accounts:off};
    }
    if (health.tie_out_text) health.status_line += ' ' + health.tie_out_text;
    const check = bankCloudStatus(row,now,env.BRAIN_TIMEZONE);
    return [row.item_ref, check ? { ...health, cloud_sync: check, cloud_sync_line: cloudSyncLine(check) } : health];
  }));
}

/** SimpleFIN did not answer the last try, or wants a payment first. A try that the timer did not make keeps only
 * its words and the number, and they tell which of the two codes it was. */
function unansweredCode(row) {
  if (row.last_error_code === 'simplefin_payment_required') return row.last_error_code;
  if (!row.last_error_code || wordsWithoutNumber(row) !== SIMPLEFIN_NO_ANSWER) return null;
  return savedHttpStatus(row) ? 'simplefin_pull_refused' : 'simplefin_pull_unavailable';
}

function bankCloudStatus(row, now, timeZone) {
  // The daily job on the owner's computer wakes the same read in the cloud. When it was the last one, it was the last update.
  const woken = row.is_simplefin && !(row.last_cloud_attempt_at >= row.last_attempt_at) ? unansweredCode(row) : null;
  if (!woken && !row.last_cloud_attempt_at && !row.last_cloud_success_at) return null;
  if (!row.is_simplefin && row.refresh_owner !== 'cloud') return null;
  // The owner's computer has read the bank since then, so that was not the last update.
  const answered = (simpleFinGaveNoAnswer(row.last_cloud_error_code) ||
    (row.is_simplefin && row.last_cloud_error_code === 'simplefin_payment_required')) &&
    row.last_successful_sync_at > row.last_cloud_attempt_at;
  return cloudSyncStatus(row.is_simplefin ? 'simplefin' : 'plaid', woken || (answered ? null : row.last_cloud_error_code),
    woken ? row.last_attempt_at : row.last_cloud_attempt_at, row.last_cloud_success_at,
    // The saved number belongs to the last attempt, whoever made it.
    woken || row.last_cloud_attempt_at === row.last_attempt_at ? savedHttpStatus(row) : undefined,
    nextTryDay(row.next_due_at, new Date(now).getTime(), timeZone));
}

export async function ownerBankCloudChecks(env, now = Date.now()) {
  const rows = await bankHealthRows(env,{cloudStatus:true});
  return rows.flatMap(row=>{
    const check = bankCloudStatus(row,now,env.BRAIN_TIMEZONE);
    return check ? [{label:row.institution_label || (check.provider==='simplefin' ? 'SimpleFIN bank' : 'Plaid bank'),
      check,line:cloudSyncLine(check)}] : [];
  });
}

/** Read stored operational evidence only; no credentials or provider request. */
export async function helpBankConnectionDiagnostics(env, now = Date.now(), { sealedHelp = false, cloud = false } = {}) {
  try {
    const rows = await bankHealthRows(env, { cloudStatus: cloud });
    if (!Array.isArray(rows)) return { state: "unknown", connections: null };
    const observed = value => {
      const stamp = verifiedMoneySyncInstant(value, now);
      return stamp === null ? null : new Date(stamp).toISOString();
    };
    const connections = rows.map(row => {
      const health = bankConnectionHealth(row, now, env.BRAIN_TIMEZONE);
      return { state: health.needs_reconnect ? "reconnect-required" : health.needs_sign_in ? "sign-in-required"
        : row.status !== "connected" || ["overdue", "error"].includes(health.state) ? "attention"
        : health.state === "waiting" ? "waiting" : health.state === "healthy" &&
          Number.isFinite(Date.parse(health.last_successful_sync_at)) && Date.parse(health.last_successful_sync_at) <= now ? "connected" : "unknown",
        // Older builds stored the specific code only in reconciliation.
        reason_code: helpBankCode(health.last_error_code === "BANK_SYNC_FAILED"
          ? row.sync_error_code ?? health.last_error_code : health.last_error_code),
        ...helpHttpFields(health.last_http_status),
        ...(sealedHelp ? {
          provider: row.help_provider,
          provider_error_code: providerHelpCode(row.help_provider, row.sync_error_code ?? health.last_error_code),
          provider_error_message: health.last_error_code && row.last_error_at === health.last_attempt_at
            ? providerHelpMessage(row.help_provider, row.status_detail) : undefined,
        } : {}),
        last_attempt_at: observed(health.last_attempt_at),
        last_good_run_at: observed(health.last_successful_sync_at) };
    });
    const state = !connections.length ? "not-connected" : ["reconnect-required", "sign-in-required", "attention", "waiting", "unknown"].find(state => connections.some(row => row.state === state)) ?? "connected";
    return { state, connections, ...(cloud ? { cloudConnections: rows.map(row => bankCloudStatus(row, now, env.BRAIN_TIMEZONE)).filter(Boolean) } : {}) };
  } catch { return { state: "unknown", connections: null }; }
}
export async function helpBankConnectionState(env, now = Date.now()) {
  return (await helpBankConnectionDiagnostics(env, now)).state;
}

/** Recompute even when no provider call is due, including Items awaiting login. */
export async function reconcileBankFeedHealth(env, now) {
  if (env.VECTOR_DRAIN_MODE==='paused-for-upgrade') return;
  const tenantId=String(env.BANK_FEED_TENANT||'primary');
  const rows=await bankHealthRows(env);
  if (!rows.length) return;
  for (const row of rows) {
    const health=bankConnectionHealth(row,now,env.BRAIN_TIMEZONE);
    const uid=`bank-feed-health:${row.item_ref}`;
    if (health.overdue || ['needs_reconnect','login_required','error'].includes(health.state)) {
      await env.DB.prepare(`INSERT INTO fin_exceptions
        (tenant_id,exception_uid,kind,issue,detail,first_seen,waiting_on,provenance,source_feed,basis_state,recorded_at)
        VALUES (?,?,'other',?,?,?,?,'derived',?,'confirmed',?)
        ON CONFLICT(tenant_id,exception_uid) DO UPDATE SET issue=excluded.issue,detail=excluded.detail,
          waiting_on=excluded.waiting_on,resolved_at=NULL,resolution=NULL,recorded_at=excluded.recorded_at`)
        .bind(tenantId,uid,health.state==='login_required' ? 'Bank sign-in required' : health.overdue ? 'Bank feed overdue' : 'Bank sync needs attention',
          health.status_line,String(now).slice(0,10),health.action,`bank-feed:${row.item_ref}`,now).run();
    } else if (health.state==='healthy') {
      await env.DB.prepare(`UPDATE fin_exceptions SET resolved_at=?,resolution='A complete current bank sync succeeded.',recorded_at=?
        WHERE tenant_id=? AND exception_uid=? AND resolved_at IS NULL`).bind(String(now).slice(0,10),now,tenantId,uid).run();
    }
  }
  // Slowest connection governs source freshness. A fast connection or a
  // document projection must never conceal another connection's missing days.
  const allSuccessful=rows.every(row=>row.last_successful_sync_at);
  const last=allSuccessful ? rows.map(row=>row.last_successful_sync_at).sort()[0] : null;
  const health=rows.map(row=>bankConnectionHealth(row,now,env.BRAIN_TIMEZONE));
  const problem=health.find(row=>row.state==='needs_reconnect') || health.find(row=>row.state==='login_required') || health.find(row=>row.overdue) || health.find(row=>row.state==='error');
  // A type review invalidates Plaid documents even on SimpleFIN-only installs.
  // Older health writes already nulled the reason but left indexing behind.
  // Do not acknowledge a document generation, touch a cursor or clear an error.
  const simpleOnly = env.BANK_FEED_PROVIDER==='simplefin' && allSuccessful && !problem &&
    rows.every(r=>r.help_provider==='simplefin' && r.status==='connected');
  await env.DB.prepare(`INSERT INTO sources (name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,stale_reason)
    VALUES ('bank_activity','bank_activity','ready',?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET expected_refresh_seconds=excluded.expected_refresh_seconds,
      status=CASE WHEN ?=1 AND sources.kind='bank_activity' AND sources.status='indexing'
        AND sources.sync_cursor IS NULL AND sources.last_complete_sweep_at IS NULL
        AND coalesce(sources.stale_reason,'bank activity refresh pending')='bank activity refresh pending'
        AND EXISTS (SELECT 1 FROM bank_activity_refresh_state WHERE id=1 AND generation>completed_generation)
        AND NOT EXISTS (SELECT 1 FROM sync_runs WHERE source='bank_activity' AND finished_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM bank_feed_items i WHERE NOT EXISTS
          (SELECT 1 FROM simplefin_connections c WHERE c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref))
        AND NOT EXISTS (SELECT 1 FROM documents WHERE source='bank_activity' AND deleted_at IS NULL)
        THEN 'ready' ELSE sources.status END,
      last_ingest_at=excluded.last_ingest_at,stale_reason=excluded.stale_reason`)
    .bind(now,last,BANK_SYNC_SECONDS,problem ? problem.status_line : null,simpleOnly ? 1 : 0).run();
  return {needs_attention:health.filter(row=>row.state!=='healthy').length};
}

// These are trusted, credential-free projections, never caller SQL authority.
export async function moneyBankFreshness(env, {read,periodEnd,now,scope=null,ownerDay}) {
  const tenantId=String(env.BANK_FEED_TENANT||'primary');
  const environment = moneyPlaidEnvironment(env);
  // Read both projections together so an empty Item inventory can still
  // disclose unresolved ledger sources from the same database snapshot.
  const evidence=await read(`WITH item_health AS (${bankHealthSql(true, environment)})
    SELECT h.*,NULL AS ledger_account FROM item_health h
    UNION ALL
    SELECT h.*,json_object('tenant_id',a.tenant_id,'account_slug',a.account_slug,'mask',a.mask,
      'label',a.label,'institution',a.institution,'source_feed',a.source_feed,'item_ref',p.item_ref,'answer',json(${bankAnswerSql})) AS ledger_account
    FROM fin_accounts a LEFT JOIN item_health h ON 0
    LEFT JOIN (${MONEY_FEED_ASSIGNMENTS_SQL}) p
      ON p.tenant_id=a.tenant_id AND ${DISCOVERED_LEDGER_REFERENCE_SQL}
      AND ${moneyLedgerScopeSql('plaid_account_entity_assignments', 'p', environment)}
    WHERE a.tenant_id=? AND a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
      AND (a.source_feed GLOB 'bank-feed:*'
        OR (a.source_feed IS NULL AND a.feed_mode='live' AND p.item_ref IS NOT NULL))`,[tenantId,tenantId]);
  const rows=[];
  const accounts=[], answers=new Map();
  for (const row of evidence) {
    if (row.ledger_account === null) rows.push(row);
    else {
      const { answer, ...account } = JSON.parse(row.ledger_account);
      accounts.push(account);
      if (answer) answers.set(account.account_slug,answer);
    }
  }
  // Posting predicates cannot exclude an account from a freshness warning.
  const accountFilters=Object.entries(scope?.filters || {}).filter(([field])=>['tenant_id','account_slug'].includes(field));
  const selected=accounts.filter(account=>(!scope?.accountSlugs || scope.accountSlugs.includes(account.account_slug)) &&
    accountFilters.every(([field,value])=>account[field]===value));
  const narrowed=Array.isArray(scope?.accountSlugs) || accountFilters.length>0;
  const label=account=>shownDigits(account.mask,account.label) ? `the account ending ${shownDigits(account.mask,account.label)}` : 'a selected bank-fed account';
  const gaps=[];
  for (const account of selected) {
    if (account.item_ref == null) gaps.push({
      reason:`Bank freshness is unknown for ${label(account)} because its bank feed assignment could not be verified.`,
      missing:'Verify the account assignment and confirm bank activity through the asked period.',
      histories: [{ account }],
    });
  }
  if (!periodEnd && rows.length) return {gaps:[...gaps,{reason:'The asked period and owner calendar could not be verified.',
    missing:'Provide period_end for the asked period or configure the owner time zone.'}],answers};
  const instant=new Date(now).getTime();
  for (const row of rows) {
    // The ledger's saved Item can identify a gap even when the account has
    // no verified assignment. This read contributes only negative evidence.
    const affected=selected.filter(account=>account.item_ref===row.item_ref ||
      account.source_feed===`bank-feed:${row.item_ref}`);
    if (narrowed && !affected.length) continue;
    const sync=verifiedMoneySyncInstant(row.last_successful_sync_at,instant);
    const observedDay=sync === null ? null : ownerDay?.(row.last_successful_sync_at);
    const historyAccounts = affected.length ? affected : row.institution_label ? [{ institution:row.institution_label, item_ref:row.item_ref }] : [];
    const connectionUnavailable = row.status !== 'connected' || Boolean(row.removed_at);
    if (!observedDay) {
      // Keep one existing scoring reason per connection, with identities for
      // the reply disclosure carried separately from the scoring evidence.
      gaps.push({reason:'The bank observation date in the owner calendar could not be verified.',
        missing:'A successful bank sync and a configured owner time zone.',
        histories: historyAccounts.map(account => ({ account, connection_unavailable: connectionUnavailable })) });
      continue;
    }
    // Provider window dates cannot prove the unobserved remainder of an owner day.
    const through=row.data_through ? [observedDay,row.data_through].sort()[0] : null;
    const unobservedTime=periodEnd>=observedDay && sync<instant;
    if (through && through>=periodEnd && !unobservedTime) continue;
    const health=bankConnectionHealth(row,now);
    for (const account of historyAccounts.length ? historyAccounts : [null]) {
      const name = affected.length ? label(account) : 'a connected bank';
      // Another bank on the same link did not answer. This one did, so its own rows are not late with it.
      const own = answers.get(account?.account_slug);
      const answered = own?.answered_at && verifiedMoneySyncInstant(own.answered_at,instant) !== null ? ownerDay?.(own.answered_at) : null;
      if (through && answered > through) {
        gaps.push({reason:`${name[0].toUpperCase()}${name.slice(1)} has its rows through ${answered}. The last complete check of its whole bank link was on ${through}.`,
          missing:'A complete check of the whole bank link. Another bank on this link does not answer.',
          histories:[{ account, data_through:answered, last_sync:answered, connection_unavailable:connectionUnavailable }] });
        continue;
      }
      gaps.push({reason:through
        ? `No bank data after ${through} for ${name}.${row.removed_at ? ' This bank connection is disconnected.' : ''}` : `No complete bank sync recorded for ${name}.`,
      missing:`Bank activity after the last successful observation at ${row.last_successful_sync_at} through ${periodEnd}${unobservedTime ? ` (asked as of ${new Date(now).toISOString()})` : ''}. ${row.removed_at ? 'Reconnect this bank to check later activity; saved history remains available.' : own?.sign_in ? `Sign in to ${own.bank} again at SimpleFIN.` : health.action}`,
      ...(account && { histories:[{ account, data_through:through, last_sync:observedDay, connection_unavailable:connectionUnavailable }] }) });
    }
  }
  return {gaps,answers};
}
