// Explicit bank Help only. Nothing here schedules a read or certifies a balance.
// Keep provider labels and identifiers inside SQL and discard exact positions
// before returning to the owner-only collector.
import { FINANCIAL_CURRENCY_EXPONENTS } from './financial-money.js';
import { SIMPLEFIN_POSTED_HISTORY_REVISION as revision } from './bank-feed-profiles.js';
import { proposedSimpleFinRepeat } from './simplefin-ledger.js';
import { helpHttpFields } from './help-bank-codes.js';
import { healthCausesEnabled } from './health-causes.js';

import { recentBankFailures, HELP_SYNC_WINDOW_MS } from './help-sync-log.js';
import { HELP_MAX_DIAGNOSTICS_BYTES, BANK_CHECK_BANDS, BANK_LINK_STATES, BANK_LINK_SIGNS,
  BANK_ACCOUNT_SIGNS, BANK_DAILY_SIGNS, BANK_FAILURE_KINDS, bankDay, bankTime } from './help-intake-contract.js';

const eventCodes = new Map([
  ['402','payment'],['403','forbidden'],['act.','account_issue'],['act.failed','account_failed'],
  ['act.missingdata','missing_data'],['con.','connection_issue'],['con.auth','connection_auth'],
  ['gen.','general_issue'],['gen.api','api_issue'],['gen.auth','general_auth'],
  ['timeout','timeout'],['simplefin_pull_unavailable','transport'],['response_read_error','body'],
  ['simplefin_response_invalid','invalid_reply'],['simplefin_response_too_large','too_large'],
  ['simplefin_currency_unsupported','currency'],['simplefin_pending_response_unsupported','pending'],
  ['simplefin_account_identity_review_required','identity'],['simplefin_promotion_refused','promotion_refused'],
  ['simplefin_promotion_unverified','promotion_unverified'],['simplefin_window_superseded','superseded'],
  ['simplefin_login_required','login'],['simplefin_payment_required','payment'],['simplefin_rate_limited','rate'],
  ['simplefin_daily_request_limit','budget'],['simplefin_pull_refused','refused'],['BANK_SYNC_PARTIAL','partial'],
  ['BANK_ACCESS_REFERENCE_UNREADABLE','access_unreadable'],['BANK_ACCESS_WRAPPING_KEY_UNAVAILABLE','key_missing'],
  ['BANK_ACCESS_WRAPPING_KEY_INVALID','key_invalid'],['BANK_ACCESS_LEGACY_KEY_UNAVAILABLE','legacy_key'],
]);
const categories=[...new Set(eventCodes.values()),'other'];
const MAX_ACCOUNTS = 1000, MAX_LINKS = 64, DAY = 86400000;
const linkCodes = [
  'unbound_link','second_clock_late','second_clock_invalid','removed','key_missing','access_unreadable','login','payment','rate','budget','budget_spent','redirect',
  'refused','partial','capped','refreshing','reconnect','denied','blocked','link_error','waiting','bad_clock',
  'old_success','late_due','paused','handler_off','retry_wait','scheduled','recent_attempt','due_unseen',
  'attempted','pull_unverified','backfill','window_pending','gap_without_account','read_recorded',
];
const accountCodes = [
  'owner_required','mapping_missing','ambiguous','closed','non_live','no_ending','shared_ending',
  'listing_incomplete','window_hole','cache_conflict','earlier_window','coverage_partial','coverage_missing','file_link','reference_review',
  'gap','carried','opening_pattern','changed_rows','time_unverified','provider_unavailable','account_missing',
  'ledger_unverified','opening_required','unchecked','stored_match','old_check','unbound','invalid_gap',
  'opposite_figures','unusual_side','two_links',
];
const kinds = ['checking','savings','card','loan','line_of_credit','investment','retirement','merchant','point_of_sale','escrow','other'];
const bands = ['under10','10to100','100to1000','over1000'];
const ordinal = (v,max) => Number.isInteger(v) && v > 0 && v <= max ? v : null;
const codes = (list,allowed) => Array.isArray(list) ? allowed.filter(code=>list.includes(code)) : [];
function instant(value, max) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const time=Date.parse(value);
  if (!(time >= 0 && time <= max)) return null;
  const iso=new Date(time).toISOString();
  return value===iso || value===iso.replace('.000Z','Z') ? iso : null;
}
function day(value,now) {
  return typeof value==='string' && value.length===10 && instant(value+'T00:00:00Z',now) ? value : null;
}

