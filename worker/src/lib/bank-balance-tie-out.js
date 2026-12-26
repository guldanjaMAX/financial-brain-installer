import { effectiveAccountKindSql } from './fin-account-kinds.js';
import { currentMoneyLinksSql } from './feed-replaces-import.js';
import { openingEvidence, openingReviewGuard } from './simplefin-coverage-review.js';
import { simpleFinHistoryCoverageSql, proposedSimpleFinRepeat } from './simplefin-ledger.js';
import { moneyFromDecimal } from './financial-money.js';
import { moneyMinorText, namedDigits, ownerMoneyDay } from './money-format.js';
import { moneyItemEnvironmentSql, moneyPlaidEnvironment, moneyLedgerScopeSql } from './money-feed-assignment.js';
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { ownerLedgerDay } from './ledger-question.js';
import { capital } from './owner-status-words.js';

const MAX_ACCOUNTS = 1000, MAX_ROWS = 10000;
const exact = Number.isSafeInteger;
const instant = value => typeof value === 'string' && /Z$/.test(value) && Number.isFinite(Date.parse(value));
const tenant = env => String(env.BANK_FEED_TENANT || 'primary');
const gapState = state => state === 'gap' || state === 'pending_gap';
// An account with nothing saved has no comparison to finish. It never counts
// as a match, and it does not weaken an answer about the other accounts.
export const bankComparisonOpen = check => !['match','empty'].includes(check.state);
const identity = a => JSON.stringify([a.id,a.tenant_id,a.account_slug,a.entity_slug,a.external_ref,
  a.source_feed,a.currency,a.account_kind,a.balance_role]);
const inventorySql = environment => `SELECT p.tenant_id,p.item_ref,p.account_ref,p.provider_account_id,p.provider_source_id,p.connection_id,p.provider,
  a.id,a.account_slug,a.entity_slug,a.external_ref,a.source_feed,a.currency,a.account_kind,a.balance_role,a.mask,a.label,a.institution,p.provider_label,i.institution_label AS bank_label,
  ${effectiveAccountKindSql('a')} AS effective_kind,
  b.checked_at,b.as_of,b.identity_json,b.anchor_json,b.bank_position_minor,b.computed_position_minor,
  b.gap_minor,b.pending_net_minor,b.pending_count,b.ledger_fingerprint,b.unresolved_gap,b.state,
  (SELECT json_array(n.current_minor,n.provider_position_minor,n.currency,n.basis_state) FROM fin_balance_snapshots n
    WHERE n.tenant_id=a.tenant_id AND n.account_slug=a.account_slug AND ${moneyLedgerScopeSql('fin_balance_snapshots','n',environment)}
    ORDER BY n.as_of_date DESC,n.recorded_at DESC,n.id DESC LIMIT 1) AS newest_balance FROM (
    SELECT tenant_id,item_ref,account_ref,provider_account_id,provider_account_id AS provider_source_id,NULL AS connection_id,'plaid' AS provider,entity_slug,NULL AS provider_label FROM plaid_account_entity_assignments
    UNION ALL SELECT tenant_id,item_ref,account_ref,provider_account_id,source_account_id,connection_id,'simplefin',entity_slug,account_label FROM simplefin_account_assignments
  ) p JOIN bank_feed_items i ON i.tenant_id=p.tenant_id AND i.item_ref=p.item_ref AND i.removed_at IS NULL
  LEFT JOIN fin_accounts a ON a.tenant_id=p.tenant_id AND a.source_feed='bank-feed:'||p.item_ref
    AND (a.external_ref=p.account_ref OR (p.provider='plaid' AND a.external_ref=p.provider_account_id))
    AND a.entity_slug=p.entity_slug AND a.superseded_by_id IS NULL
  LEFT JOIN bank_balance_checks b ON b.tenant_id=p.tenant_id AND b.item_ref=p.item_ref AND b.account_ref=p.account_ref
  WHERE p.tenant_id=? AND ${moneyItemEnvironmentSql('i', environment)}
    AND (p.provider='simplefin')=EXISTS(SELECT 1 FROM simplefin_connections sc WHERE sc.tenant_id=p.tenant_id AND sc.item_ref=p.item_ref)
  ORDER BY p.item_ref,p.account_ref LIMIT ${MAX_ACCOUNTS + 1}`;

// No floating point rounding and no available-balance substitution. SimpleFIN
// reports signed positions; Plaid reports positive owed for liabilities.
export function bankPositionMinor(value, currency, negate = false) {
  try {
    const parsed = moneyFromDecimal(String(value), currency);
    if (parsed.precision !== 'exact') return null;
    const amount = Number(parsed.amount_minor) * (negate ? -1 : 1);
    return exact(amount) ? amount : null;
  } catch { return null; }
}

// Only an independent bank-history review of these exact rows can distinguish
// an opening-day listing from a real missing offset. Reuse the money reader's
// account, revision, revocation and transaction checks, including on readback.
async function reviewedHistory(read, account, from, through, proof) {
  if (account.provider !== 'simplefin' || account.connection_id == null || !through) return false;
  if (proof) return (await openingEvidence(read,account,from,through))?.proof === proof;
  // An old opening stored no row IDs. Do not reinterpret a withdrawal or
  // two identical signed amounts as a single newly listed payment.
  const rows = await read(`SELECT 1 AS reviewed FROM fin_accounts a JOIN fin_account_coverage c
    ON c.tenant_id=a.tenant_id AND c.account_slug=a.account_slug AND c.source_feed=a.source_feed
    WHERE a.tenant_id=? AND a.id=? AND a.external_ref=? AND a.source_feed=? AND a.superseded_by_id IS NULL
      AND a.basis_state='confirmed' AND c.superseded_by_id IS NULL AND c.basis_state='confirmed'
      AND c.coverage_status='complete' AND c.covered_from<=? AND c.covered_to>=?
      AND ${simpleFinHistoryCoverageSql()}
      AND NOT EXISTS (SELECT 1 FROM fin_transactions t
        WHERE t.tenant_id=a.tenant_id AND t.account_slug=a.account_slug AND t.posted_on=?
        GROUP BY t.amount_minor,t.direction
        HAVING COUNT(*)>1 OR COUNT(t.removed_at)>0 OR COUNT(t.superseded_by_id)>0)
    LIMIT 1`,
    [account.tenant_id,account.id,account.account_ref,account.source_feed,from,through,from]);
  return rows[0]?.reviewed === 1;
}

function openingExplains(anchor,snapshot,gap) {
  const day = anchor.asOf.slice(0,10);
  let net = 0n, count = 0;
  for (const r of snapshot.rows) if (r.posted_on === day) {
    net += BigInt(r.amount_minor) * (r.direction === 'inflow' ? 1n : -1n);
    count++;
  }
  return count > 0 && BigInt(anchor.posted) - net === BigInt(gap);
}

