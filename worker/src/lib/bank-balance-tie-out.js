import { currentMoneyLinksSql } from './feed-replaces-import.js';
import { openingEvidence, openingReviewGuard } from './simplefin-coverage-review.js';
import { simpleFinHistoryCoverageSql, proposedSimpleFinRepeat } from './simplefin-ledger.js';
import { moneyFromDecimal } from './financial-money.js';
import { moneyMinorText, namedDigits } from './money-format.js';
import { moneyItemEnvironmentSql, moneyPlaidEnvironment, moneyLedgerScopeSql } from './money-feed-assignment.js';
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';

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
  b.checked_at,b.as_of,b.identity_json,b.anchor_json,b.bank_position_minor,b.computed_position_minor,
  b.gap_minor,b.pending_net_minor,b.pending_count,b.ledger_fingerprint,b.unresolved_gap,b.state FROM (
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
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({rows,balance})));
  return { posted:Number(posted), pending:Number(pending), count, rows, balance,
    fingerprint:[...new Uint8Array(digest)].map(n => n.toString(16).padStart(2,'0')).join('') };
}
const dbReader = env => async (sql, binds = []) => (await env.DB.prepare(sql).bind(...binds).all()).results;
const hasPostings = async (read, a, environment) => (await read(`SELECT 1 AS saved FROM fin_transactions t
  WHERE tenant_id=? AND account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL
    AND ${moneyLedgerScopeSql('fin_transactions','t',environment)} LIMIT 1`, [a.tenant_id,a.account_slug])).length > 0;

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
  if (from >= through || !snapshot || snapshot.count || snapshot.fingerprint !== a.ledger_fingerprint ||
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
    coverage_text:groups.size ? [...groups].map(([detail,labels]) => (labels.length>1 && labels.every(l => /^Account ending \d{4}$/.test(l))
      ? 'Accounts ending '+labels.map(l => l.slice('Account ending '.length)).join(', ') : labels.join('; '))+': '+detail).join('\n') : result.coverage_text};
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
    const snapshot = await ledgerSnapshot(read,a,moneyPlaidEnvironment(env),b?.asOf);
    let state = counts.get(a.account_ref) > 1 ? 'ledger_unverified' : !a.id ? 'account_missing' : !b || !exact(b.positionMinor) || b.currency !== a.currency
      ? 'provider_unavailable' : !complete || !snapshot ? 'ledger_unverified' : 'opening_required';
    const asOf = b?.asOf || null;
    let anchor = a.anchor_json ? JSON.parse(a.anchor_json) : null;
    const boundIdentity = a.id ? identity(a) : null;
    if (anchor?.identity !== boundIdentity) anchor = null;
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
      else if (!anchor) anchor = { identity:boundIdentity, position:b.positionMinor, posted:snapshot.posted, asOf };
      else {
        const {original,intervalGap} = recheckedPosition(a,anchor,snapshot,b.positionMinor);
        const placed = anchor.reviewedOpening;
        computed = Number(original + BigInt(placed?.adjustment || 0));
        gap = b.positionMinor - computed;
        let placement = null;
        if (placed && gap === 0 && !await reviewedHistory(read,a,anchor.asOf.slice(0,10),placed.through,placed.proof)) {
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
        if (state === 'match' && placement) anchor.reviewedOpening = placement;
      }
    }
    if (a.unresolved_gap && !gapState(state) && state !== 'match') {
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
        unresolved_gap=CASE WHEN bank_balance_checks.identity_json=excluded.identity_json AND excluded.state<>'match'
          THEN MAX(bank_balance_checks.unresolved_gap,excluded.unresolved_gap) ELSE excluded.unresolved_gap END
      WHERE excluded.checked_at>bank_balance_checks.checked_at`)
      .bind(a.tenant_id,itemRef,a.account_ref,provider,now,asOf,b?.currency || a.currency || null,a.account_slug || null,
        boundIdentity,anchor ? JSON.stringify(anchor) : null,b?.positionMinor ?? null,computed,gap,
        snapshot?.pending ?? null,snapshot?.count ?? null,snapshot?.fingerprint ?? null,gapState(state) ? 1 : 0,state).run();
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
  return 'On ' + row.as_of.slice(0, 10) + ' the bank reported ' + amount(row.bank_position_minor) +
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
  const date = instant(row.as_of) ? row.as_of.slice(0,10) : 'an unavailable date';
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
    const records = instant(since) ? `the records since ${since.slice(0,10)}` : 'the saved records';
    if (row.state === 'pending_gap') text += ' Pending holds may explain the difference.';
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
      text += ` Based on your review, I counted the ${money(reviewedOpening.adjustment)} difference for ${opening.slice(0,10)} as part of the opening balance.`;
    }
    if (row.state === 'net_only' && row.provider === 'simplefin') {
      return `${label}: ${text} Net change checked since ${opening.slice(0,10)}.`;
    }
    text += owner
      ? ` Net change checked since ${opening.slice(0,10)}. Matching net balances do not prove every deposit or payment was recorded.`
      : ` Net change checked since ${opening}; matching net balances do not prove complete income or spending history.`;
  }
  return `${label}: ${text}`;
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
      if (accountSlugs && !accountSlugs.includes(a.account_slug)) continue;
      if (filters?.tenant_id && a.tenant_id !== filters.tenant_id || filters?.account_slug && a.account_slug !== filters.account_slug) continue;
      // Whole-book coverage includes unmapped provider accounts. An exact
      // account selection cannot attribute those accounts to the selected set.
      let state = counts.get(a.account_ref) > 1 ? 'ledger_unverified' : !a.id ? 'account_missing' : a.state || 'unchecked';
      if (a.state && a.id && counts.get(a.account_ref) === 1) {
        const snapshot = await ledgerSnapshot(read,a,moneyPlaidEnvironment(env),a.as_of);
        const anchor = a.anchor_json && JSON.parse(a.anchor_json);
        if (a.identity_json !== identity(a) || !snapshot || snapshot.fingerprint !== a.ledger_fingerprint) state = 'ledger_unverified';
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
            `Compare the opening balance and posted entries since ${anchor.asOf.slice(0,10)} with your statement` +
            (oldCheck ? ` (last checked ${a.checked_at?.slice(0,10) || 'date unknown'})` : '') + '.'
          : 'A bank difference remains open. Check the account and its dated balances before comparing posted entries.');
      }
      checks.push({ label:accountLabel(a),tenant_id:a.tenant_id,...(includeConnectionRefs ? {item_ref:a.item_ref} : {}),account_slug:a.account_slug || null,state,
        ...(notice ? {review_required:true} : {}),
        ...(!owner && a.unresolved_gap ? {owner_text:describe({...a,state},true)+notice} : {}),
        ...(owner ? { difference:balanceDifference(a, state) } : {}),
        unresolved_gap:Boolean(a.unresolved_gap),as_of:a.as_of || null,gap_minor:gapState(state) ? a.gap_minor : null, text:describe({...a,state},owner)+notice });
    }
    return { checks, checkup_lines:checkupLines, reason:checks.some(c => gapState(c.state) || c.unresolved_gap) ? 'tie_out_gap' : null,
      coverage_text:checks.map(c => c.text).join('\n') };
  } catch {
    return { checks:[], reason:null, unavailable:true,
      coverage_text:'The daily bank balance comparison could not be read; the missing balance check has unknown dollar impact.' };
  }
}

// Public health/help receive only a closed code, never account identity or dollars.
export async function bankBalanceCheckReason(env) {
  try {
    const row = await env.DB.prepare(`SELECT 1 AS gap FROM bank_balance_checks b
      JOIN bank_feed_items i ON i.tenant_id=b.tenant_id AND i.item_ref=b.item_ref
      WHERE b.tenant_id=? AND i.removed_at IS NULL AND ${moneyItemEnvironmentSql('i',moneyPlaidEnvironment(env))}
        AND b.unresolved_gap=1 LIMIT 1`).bind(tenant(env)).first();
    return row ? 'tie_out_gap' : null;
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