// Apply the same positive list in the Worker and again before review.
// Ordinals are meaningful only within this single observation.
export function projectBankCheck(input,now) {
  if (!input) return undefined;
  if (!Array.isArray(input.links) || !Array.isArray(input.accounts)) return {unavailable:true};
  const links=input.links.slice(0,MAX_LINKS).map(row=>({
    codes:codes(row?.codes,linkCodes),due:instant(row?.due,now+31*DAY),...helpHttpFields(row?.http_status),
    attempt:instant(row?.attempt,now),success:instant(row?.success,now),
  }));
  const accounts=input.accounts.slice(0,MAX_ACCOUNTS).map(row=>({
    link:ordinal(row?.link,links.length),bank:ordinal(row?.bank,Math.min(input.accounts.length+1,MAX_ACCOUNTS)),
    kind:kinds.includes(row?.kind) ? row.kind : 'unknown',read:instant(row?.read,now),codes:codes(row?.codes,accountCodes),
    first:day(row?.first,now),last:day(row?.last,now),balance:day(row?.balance,now),asked:day(row?.asked,now),
    band:bands.includes(row?.band) ? row.band : null,
    direction:['higher','lower'].includes(row?.direction) ? row.direction : null,
    late:['y','n'].includes(row?.late) ? row.late : 'unknown',
    answer:['listed','not_seen'].includes(row?.answer) ? row.answer : 'unknown',
  }));
  const failure=input.last_failure;
  return {links,accounts,accounts_unavailable:input.accounts_unavailable===true,events:Array.isArray(input.events) ? codes(input.events,categories) : null,
    last_failure:categories.includes(failure?.code) && instant(failure.at,now)
      ? {code:failure.code,at:instant(failure.at,now),...helpHttpFields(failure.http_status)} : null,
    heartbeat:instant(input.heartbeat,now),
    truncated:input.truncated===true || input.links.length>MAX_LINKS || input.accounts.length>MAX_ACCOUNTS};
}

const linkSql = `SELECT i.item_ref,i.removed_at,i.status,i.connected_at,i.last_synced_at,
    h.item_ref AS health_item_ref,h.last_attempt_at,h.last_successful_sync_at,h.last_error_meaning,
    CASE WHEN p.last_error_code='BANK_ACCESS_REFERENCE_UNREADABLE' THEN p.last_error_code ELSE h.last_error_code END AS last_error_code,
    p.state AS second_clock,p.due_at,p.provider_retry_not_before,c.item_ref IS NULL AS unbound_link,
    c.next_pull_at,c.request_day,c.requests_today,c.last_pull_partial,c.last_errlist_json,
    c.backfill_next<=c.backfill_end AS backfill,
    EXISTS(SELECT 1 FROM simplefin_sync_windows w WHERE w.tenant_id=i.tenant_id AND w.item_ref=i.item_ref
      AND (w.state<>'promoted' OR w.revision<>w.staging_revision OR w.errlist_json<>'[]'
        OR substr(w.revision,1,${revision.length})<>'${revision}')) AS unfinished,
    EXISTS(SELECT 1 FROM bank_balance_checks b WHERE b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
      AND b.unresolved_gap=1 AND NOT EXISTS (SELECT 1 FROM simplefin_account_assignments s
        WHERE s.tenant_id=b.tenant_id AND s.item_ref=b.item_ref AND s.account_ref=b.account_ref)) AS orphan
  FROM bank_feed_items i LEFT JOIN simplefin_connections c USING(tenant_id,item_ref)
  LEFT JOIN bank_feed_health h USING(tenant_id,item_ref)
  LEFT JOIN plaid_reconciliation p USING(tenant_id,item_ref)
  WHERE i.tenant_id=? AND i.environment='production'
    AND (c.item_ref IS NOT NULL OR EXISTS (SELECT 1 FROM simplefin_account_assignments a
      WHERE a.tenant_id=i.tenant_id AND a.item_ref=i.item_ref))
  ORDER BY i.removed_at IS NOT NULL,i.item_ref LIMIT ${MAX_LINKS+1}`;

const held = fn => `(SELECT ${fn}(t.posted_on) FROM fin_transactions t WHERE t.tenant_id=f.tenant_id
  AND t.account_slug IN (f.account_slug,l.manual_account_slug) AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0)`;