// Require the same signed gap on two cuts. The bank history review must
// cover the entire first cut. Later movement must reconcile on its own.
async function reviewedOpening(read, a, anchor, snapshot, asOf, gap, intervalGap) {
  const day = anchor.asOf.slice(0,10);
  if (intervalGap !== 0n || !a.unresolved_gap || gap !== a.gap_minor || snapshot.count ||
      !instant(a.as_of) || a.as_of.slice(0,10) <= day || Date.parse(a.as_of) >= Date.parse(asOf) ||
      !exact(a.bank_position_minor) || snapshot.balance?.as_of_date !== asOf.slice(0,10)) return null;
  const through = a.as_of.slice(0,10);
  const proof = anchor.pendingReview?.through === through ? anchor.pendingReview.proof : null;
  if (!openingExplains(anchor,snapshot,gap) || !await reviewedHistory(read,a,day,through,proof)) return null;
  // Freeze once. Recomputing this adjustment from a later listing could
  // silently absorb the loss or duplication of a previously reviewed row.
  return { adjustment:gap, through, ...(proof && {proof}) };
}

// A posting dated the opening day can be listed after the opening balance was
// read, although that balance already held it. The saved data cannot tell this
// from a missing entry of the same size or from a double, and a wrong answer
// of the owner would hide a real loss later. So the difference stays open.
const signed = r => r.direction === 'inflow' ? r.amount_minor : -r.amount_minor;
const net = rows => rows.reduce((sum,r) => sum + BigInt(signed(r)),0n);
const openingDay = (anchor,snapshot) => snapshot.rows.filter(r => !r.pending && r.posted_on === anchor.asOf.slice(0,10));
const pairs = rows => rows.map(r => [r.id,signed(r)]);
function lateListed(anchor, snapshot) {
  const rows = openingDay(anchor,snapshot);
  let known = anchor.openingRows;
  if (!known) {
    // An earlier version saved only their net. Row ids keep the order of arrival.
    // Two ways to reach that net leave open which rows were known.
    const counts = [...rows.keys(),rows.length].filter(n => net(rows.slice(0,n)) === BigInt(anchor.posted));
    if (counts.length !== 1) return [];
    known = pairs(rows.slice(0,counts[0]));
  }
  // A known row that changed or went away is a real question of its own.
  if (known.some(([id,amount]) => !rows.some(r => r.id === id && signed(r) === amount))) return [];
  const before = new Set(known.map(([id]) => id));
  return rows.filter(r => !before.has(r.id));
}
// The rows that alone make up the open difference, when nothing saved speaks
// against them. This is a likely reason and never a proof.
async function likelyLate(read, a, environment, timeZone, anchor, snapshot, gap) {
  const day = anchor.asOf.slice(0,10), rows = lateListed(anchor,snapshot);
  if (!rows.length || net(rows) !== -BigInt(gap)) return null;
  // On the owner's clock that day had not begun when the opening was read.
  if ((ownerLedgerDay(anchor.asOf,timeZone)?.day || day) < day) return null;
  const [against] = await read(`SELECT EXISTS(SELECT 1 FROM fin_balance_snapshots b WHERE tenant_id=?1 AND account_slug=?2 AND as_of_date=?3
      AND recorded_at>?4 AND COALESCE(provider_position_minor,CASE ?5 WHEN 'liability' THEN -current_minor ELSE current_minor END) IS NOT ?6
      AND ${moneyLedgerScopeSql('fin_balance_snapshots','b',environment)}) AS moved,
    EXISTS(SELECT 1 FROM fin_transactions t WHERE tenant_id=?1 AND account_slug=?2 AND posted_on=?3 AND pending=0
      AND (removed_at IS NOT NULL OR superseded_by_id IS NOT NULL)
      AND ${moneyLedgerScopeSql('fin_transactions','t',environment)}) AS withdrawn`,
    [a.tenant_id,a.account_slug,day,anchor.asOf,a.balance_role,anchor.position]);
  if (against.moved || against.withdrawn && !anchor.openingRows) return null;
  const near = await read(`SELECT id,amount_minor,direction FROM fin_transactions t
    WHERE tenant_id=? AND account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL AND pending=0
      AND posted_on BETWEEN date(?,'-5 days') AND date(?,'+5 days')
      AND ${moneyLedgerScopeSql('fin_transactions','t',environment)}`, [a.tenant_id,a.account_slug,day,day]);
  const all = openingDay(anchor,snapshot);
  return new Set(all.map(signed)).size !== all.length ||
    rows.some(l => near.some(r => r.id !== l.id && signed(r) === signed(l))) ? 'twice' : 'late';
}

const hex = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(text)))].map(n => n.toString(16).padStart(2,'0')).join('');
const mark = value => hex(JSON.stringify(value));

async function ledgerSnapshot(read, a, environment, asOf) {
  if (!a.id || !a.account_slug) return null;
  const opening = a.anchor_json ? JSON.parse(a.anchor_json) : null;
  // Earlier history is already contained in the independent opening position.
  // Loading it later must not masquerade as money moving after that opening.
  const fromDay = (opening?.identity === identity(a) ? opening.asOf : asOf)?.slice(0,10) || '0001-01-01';
  const rows = await read(`SELECT id,posted_on,amount_minor,direction,currency,pending,basis_state,recorded_at
    FROM fin_transactions t WHERE tenant_id=? AND account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL
      AND (t.posted_on>=? OR t.posted_on IS NULL OR t.pending=1)
      AND NOT (${proposedSimpleFinRepeat})
      AND ${moneyLedgerScopeSql('fin_transactions','t',environment)}
    ORDER BY id LIMIT ${MAX_ROWS + 1}`, [a.tenant_id,a.account_slug,fromDay]);
  if (rows.length > MAX_ROWS || rows.some(r => !exact(r.id) || !exact(r.amount_minor) || r.amount_minor < 0 ||
      r.currency !== a.currency || !['inflow','outflow'].includes(r.direction) || ![0,1].includes(r.pending) ||
      r.basis_state !== 'confirmed' || !/^\d{4}-\d{2}-\d{2}$/.test(r.posted_on || ''))) return null;
  let posted = 0n, pending = 0n, count = 0;
  for (const r of rows) {
    const n = BigInt(r.amount_minor) * (r.direction === 'inflow' ? 1n : -1n);
    if (r.pending) { pending += n; count++; } else posted += n;
  }
  if (!exact(Number(posted)) || !exact(Number(pending))) return null;
  const balances = await read(`SELECT id,as_of_date,current_minor,provider_position_minor,currency,basis_state,recorded_at
    FROM fin_balance_snapshots b WHERE tenant_id=? AND account_slug=? AND as_of_date<=?
      AND ${moneyLedgerScopeSql('fin_balance_snapshots','b',environment)}
    ORDER BY as_of_date DESC,recorded_at DESC,id DESC LIMIT 1`,[a.tenant_id,a.account_slug,asOf?.slice(0,10) || '9999-12-31']);
  const balance = balances[0] || null;
  // Each later bank check stamps the same balance and rows again. Hold only what
  // decides the comparison, so that a new time alone cannot end it: the rows, the
  // amounts, and whether that balance is of the compared day. The newest balance
  // is held too: another amount on a later day must end an older match.
  const { id, as_of_date, recorded_at, ...amounts } = balance || {};
  const fingerprint = await mark({ rows:rows.map(({recorded_at,...row}) => row), amounts,
    compared:as_of_date === asOf?.slice(0,10), newest:a.newest_balance });
  // Comparisons saved by an earlier version hold the stamps. They stay valid
  // until something is written again.
  const unchanged = async () => fingerprint === a.ledger_fingerprint ||
    a.newest_balance === JSON.stringify(Object.values(amounts)) && await mark({rows,balance}) === a.ledger_fingerprint;
  return { posted:Number(posted), pending:Number(pending), count, rows, balance, fingerprint, unchanged };
}
const dbReader = env => async (sql, binds = []) => (await env.DB.prepare(sql).bind(...binds).all()).results;
const hasPostings = async (read, a, environment) => (await read(`SELECT 1 AS saved FROM fin_transactions t
  WHERE tenant_id=? AND account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL
    AND ${moneyLedgerScopeSql('fin_transactions','t',environment)} LIMIT 1`, [a.tenant_id,a.account_slug])).length > 0;