// Correlate by tenant, item AND account. A repeated institution name or mask
// cannot bind a ledger, and an unassigned discovery still needs a row.
const accountSql = `WITH help_bank_accounts AS (
  SELECT s.item_ref,s.account_ref,s.last_seen_at,h.last_successful_sync_at,h.last_attempt_at,
    CASE WHEN length(s.institution_label)>0 THEN dense_rank() OVER (ORDER BY s.institution_label) END AS bank,
    e.entity_slug IS NULL AS needs_owner,f.id,f.account_kind,f.balance_role,f.status,f.feed_mode,f.currency,
    count(*) OVER (PARTITION BY s.item_ref,s.account_ref) AS bindings,
    CASE WHEN f.mask GLOB '[0-9][0-9][0-9][0-9]' THEN count(*) OVER (PARTITION BY f.mask) ELSE 0 END AS endings,
    c.coverage_status,l.manual_account_slug IS NOT NULL AS file_link,
    ${held('min')} AS first_day,${held('max')} AS last_day,
    b.state,b.unresolved_gap,b.as_of,b.checked_at,b.gap_minor,b.bank_position_minor,b.computed_position_minor,
    b.identity_json=json_array(f.id,f.tenant_id,f.account_slug,f.entity_slug,f.external_ref,
      f.source_feed,f.currency,f.account_kind,f.balance_role) AND b.currency=f.currency AND b.account_slug=f.account_slug AS bound,
    EXISTS(SELECT 1 FROM simplefin_account_windows r WHERE r.tenant_id=s.tenant_id AND r.item_ref=s.item_ref
      AND r.account_ref=s.account_ref AND r.complete=0) AS incomplete,
    EXISTS(SELECT 1 FROM proved r WHERE r.item_ref=s.item_ref AND r.account_ref=s.account_ref
      AND r.window_start>date(r.prior_end,'+1 day')) AS hole,
    EXISTS(SELECT 1 FROM fin_balance_snapshots v WHERE v.tenant_id=f.tenant_id AND v.account_slug=f.account_slug
      AND v.as_of_date=date(b.as_of) AND v.currency=f.currency AND v.basis_state='confirmed' AND v.source_feed=f.source_feed
      AND coalesce(v.provider_position_minor,CASE WHEN f.balance_role='liability' THEN -v.current_minor ELSE v.current_minor END)
        <>b.bank_position_minor) AS cache_conflict,
    (SELECT min(r.window_start) FROM proved r WHERE r.item_ref=s.item_ref AND r.account_ref=s.account_ref) AS earliest,
    EXISTS(SELECT 1 FROM proved r WHERE r.item_ref=s.item_ref AND r.account_ref=s.account_ref
      AND EXISTS(SELECT 1 FROM fin_transactions t WHERE t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug
        AND t.source_feed=f.source_feed AND t.source_provider='simplefin' AND t.pending=0 AND t.basis_state='confirmed'
        AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.posted_on BETWEEN r.window_start AND r.window_end
        AND t.posted_on>=date(i.connected_at) AND t.recorded_at<=?2)) AS comparable,
    EXISTS(SELECT 1 FROM fin_transactions t WHERE t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug
      AND t.source_feed=f.source_feed AND t.source_provider='simplefin' AND t.pending=0
      AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.basis_state='confirmed'
      AND t.posted_on>=date(i.connected_at) AND date(t.recorded_at)>date(t.posted_on,'+2 days') AND t.recorded_at<=?2
      AND EXISTS(SELECT 1 FROM proved r WHERE r.item_ref=s.item_ref AND r.account_ref=s.account_ref
        AND t.posted_on BETWEEN r.window_start AND r.window_end AND r.recorded_at<t.recorded_at)) AS late,
    EXISTS(SELECT 1 FROM fin_transactions t WHERE t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug
      AND t.posted_on>=date(json_extract(b.anchor_json,'$.asOf')) AND (t.removed_at IS NOT NULL OR t.superseded_by_id IS NOT NULL)) AS changed,
    EXISTS(SELECT 1 FROM fin_exceptions x WHERE x.tenant_id=f.tenant_id AND x.txn_account_slug=f.account_slug
      AND x.source_feed=f.source_feed AND x.exception_uid GLOB 'bank-reference:*' AND x.resolved_at IS NULL)
      OR EXISTS(SELECT 1 FROM simplefin_transaction_lineage x WHERE x.tenant_id=s.tenant_id AND x.item_ref=s.item_ref
        AND x.account_ref=s.account_ref AND x.reviewed_at IS NULL AND x.revoked_at IS NULL) AS review,
    CASE WHEN b.state='gap' THEN json_extract(b.anchor_json,'$.posted')-b.gap_minor=(
      SELECT sum(CASE WHEN t.direction='inflow' THEN t.amount_minor ELSE -t.amount_minor END)
      FROM fin_transactions t WHERE t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug
        AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0 AND t.currency=f.currency
        AND t.basis_state='confirmed' AND t.posted_on=date(json_extract(b.anchor_json,'$.asOf'))
        AND NOT (${proposedSimpleFinRepeat})) END AS opening_pattern
  FROM simplefin_account_assignments s JOIN simplefin_connections sc USING(tenant_id,item_ref)
  JOIN bank_feed_items i ON i.tenant_id=s.tenant_id AND i.item_ref=s.item_ref AND i.removed_at IS NULL
  LEFT JOIN bank_feed_health h ON h.tenant_id=s.tenant_id AND h.item_ref=s.item_ref
  LEFT JOIN fin_entities e ON e.tenant_id=s.tenant_id AND e.entity_slug=s.entity_slug
    AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
  LEFT JOIN fin_accounts f ON f.tenant_id=s.tenant_id AND f.external_ref=s.account_ref AND f.entity_slug=s.entity_slug
    AND f.source_feed='bank-feed:'||s.item_ref AND f.superseded_by_id IS NULL
  LEFT JOIN fin_account_coverage c ON c.tenant_id=f.tenant_id AND c.account_slug=f.account_slug AND c.superseded_by_id IS NULL
  LEFT JOIN fin_account_links l ON l.tenant_id=f.tenant_id AND l.live_account_slug=f.account_slug AND l.unlinked_at IS NULL
  LEFT JOIN bank_balance_checks b ON b.tenant_id=s.tenant_id AND b.item_ref=s.item_ref AND b.account_ref=s.account_ref AND b.provider='simplefin'
  WHERE s.tenant_id=?1 AND i.environment='production'
), proved AS MATERIALIZED (
  SELECT r.item_ref,r.account_ref,r.window_start,r.window_end,r.recorded_at,
    max(r.window_end) OVER (PARTITION BY r.item_ref,r.account_ref ORDER BY r.window_start,r.window_end
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end FROM simplefin_account_windows r
  JOIN simplefin_sync_windows w USING(tenant_id,item_ref,window_start,window_end,revision)
  WHERE r.tenant_id=?1 AND r.complete=1 AND w.state='promoted' AND w.revision=w.staging_revision
    AND w.errlist_json='[]' AND substr(w.revision,1,${revision.length})='${revision}' AND r.recorded_at<=?2
) SELECT * FROM help_bank_accounts GROUP BY item_ref,account_ref ORDER BY item_ref,account_ref LIMIT ${MAX_ACCOUNTS+1}`;

const issues = new Map([
  ['The response was capped.','capped'],['Requested date range exceeds recommended range of 45 days. The response was capped.','capped'],
  ['The institution is refreshing. Try again later.','refreshing'],['Reconnect the credit institution to resume updates.','reconnect'],
  ['Access denied','denied'],['Too many requests','rate'],
]);
function link(row,now,config,health) {
  if (row.removed_at) return {codes:['removed']};
  if (row.unbound_link) return {codes:['unbound_link']};
  const flags=[], code=row.last_error_code;
  if (['pending','running','retryable'].includes(row.second_clock)) {
    const times=[row.due_at];
    if (row.provider_retry_not_before!==null) times.push(row.provider_retry_not_before);
    if (times.some(v=>!instant(v,Infinity))) flags.push('second_clock_invalid');
    else if (now-Math.max(...times.map(v=>Date.parse(v)))>12*3600000) flags.push('second_clock_late');
  }
  const success=instant(row.last_successful_sync_at,now), attempt=instant(row.last_attempt_at,now);
  const due=instant(row.next_pull_at,now+31*DAY);
  const http=helpHttpFields(health.last_http_status);
  if (!config.key) flags.push('key_missing');
  if (!config.handler) flags.push('handler_off');
  if (config.paused) flags.push('paused');
  if (health.needs_reconnect) flags.push('access_unreadable');
  else if (health.needs_sign_in) flags.push('login');
  else if (code==='simplefin_payment_required') flags.push('payment');
  else if (code==='simplefin_rate_limited') flags.push('rate');
  else if (code==='simplefin_daily_request_limit') flags.push('budget');
  else if (http.http_redirect) flags.push('redirect');
  else if (http.http_status>=300) flags.push('refused');
  else if (code==='BANK_SYNC_PARTIAL') flags.push('partial');
  else if (code || row.status!=='connected') flags.push('link_error');
  if (row.request_day>=new Date(now).toISOString().slice(0,10) && row.requests_today>=24) flags.push('budget_spent');
  if (row.last_pull_partial) {
    flags.push('partial');
    try {
      for (const issue of JSON.parse(row.last_errlist_json).slice(0,32))
        if (issue?.kind!=='advisory') flags.push(issues.get(issue?.text ?? issue) ?? 'blocked');
    } catch { flags.push('blocked'); }
  }
  if (!row.last_successful_sync_at) flags.push('waiting');
  if (!due || (row.last_successful_sync_at && !success) || (row.last_attempt_at && !attempt)) flags.push('bad_clock');
  if (health.overdue) flags.push('old_success');
  if (due && now-Date.parse(due)>12*3600000) flags.push('late_due');
  if (!health.needs_sign_in && due && Date.parse(due)<=now) flags.push(attempt && attempt>=due ? 'attempted' : 'due_unseen');
  else if (!health.needs_sign_in && due) flags.push(code ? 'retry_wait' : 'scheduled');
  if (attempt && now-Date.parse(attempt)<15*60000) flags.push('recent_attempt');
  if (instant(row.last_synced_at,now) > (success || '')) flags.push('pull_unverified');
  if (success && attempt===success && !code) flags.push('read_recorded');
  if (row.backfill) flags.push('backfill');
  if (row.unfinished) flags.push('window_pending');
  if (row.orphan) flags.push('gap_without_account');
  return {codes:flags,due,attempt,success,...http};
}