// A loan feed can supply balances alone. Look before the opening too, and
// retain evidence of prior activity even if every row has gone. A hold that
// never posted is no history, and rows that the bank itself withdrew are
// compared like those of any other account.
async function loanHistory(read, a, environment, anchor, snapshot) {
  if (a.effective_kind !== 'loan' || !a.id || !snapshot) return null;
  if (snapshot.rows.some(r => !r.pending)) return 'active';
  const [row] = await read(`SELECT max(current AND NOT pending) AS posted,max(current) AS held,max(NOT pending) AS known FROM (
    SELECT t.removed_at IS NULL AND t.superseded_by_id IS NULL AS current,COALESCE(t.pending,0)=1 AS pending
    FROM fin_transactions t WHERE t.tenant_id=? AND t.account_slug=?
      AND ${moneyLedgerScopeSql('fin_transactions','t',environment)})`, [a.tenant_id,a.account_slug]);
  if (row.posted) return 'active';
  if (row.known) return 'withdrawn';
  if (anchor?.hadRows || anchor?.posted || anchor?.reviewedOpening) return 'lost';
  return row.held ? 'held' : 'empty';
}
// While nothing was posted, each balance level is a possible opening. A first
// payment can be listed after its balance, so the level before it counts too.
const MAX_LEVELS = 12;
async function earlierOpening(read, a, environment, anchor, asOf, position) {
  for (const [start,level] of [...(anchor.earlier || [])].reverse()) {
    const opening = {...anchor,asOf:start,position:level,posted:0,...(anchor.openingRows && {openingRows:[]})};
    const snapshot = await ledgerSnapshot(read,{...a,anchor_json:JSON.stringify(opening)},environment,asOf);
    if (snapshot && BigInt(level) + BigInt(snapshot.posted) === BigInt(position)) return {opening,snapshot};
  }
  return null;
}