function account(row,index,now) {
  // Each finding stays with its own row, so two rows on one link can be told
  // apart. A link-wide refusal still cannot say what the bank last answered
  // for one of them.
  const flags=[];
  const seen=instant(row.last_seen_at,now), attempt=instant(row.last_attempt_at,now);
  const success=instant(row.last_successful_sync_at,now);
  const answer=seen && attempt && seen===attempt ? 'listed'
    : seen && success && seen<success && (!attempt || attempt<=success) ? 'not_seen' : 'unknown';
  const result={link:index,bank:row.bank,read:seen,answer,codes:flags};
  if (row.needs_owner) flags.push('owner_required');
  if (row.hole) flags.push('window_hole');
  if (row.incomplete) flags.push('listing_incomplete');
  if (!row.id || row.bindings!==1) {
    flags.push(row.id ? 'ambiguous' : 'mapping_missing');
    return result;
  }
  result.kind=row.account_kind;
  result.first=row.first_day;
  result.last=row.last_day;
  result.asked=row.earliest;
  result.late=row.late ? 'y' : row.comparable ? 'n' : 'unknown';
  if (row.status==='closed') flags.push('closed');
  if (row.feed_mode!=='live' || row.status==='never_connected') flags.push('non_live');
  if (!row.endings) flags.push('no_ending');
  if (row.endings>1) flags.push('shared_ending');
  if (row.earliest && row.earliest<row.first_day) flags.push('earlier_window');
  if (row.coverage_status!=='complete') flags.push(row.coverage_status ? 'coverage_partial' : 'coverage_missing');
  if (row.file_link) flags.push('file_link');
  if (row.review) flags.push('reference_review');
  if (!row.state) { flags.push('unchecked'); return result; }
  if (!row.bound) { flags.push('unbound'); return result; }
  const balance=instant(row.as_of,now), checked=instant(row.checked_at,now);
  result.balance=balance?.slice(0,10);
  if (!checked || !balance || now-Date.parse(checked)>DAY || now-Date.parse(balance)>DAY) flags.push('old_check');
  if (row.cache_conflict) flags.push('cache_conflict');
  if (row.changed) flags.push('changed_rows');
  flags.push(row.state==='match' ? 'stored_match' : row.state);
  if (!row.unresolved_gap) return result;
  if (row.state!=='gap') flags.push('carried');
  const gap=row.gap_minor;
  if (!balance || !gap || ![gap,row.bank_position_minor,row.computed_position_minor].every(Number.isSafeInteger)
    || row.bank_position_minor-row.computed_position_minor!==gap || !Object.hasOwn(FINANCIAL_CURRENCY_EXPONENTS,row.currency)) {
    flags.push('invalid_gap');
    return result;
  }
  if (row.opening_pattern) flags.push('opening_pattern');
  // A wrong type or sign shows as the same figure on the other side, or as a
  // bank figure on the side this type does not normally have.
  if (row.computed_position_minor!==0 && row.bank_position_minor===-row.computed_position_minor) flags.push('opposite_figures');
  if ((row.balance_role==='asset' && row.bank_position_minor<0) || (row.balance_role==='liability' && row.bank_position_minor>0)) flags.push('unusual_side');
  const unit=10**FINANCIAL_CURRENCY_EXPONENTS[row.currency], value=Math.abs(gap);
  result.band=bands[value<10*unit ? 0 : value<100*unit ? 1 : value<=1000*unit ? 2 : 3];
  result.direction=gap>0 ? 'higher' : 'lower';
  return result;
}

export async function readBankCheck(env,now) {
  const tenant=String(env.BANK_FEED_TENANT || 'primary');
  const {results:items}=await env.DB.prepare(linkSql).bind(tenant).all();
  if (!items.length && env.BANK_FEED_PROVIDER!=='simplefin') return undefined;
  const {bankConnectionHealth}=await import('./bank-feed-health.js');
  const {bankAccessWrappingKeyConfigured,bankFeedEnabled}=await import('./bank-feed.js');
  const config={key:bankAccessWrappingKeyConfigured(env),handler:env.BANK_FEED_PROVIDER==='simplefin' && bankFeedEnabled(env),
    paused:env.VECTOR_DRAIN_MODE==='paused-for-upgrade'};
  const links=items.map(row=>link(row,now,config,bankConnectionHealth(row,now,env.BRAIN_TIMEZONE)));
  let rows;
  try { rows=(await env.DB.prepare(accountSql).bind(tenant,new Date(now).toISOString()).all()).results; }
  catch { /* Preserve independent link and scheduler evidence on older schemas. */ }
  const accounts=(rows ?? []).map(row=>account(row,items.findIndex(item=>item.item_ref===row.item_ref)+1,now));
  // One bank reached through two live links can count the same money twice.
  for (const row of accounts) {
    if (row.bank && accounts.some(other=>other.bank===row.bank && other.link!==row.link)) row.codes.push('two_links');
  }
  const pulse=healthCausesEnabled(env) ? await env.DB.prepare(`SELECT at FROM source_events
    WHERE source_name='health:daily:v1' AND event='health_daily_v1' ORDER BY at DESC,id DESC LIMIT 1`).first().catch(()=>null) : null;
  const failures=await recentBankFailures(env.DB,tenant,now-HELP_SYNC_WINDOW_MS,now).catch(()=>null);
  const recent=failures?.filter(row=>row.provider==='simplefin');
  const events=recent?.map(row=>eventCodes.get(row.code) ?? 'other');
  const last_failure=recent?.length ? {...recent[0],code:events[0]} : null;
  return projectBankCheck({links,accounts,accounts_unavailable:!rows,events,last_failure,heartbeat:pulse?.at},now);
}

// From here on only words. The lists and the checks for every line are in the
// shared intake contract, so the website accepts exactly what is written here.
const linkStates = [['removed','removed'],['unbound_link','not tied to the bank service'],['key_missing','storage key missing'],
  ['access_unreadable','needs reconnect'],['login','sign-in expired'],['reconnect','bank asks to reconnect'],
  ['payment','payment asked'],['rate','too many requests'],['budget','too many requests'],['redirect','refused'],
  ['refused','refused'],['denied','bank denied the read'],['partial','partial read'],['link_error','other error'],
  ['waiting','no first read yet'],['old_success','overdue']];
const linkSigns = {key_missing:'storage key missing',access_unreadable:'saved bank access cannot be opened',login:'sign-in expired',
  reconnect:'bank asks to reconnect',payment:'payment asked',rate:'too many requests',refused:'refused',denied:'bank denied the read',
  partial:'partial read',link_error:'other error',waiting:'no first read yet',second_clock_late:'second schedule is late',second_clock_invalid:'second schedule has a bad time',
  budget:'daily request limit reached',budget_spent:'daily requests used up',redirect:'bank service sent us elsewhere',
  capped:'reply was capped',refreshing:'bank is refreshing',blocked:'bank reported a problem',bad_clock:'a saved time is bad',
  old_success:'no good read for over two days',late_due:'next read is overdue',paused:'paused for an update',
  handler_off:'bank reads are switched off',retry_wait:'waiting to retry',scheduled:'next read is scheduled',
  recent_attempt:'tried just now',due_unseen:'due but not tried',attempted:'tried after it was due',
  pull_unverified:'a newer read is not confirmed',backfill:'older history still loading',
  window_pending:'a history read is unfinished',gap_without_account:'a difference has no record',read_recorded:'last read was good'};