// Installed owner only. A balance assertion alone cannot prove the history.
// Bind the answer to the exact question, listing and independent comparison.
// Save no owner text and never modify financial rows or general coverage.
export async function reviewBankOpening(env,args) {
  const blocked = {saved:false,blocked:true,note:'The opening review is unconfirmed. Check the latest bank history before trying again.'};
  if (args.kind !== 'bank_opening' || env.BANK_FEED_PROVIDER !== 'simplefin' || typeof args.dry_run !== 'boolean' ||
      typeof args.account_slug !== 'string' || !args.account_slug || args.account_slug.length > 64 ||
      Object.keys(args).some(k => !['kind','account_slug','dry_run','approve','statement'].includes(k))) return blocked;
  const read = dbReader(env), environment = moneyPlaidEnvironment(env);
  const inventory = await read(inventorySql(environment),[tenant(env)]);
  const accounts = inventory.filter(a => a.account_slug === args.account_slug);
  const a = accounts[0];
  if (inventory.length > MAX_ACCOUNTS || accounts.length !== 1 || a.provider !== 'simplefin' || a.connection_id == null ||
      a.state !== 'gap' || !a.unresolved_gap || a.identity_json !== identity(a) || !instant(a.as_of) ||
      !exact(a.gap_minor) || !a.gap_minor || inventory.filter(b => b.account_ref === a.account_ref).length !== 1) return blocked;
  const anchor = JSON.parse(a.anchor_json);
  if (anchor?.identity !== a.identity_json || anchor.reviewedOpening || !instant(anchor.asOf)) return blocked;
  const from = anchor.asOf.slice(0,10), through = a.as_of.slice(0,10);
  const snapshot = await ledgerSnapshot(read,a,environment,a.as_of);
  if (from >= through || !snapshot || snapshot.count || !await snapshot.unchanged() ||
      !openingExplains(anchor,snapshot,a.gap_minor)) return blocked;
  const evidence = await openingEvidence(read,a,from,through);
  if (!evidence) return blocked;
  const amount = n => a.currency+' '+moneyMinorText(n,a.currency);
  const postings = evidence.count === 1 ? '1 saved posting' : `${evidence.count} saved postings`;
  const question = `For ${accountLabel(a)}, the opening balance was ${amount(anchor.position)} on ${from}. ` +
    `Did it already include the ${amount(Math.abs(a.gap_minor))} net ${a.gap_minor > 0 ? 'debit' : 'credit'}, ` +
    `and have you checked the ${postings} against the full bank history from ${from} through ${through} with nothing missing or repeated?`;
  const plan = JSON.stringify([question,a.anchor_json,a.checked_at,a.ledger_fingerprint,a.gap_minor,evidence.proof,evidence.snapshot]);
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(plan));
  const plan_hash = [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2,'0')).join('');
  if (args.dry_run) return {saved:false,blocked:false,plan_hash,question,from,through,transaction_count:evidence.count};
  if (args.approve !== plan_hash || typeof args.statement !== 'string' || !/^that['’]s right[.!]?$/i.test(args.statement)) return blocked;
  const updated = JSON.stringify({...anchor,pendingReview:{through,proof:evidence.proof}});
  const result = await env.DB.batch([openingReviewGuard(env,evidence),
    env.DB.prepare(`UPDATE bank_balance_checks SET anchor_json=?
      WHERE tenant_id=? AND item_ref=? AND account_ref=? AND state='gap' AND unresolved_gap=1
        AND checked_at=? AND anchor_json=? AND ledger_fingerprint=? RETURNING anchor_json`)
      .bind(updated,a.tenant_id,a.item_ref,a.account_ref,a.checked_at,a.anchor_json,a.ledger_fingerprint)]);
  if (result[1]?.results?.[0]?.anchor_json !== updated) return blocked;
  return {saved:true,kind:args.kind,from,through,note:'I saved your opening review. The next complete bank update will check the difference again.'};
}

// Keep the UTC day prefix so an older Worker still sees today's budget as
// spent. Only an open Plaid gap can append up to two same-day reservations.
// Record the times before transport, even if storing a comparison later fails.
export async function bankGapRetry(env,itemRef,now) {
  const row = await env.DB.prepare(`SELECT MAX(b.checked_at) AS checked_at,
      MAX(b.state='provider_unavailable') AS unavailable, a.attempt_day, h.last_attempt_at
    FROM bank_balance_checks b LEFT JOIN bank_balance_check_attempts a
      ON a.tenant_id=b.tenant_id AND a.item_ref=b.item_ref
    LEFT JOIN bank_feed_health h ON h.tenant_id=b.tenant_id AND h.item_ref=b.item_ref
    WHERE b.tenant_id=? AND b.item_ref=? AND b.provider='plaid' AND b.unresolved_gap=1`)
    .bind(tenant(env),itemRef).first();
  if (!instant(row?.checked_at)) return null;
  const today = now.slice(0,10);
  const [day,...times] = (row.attempt_day || '').split('|');
  if (day > today || (day === today && (times.length >= 2 || row.unavailable || row.checked_at.slice(0,10) !== today))) return null;
  const last = times.at(-1);
  if (last && (!instant(last) || (day === today && last > row.checked_at))) return null;
  const delay = day === today && last ? 15 : 5;
  return { prior:day === today ? row.attempt_day : null, lastAttempt:row.last_attempt_at,
    dueAt:new Date(Date.parse(row.checked_at) + delay * 60_000).toISOString() };
}

export async function reserveBankBalanceCheck(env,itemRef,now,retry=null) {
  if (!instant(now)) return false;
  const day = now.slice(0,10);
  const prior = retry?.dueAt <= now ? retry.prior : null;
  const slot = prior ? prior + '|' + now : day;
  const result = await env.DB.prepare(`INSERT INTO bank_balance_check_attempts(tenant_id,item_ref,attempt_day)
    VALUES (?,?,?) ON CONFLICT(tenant_id,item_ref) DO UPDATE SET attempt_day=excluded.attempt_day
    WHERE bank_balance_check_attempts.attempt_day<? OR bank_balance_check_attempts.attempt_day=?
    RETURNING attempt_day`).bind(tenant(env),itemRef,slot,day,prior).first();
  return result?.attempt_day === slot;
}

// Net agreement settles the balance question only. The money readers
// assess transaction history independently from this arithmetic check.
export const bankComparisonUnresolved = check =>
  check.unresolved_gap || check.review_required || (check.state !== 'net_only' && bankComparisonOpen(check));

// Name only the accounts that differ. A generic warning reads as if every bank
// were in doubt. A check that did not finish keeps its own words.
export function bankComparisonReason(checks) {
  const open = checks.filter(bankComparisonUnresolved);
  if (!open.every(check => check.unresolved_gap || gapState(check.state))) return 'Bank balance comparisons remain unverified; see coverage.';
  return `${open.map(check => check.label).join(' and ')} ${open.length === 1 ? 'has' : 'each have'} an open bank difference.` +
    (open.length < checks.length ? ' The other bank accounts here are not part of it.' : '');
}

// Coverage retains each dated amount and missing check once; repeated per-account
// prose in internal confidence must not crowd a readable figure out of MCP.
export function moneyBankBalanceChecks(result) {
  const groups = new Map();
  for (const check of result.checks) {
    const label = check.label, detail = (check.owner_text || check.text).slice(label.length+2);
    if (!groups.has(detail)) groups.set(detail,[]);
    groups.get(detail).push(label);
  }
  return {...(result.reason ? {reason:result.reason} : {}), ...(result.unavailable ? {unavailable:true} : {}),
    coverage_text:(groups.size ? [...groups].map(([detail,labels]) => (labels.length>1 && labels.every(l => /^Account ending \d{4}$/.test(l))
      ? 'Accounts ending '+labels.map(l => l.slice('Account ending '.length)).join(', ') : labels.join('; '))+': '+detail).join('\n') : result.coverage_text) + (result.others_note ? '\n'+result.others_note : '')};
}

// Keep the last comparable position and signed difference together. A partial
// listing cannot replace them with a new balance, even if the amount looks right.
export async function markBankGapChecking(env,itemRef,now,state='ledger_unverified',accountRef=null) {
  await env.DB.prepare(`UPDATE bank_balance_checks SET state=?,checked_at=?
    WHERE tenant_id=? AND item_ref=? AND unresolved_gap=1 AND checked_at<?
      AND (? IS NULL OR account_ref=?)`)
    .bind(state,now,tenant(env),itemRef,now,accountRef,accountRef).run();
}

// Start a fresh interval at the last comparable bank position. Re-read the
// earlier rows too: a backfilled debit can close the old difference, whereas
// a balanced new interval alone must carry it forward, cent for cent.
function recheckedPosition(a,anchor,snapshot,current) {
  const opening = BigInt(anchor.position) - BigInt(anchor.posted);
  if (!a.unresolved_gap || !instant(a.as_of) || !exact(a.gap_minor) || !exact(a.bank_position_minor))
    return {original:opening + BigInt(snapshot.posted)};
  const cut = a.as_of.slice(0,10);
  let recent = 0n;
  for (const r of snapshot.rows) if (!r.pending && r.posted_on > cut)
    recent += BigInt(r.amount_minor) * (r.direction === 'inflow' ? 1n : -1n);
  const previous = BigInt(a.bank_position_minor);
  const remaining = previous - (opening + BigInt(snapshot.posted) - recent);
  const intervalGap = BigInt(current) - (previous + recent);
  return {original:BigInt(current) - (remaining + intervalGap), intervalGap};
}

/** Capture only a terminal current provider response. A prior bank position and
 * the exact posted ledger at that observation form a fixed opening checkpoint.
 * Never reset that checkpoint on a gap: the next daily pull must not hide it.
 * Backfill before the opening is excluded; net agreement cannot
 * certify gross history or detect equal and opposite omitted postings. */
export async function recordBankBalanceCheck(env, { itemRef, provider, balances = [], now, complete = true }) {
  const read = dbReader(env);
  const accounts = await read(inventorySql(moneyPlaidEnvironment(env)), [tenant(env)]);
  if (accounts.length > MAX_ACCOUNTS) throw Error('Bank balance account bound exceeded');
  const selected = accounts.filter(a => a.item_ref === itemRef && a.provider === provider);
  const counts = new Map();
  for (const a of selected) counts.set(a.account_ref,(counts.get(a.account_ref) || 0)+1);
  for (const a of selected) {
    const values = balances.filter(b => b.providerAccountId === a.provider_source_id &&
      (provider !== 'simplefin' || (b.connectionId ?? null) === a.connection_id));
    const b = values.length === 1 ? values[0] : null;
    let snapshot = await ledgerSnapshot(read,a,moneyPlaidEnvironment(env),b?.asOf);
    let state = counts.get(a.account_ref) > 1 ? 'ledger_unverified' : !a.id ? 'account_missing' : !b || !exact(b.positionMinor) || b.currency !== a.currency
      ? 'provider_unavailable' : !complete || !snapshot ? 'ledger_unverified' : 'opening_required';
    const asOf = b?.asOf || null;
    let anchor = a.anchor_json ? JSON.parse(a.anchor_json) : null;
    const boundIdentity = a.id ? identity(a) : null;
    if (anchor?.identity !== boundIdentity) anchor = null;
    const history = state === 'opening_required' && await loanHistory(read,a,moneyPlaidEnvironment(env),anchor,snapshot);
    let computed = null, gap = null;
    if (state === 'opening_required') {
      // Provider timestamps and the posted listing must describe the same cut.
      // A stale intraday balance with date-only postings cannot prove that cut.
      const unplaced = snapshot.rows.some(r => !r.pending && (r.posted_on > asOf?.slice(0,10) ||
        r.posted_on === asOf?.slice(0,10) && Date.parse(asOf) !== Date.parse(now)));
      if (!instant(asOf) || !instant(now) || Date.parse(asOf) > Date.parse(now) ||
          Date.parse(now)-Date.parse(asOf) > 86400000 || unplaced ||
          anchor && Date.parse(asOf) <= Date.parse(anchor.asOf) ||
          a.unresolved_gap && exact(a.gap_minor) && Date.parse(asOf) <= Date.parse(a.as_of)) state = 'time_unverified';
      // Until there is something to compare, the opening follows the balance.
      // An unmoved balance keeps its first day, so that a payment listed late
      // still counts. Never rebase an account that has shown activity.
      else if (!anchor || history === 'empty') {
        if (anchor?.position !== b.positionMinor) anchor = { identity:boundIdentity, position:b.positionMinor, posted:snapshot.posted, asOf,
          ...(provider === 'plaid' && { openingRows:pairs(snapshot.rows.filter(r => !r.pending)) }),
          ...(anchor && { earlier:[...(anchor.earlier || []),[anchor.asOf,anchor.position]].slice(-MAX_LEVELS) }) };
      } else {
        const {original,intervalGap} = recheckedPosition(a,anchor,snapshot,b.positionMinor);
        const placed = anchor.reviewedOpening;
        computed = Number(original + BigInt(placed?.adjustment || 0));
        gap = b.positionMinor - computed;
        let placement = null;
        const level = gap && anchor.earlier && await earlierOpening(read,a,moneyPlaidEnvironment(env),anchor,asOf,b.positionMinor);
        if (level) {
          anchor = level.opening;
          snapshot = level.snapshot;
          computed = b.positionMinor;
          gap = 0;
        } else if (placed && gap === 0 && !await reviewedHistory(read,a,anchor.asOf.slice(0,10),placed.through,placed.proof)) {
          // Losing the review cannot turn the original discrepancy green.
          computed = Number(original);
          gap = b.positionMinor - computed;
        } else if (!placed && provider === 'simplefin' && gap && exact(gap) && exact(computed)) {
          placement = await reviewedOpening(read,a,anchor,snapshot,asOf,gap,intervalGap);
          if (placement) {
            computed = Number(original + BigInt(placement.adjustment));
            gap = b.positionMinor - computed;
          }
        }
        // The public balance tool reads its latest saved observation. Net
        // agreement cannot certify a stale/wrong cached balance headline.
        const observed = snapshot.balance;
        if (gap === 0 && observed?.as_of_date === asOf.slice(0,10)) {
          const value = observed.provider_position_minor ?? (a.balance_role === 'liability' ? -observed.current_minor : observed.current_minor);
          if (!exact(observed.current_minor) || !exact(value) || observed.currency !== a.currency || observed.basis_state !== 'confirmed') {
            state = 'ledger_unverified';
          } else { computed = value; gap = b.positionMinor - computed; }
        }
        if (!exact(computed) || !exact(gap)) { computed = null; gap = null; state = 'ledger_unverified'; }
        else if (state !== 'ledger_unverified') state = gap === 0 ? 'match' : provider === 'plaid' && snapshot.count && gap === snapshot.pending ? 'pending_gap' : 'gap';
        if (state === 'match' || gapState(state)) delete anchor.pendingReview;
        if (state === 'match') delete anchor.earlier;
        if (state === 'match' && placement) anchor.reviewedOpening = placement;
        // Rows that agree with the bank are settled. They never explain a later difference.
        if (state === 'match' && provider === 'plaid') anchor.openingRows = pairs(openingDay(anchor,snapshot));
      }
    }
    if (anchor && ['active','withdrawn','lost'].includes(history)) anchor.hadRows = true;
    const lost = history === 'lost' && state === 'match';
    if (lost) { state = 'ledger_unverified'; computed = gap = null; }
    const empty = history === 'empty' && state === 'opening_required';
    if (!empty && a.unresolved_gap && !gapState(state) && state !== 'match') {
      await markBankGapChecking(env,itemRef,now,state === 'opening_required' ? 'ledger_unverified' : state,a.account_ref);
      continue;
    }
    await env.DB.prepare(`INSERT INTO bank_balance_checks
      (tenant_id,item_ref,account_ref,provider,checked_at,as_of,currency,account_slug,identity_json,anchor_json,
       bank_position_minor,computed_position_minor,gap_minor,pending_net_minor,pending_count,ledger_fingerprint,unresolved_gap,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,item_ref,account_ref) DO UPDATE SET checked_at=excluded.checked_at,as_of=excluded.as_of,
        currency=excluded.currency,account_slug=excluded.account_slug,identity_json=excluded.identity_json,
        anchor_json=excluded.anchor_json,bank_position_minor=excluded.bank_position_minor,
        computed_position_minor=excluded.computed_position_minor,gap_minor=excluded.gap_minor,
        pending_net_minor=excluded.pending_net_minor,pending_count=excluded.pending_count,
        ledger_fingerprint=excluded.ledger_fingerprint,state=excluded.state,
        unresolved_gap=CASE WHEN bank_balance_checks.identity_json=excluded.identity_json AND excluded.state<>'match' AND ?=0
          THEN MAX(bank_balance_checks.unresolved_gap,excluded.unresolved_gap) ELSE excluded.unresolved_gap END
      WHERE excluded.checked_at>bank_balance_checks.checked_at`)
      .bind(a.tenant_id,itemRef,a.account_ref,provider,now,asOf,b?.currency || a.currency || null,a.account_slug || null,
        boundIdentity,anchor ? JSON.stringify(anchor) : null,b?.positionMinor ?? null,computed,gap,
        snapshot?.pending ?? null,snapshot?.count ?? null,snapshot?.fingerprint ?? null,gapState(state) || lost ? 1 : 0,state,empty ? 1 : 0).run();
  }
  return { accounts:selected.length };
}

function accountLabel(row) {
  if (/^\d{4}$/.test(row.mask || '')) return `Account ending ${row.mask}${row.shared_mask ? ` (${row.label || row.account_slug})` : ''}`;
  const name = row.label || row.provider_label || 'Bank account';
  return `${name} (${row.institution || row.bank_label || 'bank not recorded'}${namedDigits(name) ? '' : '; last four not recorded'})`;
}
function balanceDifference(row, state) {
  return gapState(state) ? datedDifference(row) : null;
}
function datedDifference(row) {
  if (!/^[A-Z]{3}$/.test(row.currency) || !instant(row.as_of) || !row.gap_minor ||
      ![row.bank_position_minor, row.computed_position_minor, row.gap_minor].every(exact) ||
      row.bank_position_minor - row.computed_position_minor !== row.gap_minor) return null;
  const amount = n => (row.currency === 'USD' ? '$' : row.currency + ' ') + moneyMinorText(n, row.currency);
  return 'On ' + row.day(row.as_of) + ' the bank reported ' + amount(row.bank_position_minor) +
    ', ' + amount(Math.abs(row.gap_minor)) + (row.gap_minor < 0 ? ' less' : ' more') +
    ' than the expected balance of ' + amount(row.computed_position_minor) + '.';
}
// Group only alike amounts and dates. Neither provider descriptions nor
// references belong in the answer, and opposite observations must not net.
async function referenceNotice(read, a, environment) {
  const items = await read(`WITH mq_base_accounts AS (SELECT * FROM fin_accounts a
      WHERE a.tenant_id=?1 AND a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts','a',environment)}),
    links AS (${currentMoneyLinksSql}),
    files AS MATERIALIZED (
      SELECT t.posted_on,t.direction,t.currency,t.amount_minor,COUNT(*) AS file_count
      FROM links l JOIN fin_transactions t ON t.tenant_id=l.tenant_id AND t.account_slug=l.manual_account_slug
      WHERE l.live_account_slug=?2 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
        AND t.pending=0 AND t.amount_minor>0 AND ${moneyLedgerScopeSql('fin_transactions','t',environment)}
      GROUP BY t.posted_on,t.direction,t.currency,t.amount_minor
      HAVING NOT MAX(t.direction='outflow' AND t.provenance<>'feed' AND t.source_provider IS NULL
        AND coalesce(t.posted_on BETWEEN l.feed_replaces_import_from AND l.feed_replaces_import_through,0))
    ), overlaps AS MATERIALIZED (
      SELECT f.*,(SELECT COUNT(*) FROM fin_transactions t WHERE t.tenant_id=?1 AND t.account_slug=?2
        AND t.source_provider='simplefin' AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0
        AND t.posted_on=f.posted_on AND t.amount_minor=f.amount_minor AND t.currency=f.currency AND t.direction=f.direction
        AND NOT (${proposedSimpleFinRepeat}) AND ${moneyLedgerScopeSql('fin_transactions','t',environment)}) AS bank_count
      FROM files f
    )
    SELECT 'Bank' AS origin,txn_date AS day,amount_minor,currency,issue,1 AS copies FROM fin_exceptions
    WHERE tenant_id=?1 AND txn_account_slug=?2 AND source_feed=?3 AND resolved_at IS NULL
      AND exception_uid GLOB 'bank-reference:*'
    UNION ALL
    SELECT 'Bank',t.posted_on,t.amount_minor,t.currency,
      CASE t.direction WHEN 'inflow' THEN 'Check repeated deposit' ELSE 'Check repeated payment' END,1
    FROM fin_transactions t WHERE t.tenant_id=?1 AND t.account_slug=?2 AND t.source_feed=?3
      AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0 AND ${proposedSimpleFinRepeat}
    UNION ALL
    -- The readers retain the larger group, preferring the bank on ties.
    SELECT CASE WHEN file_count>bank_count THEN 'Bank' ELSE 'File' END,posted_on,amount_minor,currency,
      CASE direction WHEN 'inflow' THEN 'Check repeated deposit' ELSE 'Check repeated payment' END,
      min(file_count,bank_count) FROM overlaps WHERE bank_count>0
    ORDER BY day LIMIT ${MAX_ROWS+1}`, [a.tenant_id,a.account_slug,a.source_feed]);
  if (!items.length) return '';
  if (items.length > MAX_ROWS || items.some(r => !exact(r.amount_minor))) {
    return ' Possible repeats need review. Check your statement for the amounts.';
  }
  const groups = new Map();
  for (const row of items) {
    const label = row.origin + (row.issue === 'Check repeated deposit' ? ' deposits' : ' payments');
    const key = label + row.currency;
    const group = groups.get(key) || { label,currency:row.currency,amount:0n,first:row.day };
    group.amount += BigInt(row.amount_minor) * BigInt(row.copies);
    group.last = row.day;
    groups.set(key,group);
  }
  return ' Possible repeats held for review. ' + [...groups.values()].map(g =>
    `${g.label} totaling ${g.currency} ${moneyMinorText(g.amount,g.currency)} ` +
    (g.first === g.last ? `on ${g.first}.` : `from ${g.first} through ${g.last}.`)).join(' ') +
    ' Compare the references on your statement before adding these again.';
}

function describe(row, owner) {
  const date = instant(row.as_of) ? row.day(row.as_of) : 'an unavailable date';
  const money = n => `${row.currency} ${moneyMinorText(Math.abs(n),row.currency)}`;
  const label = accountLabel(row);
  if (row.state === 'empty') return `${label}: ${row.limited ? 'This connection shows no transactions for this account'
    : 'No transactions have come in through this bank link yet'}, so there is nothing to compare with the bank.`;
  let text = row.state === 'match' ? `Matches the bank as of ${date}.`
    : row.state === 'net_only' ? `The totals add up. The difference is ${money(0)} as of ${date}. I haven’t checked every entry against a statement yet.`
    : gapState(row.state) ? `Off by ${money(row.gap_minor)} as of ${date}.`
    : ({opening_required:'A saved opening bank observation is available; the next same-time daily comparison is missing.',
      account_missing:'This provider account is missing from the Brain ledger.',provider_unavailable:'The provider current balance is unavailable.',
      time_unverified:'The bank balance and posted ledger cannot be placed at the same time.',
      ledger_unverified:'The posted ledger comparison is unavailable or has changed since the bank check.',
      stale:'The daily bank comparison is out of date.', unchecked:'The daily bank comparison has not run.'})[row.state];
  if (row.unresolved_gap && !gapState(row.state)) {
    const prior = exact(row.gap_minor) && instant(row.as_of) && row.identity_json === identity(row)
      ? ` The last difference was ${money(row.gap_minor)} on ${date}.` : '';
    const checking = `Checking again after the next complete bank update.${prior} The current difference is unknown.`;
    if (owner) return `${label}: ${checking}`;
    text = checking + ' ' + text;
  }
  if (owner && gapState(row.state)) {
    const since = row.anchor_json && JSON.parse(row.anchor_json).asOf;
    const records = instant(since) ? `the records since ${row.day(since)}` : 'the saved records';
    if (row.state === 'pending_gap') text += ' Pending holds may explain the difference.';
    if (row.late === 'twice') text += ` An entry from ${since.slice(0,10)} could be stored twice, so I’m keeping this difference open.`;
    else if (row.late) text += ` Your bank listed exactly this amount for ${since.slice(0,10)} after I had read the opening balance, so that balance may already include it. A missing or repeated entry would look the same, so I’m keeping this open. Compare that day with your bank. This note can stay even when that day is right.`;
    return `${label}: ${text} I’ll recheck your bank balance against ${records} after the next complete update.`;
  }
  const difference = balanceDifference(row, row.state);
  if (!owner && difference) text += ' ' + difference;
  if (row.state === 'pending_gap') text += ' The gap equals the net pending holds; that may explain it, but does not prove a match.';
  text += row.provider === 'simplefin' ? ' Pending is not collected by this feed; its amount is unknown.'
    : ` Pending holds are excluded from the computed balance${exact(row.pending_net_minor) ? ` (${row.pending_count} holds, net ${row.currency} ${moneyMinorText(row.pending_net_minor,row.currency)})` : '; their amount is unknown'}.`;
  if (row.anchor_json) {
    const {asOf:opening, reviewedOpening} = JSON.parse(row.anchor_json);
    if (reviewedOpening && ['match','net_only'].includes(row.state)) {
      text += ` Based on your review, I counted the ${money(reviewedOpening.adjustment)} difference for ${row.day(opening)} as part of the opening balance.`;
    }
    if (row.state === 'net_only' && row.provider === 'simplefin') {
      return `${label}: ${text} Net change checked since ${row.day(opening)}.`;
    }
    text += owner
      ? ` Net change checked since ${row.day(opening)}. Matching net balances do not prove every deposit or payment was recorded.`
      : ` Net change checked since ${opening}; matching net balances do not prove complete income or spending history.`;
  }
  return `${label}: ${text}`;
}

// Accounts loaded from files are never compared, so these words are about linked ones.
const othersFineWords = all => all ? 'your other linked bank accounts are fine' : 'the other accounts that I could compare are fine';
// A bank that waits for a sign-in, whose last read failed, that is still loading,
// has no known account yet or is no longer connected leaves its accounts unchecked.
async function everyBankRead(read, env) {
  try {
    const [row] = await read(`SELECT EXISTS(SELECT 1 FROM bank_feed_items i
      LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
      LEFT JOIN bank_feed_backfill f ON f.tenant_id=i.tenant_id AND f.item_ref=i.item_ref
      WHERE i.tenant_id=? AND ${moneyItemEnvironmentSql('i',moneyPlaidEnvironment(env))} AND CASE WHEN i.removed_at IS NULL
        THEN i.status<>'connected' OR h.last_error_code IS NOT NULL OR f.state IN ('queued','running','failed') OR NOT EXISTS(
          SELECT 1 FROM plaid_account_entity_assignments p WHERE p.tenant_id=i.tenant_id AND p.item_ref=i.item_ref
          UNION ALL SELECT 1 FROM simplefin_account_assignments p WHERE p.tenant_id=i.tenant_id AND p.item_ref=i.item_ref)
        ELSE EXISTS(SELECT 1 FROM fin_accounts a WHERE a.tenant_id=i.tenant_id AND a.source_feed='bank-feed:'||i.item_ref
          AND a.superseded_by_id IS NULL AND a.feed_mode='live' AND a.status<>'closed') END) AS unread`,[tenant(env)]);
    return row?.unread === 0;
  } catch { return false; }
}

/** Read-only, scoped negative evidence. A failed diagnostic never blocks money. */
export async function readBankBalanceChecks(env, { read = dbReader(env), now = Date.now(), accountSlugs = null, filters = null, includeConnectionRefs = false, owner = false } = {}) {
  try {
    const rows = await read(inventorySql(moneyPlaidEnvironment(env)), [tenant(env)]);
    if (rows.length > MAX_ACCOUNTS) throw Error('Bank balance account bound exceeded');
    const checks = [], checkupLines = [];
    const masks = new Map();
    for (const a of rows) if (a.mask) { if (!masks.has(a.mask)) masks.set(a.mask,new Set()); masks.get(a.mask).add(a.account_ref); }
    const counts = new Map();
    for (const a of rows) counts.set(a.account_ref,(counts.get(a.account_ref) || 0)+1);
    for (const a of rows) {
      // The arithmetic stays on UTC days. Only the sentences say the owner's day.
      a.day = value => ownerMoneyDay(value,env.BRAIN_TIMEZONE)?.day ?? value.slice(0,10);
      if (accountSlugs && !accountSlugs.includes(a.account_slug)) continue;
      if (filters?.tenant_id && a.tenant_id !== filters.tenant_id || filters?.account_slug && a.account_slug !== filters.account_slug) continue;
      // Whole-book coverage includes unmapped provider accounts. An exact
      // account selection cannot attribute those accounts to the selected set.
      let state = counts.get(a.account_ref) > 1 ? 'ledger_unverified' : !a.id ? 'account_missing' : a.state || 'unchecked';
      if (a.state && a.id && counts.get(a.account_ref) === 1) {
        const snapshot = await ledgerSnapshot(read,a,moneyPlaidEnvironment(env),a.as_of);
        const anchor = a.anchor_json && JSON.parse(a.anchor_json);
        // Holds that equal the difference are the nearer reason. Name only one.
        if (state === 'gap' && a.provider === 'plaid' && snapshot && anchor?.identity === identity(a))
          a.late = await likelyLate(read,a,moneyPlaidEnvironment(env),env.BRAIN_TIMEZONE,anchor,snapshot,a.gap_minor);
        const history = anchor?.identity === identity(a) && a.identity_json === anchor.identity
          ? await loanHistory(read,a,moneyPlaidEnvironment(env),anchor,snapshot) : null;
        if (history === 'lost' && !gapState(state)) {
          state = 'ledger_unverified';
          a.unresolved_gap = 1;
          a.gap_minor = null;
        }
        else if (a.identity_json !== identity(a) || !snapshot || !await snapshot.unchanged()) state = 'ledger_unverified';
        else if (history === 'empty' && exact(a.bank_position_minor) &&
          ['opening_required','match','gap','pending_gap'].includes(state)) {
          // A saved gap from a balance-only feed predates this rule.
          state = 'empty';
          a.unresolved_gap = 0;
          a.limited = Boolean(env[CONNECTOR_READ_SCOPE]);
        }
        else if (state === 'match' && anchor?.reviewedOpening &&
          !await reviewedHistory(read,a,anchor.asOf.slice(0,10),anchor.reviewedOpening.through,anchor.reviewedOpening.proof)) state = 'ledger_unverified';
        else if (['match','opening_required'].includes(state) && (!instant(a.checked_at) || Date.parse(a.checked_at)>now || now-Date.parse(a.checked_at)>86400000 ||
          !instant(a.as_of) || now-Date.parse(a.as_of)>86400000)) state = gapState(a.state) ? a.state : 'stale';
        // Two equal bank balances around nothing saved prove nothing. Decided
        // while reading: the stored opening stays ready for the first posting.
        else if (state === 'match' && !snapshot.rows.length && !await hasPostings(read,a,moneyPlaidEnvironment(env))) {
          state = 'empty';
          a.limited = Boolean(env[CONNECTOR_READ_SCOPE]);
        }
      }
      const notice = a.provider === 'simplefin' && a.id && a.identity_json === identity(a)
        ? await referenceNotice(read,a,moneyPlaidEnvironment(env)) : '';
      // The stored state is the arithmetic checkpoint used by both bank
      // readers. Even two independent balances cannot distinguish a missing
      // payment and refund from no movement. Only certify the covered rows,
      // through this cut, while their independent comparison is still valid.
      if (state === 'match') {
        const anchor = a.anchor_json && JSON.parse(a.anchor_json);
        if (notice || a.unresolved_gap || a.gap_minor !== 0 || !exact(a.bank_position_minor) ||
            a.computed_position_minor !== a.bank_position_minor || anchor?.identity !== a.identity_json ||
            !instant(anchor.asOf) || !await reviewedHistory(read,a,anchor.asOf.slice(0,10),a.as_of.slice(0,10))) {
          state = 'net_only';
        }
      }
      a.shared_mask = (masks.get(a.mask)?.size || 0)>1;
      if (gapState(state) || a.unresolved_gap) {
        // An incomplete pull retains the last comparable pair. It is historical
        // evidence only, and must never follow a reassigned account.
        const anchor = a.anchor_json && JSON.parse(a.anchor_json);
        const same = a.id && counts.get(a.account_ref) === 1 && a.identity_json === identity(a) && anchor?.identity === a.identity_json;
        const difference = same && datedDifference(a);
        const oldCheck = !instant(a.checked_at) || now-Date.parse(a.checked_at)>86400000;
        const label = /^\d{4}$/.test(a.mask || '') && !a.shared_mask ? accountLabel(a)
          : 'Account #' + a.id + ' ' + String(a.label || a.provider_label || '').replace(/[^\p{L} .-]/gu,' ').trim().slice(0,48);
        checkupLines.push(difference && instant(anchor.asOf)
          ? `${label.trim()}. ${gapState(state) ? '' : 'The current difference is unknown. Last comparison only. '}${difference} ` +
            `Compare the opening balance and posted entries since ${a.day(anchor.asOf)} with your statement` +
            (oldCheck ? ` (last checked ${instant(a.checked_at) ? a.day(a.checked_at) : 'date unknown'})` : '') + '.'
          : 'A bank difference remains open. Check the account and its dated balances before comparing posted entries.');
      }
      checks.push({ label:accountLabel(a),tenant_id:a.tenant_id,...(includeConnectionRefs ? {item_ref:a.item_ref} : {}),account_slug:a.account_slug || null,state,
        ...(notice ? {review_required:true} : {}),
        ...(!owner && a.unresolved_gap ? {owner_text:describe({...a,state},true)+notice} : {}),
        ...(owner ? { difference:balanceDifference(a, state) } : {}),
        ...(includeConnectionRefs && (gapState(state) || a.unresolved_gap) ? { last_difference:a.identity_json === identity(a) ? datedDifference(a) : null } : {}),
        unresolved_gap:Boolean(a.unresolved_gap),as_of:a.as_of || null,gap_minor:gapState(state) ? a.gap_minor : null, text:describe({...a,state},owner)+notice });
    }
    // A narrow question can still require a withdrawal from another account.
    // Report only the missing check, never an out-of-scope account identity.
    const incomplete = rows.some(a => !a.id || counts.get(a.account_ref) > 1);
    // One account's difference is about that account. Say so once, and only when
    // every other linked account was read and has a finished check of its own.
    // It stays outside the checks: no account's own check depends on another one.
    const differs = checks.filter(c => gapState(c.state) || c.unresolved_gap), others = checks.filter(c => !differs.includes(c));
    const finished = differs.length > 0 && checks.length === rows.length && others.some(c => c.state !== 'empty') &&
      others.every(c => ['match','net_only','empty'].includes(c.state) && !c.review_required) &&
      await everyBankRead(read,env);
    // An account with nothing to compare was not checked, so it is not called fine.
    const othersFine = finished && others.every(c => c.state !== 'empty');
    const othersNote = finished && `Only ${differs.map(c => c.label).join(' and ')} ${differs.length === 1 ? 'differs' : 'differ'}. ` +
      capital(othersFineWords(othersFine)) + '.';
    if (othersNote) checkupLines[checkupLines.length-1] += ' ' + othersNote;
    return { checks, ...(incomplete && { inventory_incomplete:true }), checkup_lines:checkupLines, ...(othersNote && { others_note:othersNote, others_fine:othersFineWords(othersFine) }), reason:differs.length ? 'tie_out_gap' : null,
      coverage_text:[...checks.map(c => c.text), ...(othersNote ? [othersNote] : [])].join('\n') };
  } catch {
    return { checks:[], reason:null, unavailable:true,
      coverage_text:'The daily bank balance comparison could not be read; the missing balance check has unknown dollar impact.' };
  }
}

// Public health/help receive only a closed code, never account identity or dollars.
export async function bankBalanceCheckReason(env) {
  try {
    const gaps = await dbReader(env)(`SELECT b.item_ref,b.account_slug,${effectiveAccountKindSql('a')} AS kind
      FROM bank_balance_checks b
      LEFT JOIN fin_accounts a ON a.tenant_id=b.tenant_id AND a.account_slug=b.account_slug AND a.superseded_by_id IS NULL
      JOIN bank_feed_items i ON i.tenant_id=b.tenant_id AND i.item_ref=b.item_ref
      WHERE b.tenant_id=? AND i.removed_at IS NULL AND ${moneyItemEnvironmentSql('i',moneyPlaidEnvironment(env))}
        AND b.unresolved_gap=1 LIMIT ${MAX_ACCOUNTS+1}`, [tenant(env)]);
    if (!gaps.length) return null;
    // Before the next daily check, suppress only old gaps individually proved empty.
    if (gaps.length <= MAX_ACCOUNTS && gaps.every(g => g.kind === 'loan')) {
      const current = await readBankBalanceChecks(env, { accountSlugs:gaps.map(g => g.account_slug), includeConnectionRefs:true });
      if (!current.reason && gaps.every(g => current.checks.some(c => c.item_ref === g.item_ref &&
          c.account_slug === g.account_slug && c.state === 'empty'))) return null;
    }
    return 'tie_out_gap';
  } catch { return null; }
}

/** Public help cannot report verification from a zero difference alone. */
export async function helpBankTieOutStatus(env, {now = Date.now()} = {}) {
  if (await bankBalanceCheckReason(env) === 'tie_out_gap') return 'gap';
  const observed = await readBankBalanceChecks(env, {now});
  if (observed.reason === 'tie_out_gap') return 'gap';
  return !observed.unavailable &&
    observed.checks.some(row => row.state === 'match') && !observed.checks.some(row => bankComparisonOpen(row) || row.unresolved_gap) ? 'verified' : 'unavailable';
}