const accountSigns = {gap:'difference open',carried:'difference carried from an earlier check',invalid_gap:'difference does not add up',
  opening_pattern:'difference equals first-day postings',opposite_figures:'figures are equal but opposite',
  unusual_side:'bank figure is on the unusual side for this type',earlier_window:'bank gave no older history',
  window_hole:'missing days between reads',listing_incomplete:'a read is incomplete',coverage_partial:'history review partial',
  coverage_missing:'history not reviewed',reference_review:'possible repeats to review',file_link:'also has an uploaded file',
  changed_rows:'bank changed or removed postings',two_links:'same bank on another link',shared_ending:'ending shared with another',
  cache_conflict:'two bank figures for one day',owner_required:'needs an owner picked',mapping_missing:'no ledger record',
  ambiguous:'two ledger records',closed:'marked closed',non_live:'feed not live',no_ending:'no ending on file',
  time_unverified:'bank figure date unusable',provider_unavailable:'no bank figure',account_missing:'ledger record missing',
  ledger_unverified:'ledger not verified',opening_required:'needs an opening figure',unchecked:'never compared',
  unbound:'check belongs to an older record',old_check:'last check is old',stored_match:'matched at last check'};
const dailySigns = {task_unknown:'task not seen',trigger_off:'trigger switched off',node_missing:'node missing',
  runner_missing:'runner missing',plan_unready:'plan not ready',definition_changed:'task definition changed',
  exit_error:'task ended with an error',recovery_pending:'a saved update step is pending',
  update_finishing:'waited for an update to finish',no_source_check:'no source check',clock_rewind:'clock moved back',
  slot_already_checked:'slot already checked',slot_retry_cooldown:'cooling down before a retry',
  lock_pid_reused:'another run held the lock',running:'still running',complete_run:'last run complete',
  failed_run:'last run failed',partial_run:'last run partial',owner_review:'last run waits for the owner',
  deferred:'last run deferred',result_unknown:'last result unknown',bank_network:'bank step could not reach the network',
  bank_access:'bank step needs access',bank_rate:'bank step was rate limited',bank_unavailable:'bank step found the service down',
  bank_invalid:'bank step got a bad reply',bank_issue:'bank step had another issue',
  heartbeat_unknown:'no report reached the Brain',older_heartbeat:'last report is older than the last run'};
// In the order of the shared list, each word once.
const words = (list,allowed) => allowed.filter(word=>list.includes(word)).join(', ') || 'none';
// The first state of the shared list that one of the link's findings names.
const linkState = row => row ? BANK_LINK_STATES.find(state=>linkStates.some(([code,name])=>name===state && row.codes.includes(code)))
  ?? BANK_LINK_STATES[0] : 'unknown';
const http = row => row.http_status ? ` with HTTP ${row.http_status}` : '';

const deferrals = ['daily_update_finishing','daily_no_source_check','daily_clock_rewind',
  'daily_slot_already_checked','daily_slot_retry_cooldown','daily_lock_pid_reused'];
function dailyLine(d,now) {
  const p=d.daily_proof ?? {}, result=d.daily_last_result;
  const flags=[];
  if (p.present!==false && p.present!==true) flags.push('task_unknown');
  if (p.present===true) {
    if (p.trigger===false) flags.push('trigger_off');
    if (p.node===false) flags.push('node_missing');
    if (p.runner===false) flags.push('runner_missing');
    if (p.plan===false) flags.push('plan_unready');
    if (p.definition===false || p.reason==='definition_obsolete') flags.push('definition_changed');
  }
  const slot=instant(p.slot,now), start=instant(p.last_run_at,now);
  const state=p.present===false ? 'task missing' : p.present===true && p.enabled===false ? 'task switched off'
    : !slot || p.present!==true ? 'start unknown' : p.fired===false ? 'did not start at the last slot'
    : !start ? 'start unknown' : start<slot ? 'did not start at the last slot' : 'started at the last slot';
  if (Number.isInteger(p.exit_code) && p.exit_code!==0) flags.push('exit_error');
  if (p.transaction && p.transaction!=='none') flags.push('recovery_pending');
  if (result==='deferred' && deferrals.includes(p.reason)) flags.push(p.reason.slice(6));
  else flags.push(new Map([['running','running'],['complete','complete_run'],['failed','failed_run'],
    ['partial','partial_run'],['waiting_for_owner','owner_review'],['deferred','deferred']]).get(result) ?? 'result_unknown');
  const bankIssue=Array.isArray(p.issues) && p.issues.find(row=>row?.source==='bank_activity');
  if (bankIssue) flags.push(new Map([['NETWORK_UNREACHABLE','bank_network'],['AUTH_REQUIRED','bank_access'],
    ['AUTH_DENIED','bank_access'],['AUTH_EXPIRED','bank_access'],['RATE_LIMITED','bank_rate'],
    ['REMOTE_UNAVAILABLE','bank_unavailable'],['EXTRACTION_FAILED','bank_invalid']]).get(bankIssue.issue_code) ?? 'bank_issue');
  const pulse=instant(d.bank_check?.heartbeat,now), local=instant(d.daily_last_run_at,now);
  if (!pulse) flags.push('heartbeat_unknown');
  else if (local && pulse<local) flags.push('older_heartbeat');
  return `Bank daily job: ${state}. Slot ${bankTime(slot)}. Task started ${bankTime(start)}.`+
    ` Last local run ${bankTime(local)}. Last report ${bankTime(pulse)}. Signs: ${words(flags.map(flag=>dailySigns[flag]),BANK_DAILY_SIGNS)}.`;
}

function accountLine(row,i,links) {
  const own=links[row.link-1];
  const signs=row.codes.map(code=>accountSigns[code]);
  if (own?.codes.includes('backfill')) signs.push('older history still loading');
  const band=BANK_CHECK_BANDS[bands.indexOf(row.band)];
  return `Bank check ${i+1}: ${row.kind.replaceAll('_',' ')} at bank ${row.bank ?? 'unknown'} on link ${row.link ?? 'unknown'}.`+
    ` Link state: ${linkState(own)}. Last seen ${bankDay(row.read?.slice(0,10))}. Asked from ${bankDay(row.asked)}.`+
    ` Has days ${bankDay(row.first)} to ${bankDay(row.last)}. Bank figure dated ${bankDay(row.balance)}.`+
    ` Difference: ${band && row.direction ? `bank ${row.direction} by ${band}` : 'none sized'}.`+
    ` Late postings: ${{y:'yes',n:'no'}[row.late] ?? 'unknown'}. In last bank reply: ${{listed:'yes',not_seen:'no'}[row.answer] ?? 'unknown'}.`+
    ` Signs: ${words(signs,BANK_ACCOUNT_SIGNS)}.`;
}

// Only generated ASCII lines, one per thing checked, for the details of the
// ordinary help note. A Brain without a bank link adds nothing. `budget` is
// the room in bytes; rows that do not fit are counted on the count line.
export function formatBankHelp(d={},now,budget=HELP_MAX_DIAGNOSTICS_BYTES-1500) {
  const check=projectBankCheck(d?.bank_check,now);
  if (!check?.links?.length) return {diagnostics:''};
  const {links,accounts,events}=check;
  const head=[dailyLine(d ?? {},now)];
  for (const [i,row] of links.entries()) {
    const state=linkState(row);
    head.push(`Bank link ${i+1}: ${state}${http(row)}. Tried ${bankTime(row.attempt)}. Last good read ${bankTime(row.success)}.`+
      ` Next due ${bankTime(row.due)}. Signs: ${words(row.codes.map(code=>linkSigns[code]).filter(word=>word!==state),BANK_LINK_SIGNS)}.`);
  }
  const last=check.last_failure, kind=code=>code.replaceAll('_',' ');
  head.push(!events ? 'Bank failures: unknown.' : !last ? 'Bank failures: none recorded in two weeks.'
    : `Bank failures: last on ${bankTime(last.at)}, ${kind(last.code)}${http(last)}. Kinds in two weeks: ${words(events.map(kind),BANK_FAILURE_KINDS)}.`);
  // Number first. A row keeps its number even when a long list is cut, and
  // rows with a sized difference go first.
  const lines=accounts.map((row,i)=>({row,i})).sort((a,b)=>Number(!!b.row.band)-Number(!!a.row.band))
    .map(({row,i})=>accountLine(row,i,links));
  const rows=[];
  let bytes=head.join('\n').length+80, cut=check.truncated;
  if (bytes>budget) return {diagnostics:''};
  for (const line of lines) {
    bytes+=line.length+1;
    if (bytes>budget) { cut=true; break; }
    rows.push(line);
  }
  const found=check.accounts_unavailable ? 'unknown' : accounts.length;
  return {diagnostics:[`Bank check count: ${found} found; ${rows.length} listed; cut: ${cut ? 'yes' : 'no'}`,...head,...rows].join('\n')};
}
