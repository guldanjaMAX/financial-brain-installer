import { openingEvidence, openingReviewGuard } from './simplefin-coverage-review.js';
import { simpleFinHistoryCoverageSql } from './simplefin-ledger.js';
import { moneyFromDecimal } from './financial-money.js';
import { moneyMinorText } from './money-format.js';
import { moneyItemEnvironmentSql, moneyPlaidEnvironment, moneyLedgerScopeSql } from './money-feed-assignment.js';

const MAX_ACCOUNTS = 1000, MAX_ROWS = 10000;
const exact = Number.isSafeInteger;
const instant = value => typeof value === 'string' && /Z$/.test(value) && Number.isFinite(Date.parse(value));
const tenant = env => String(env.BANK_FEED_TENANT || 'primary');
const gapState = state => state === 'gap' || state === 'pending_gap';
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
  return { posted:Number(posted), pending:Number(pending), count, rows, balance, through:rows.at(-1)?.id ?? 0,
    fingerprint:[...new Uint8Array(digest)].map(n => n.toString(16).padStart(2,'0')).join('') };
}
// A SimpleFIN comparison saves the highest ledger row it read after the
// fingerprint, then any bank movements still open. Comparisons saved by earlier
// versions carry the fingerprint alone.
const sameLedger = (a,snapshot) => String(a.ledger_fingerprint || '').split(':')[0] === snapshot.fingerprint;
function lastComparison(a) {
  const [,mark,...open] = String(a.ledger_fingerprint || '').split(':');
  const through = mark === undefined ? null : Number(mark);
  if (open.length) return { ...JSON.parse(open.join(':')), through };
  // An earlier version kept only the size of the difference, not its first day.
  const opening = a.anchor_json && JSON.parse(a.anchor_json).asOf, day = a.as_of.slice(0,10);
  return { asOf:a.as_of, position:a.bank_position_minor, parts:a.unresolved_gap ? [[opening?.slice(0,10) || day,day,a.gap_minor]] : [], through };
}
/** The part of a saved SimpleFIN comparison that no listed row explains yet. */
export const openDifference = a => a.unresolved_gap && a.as_of ? total(lastComparison(a).parts.map(part => part[2])) : 0;
export const lastComparedDay = a => lastComparison(a).asOf.slice(0,10);
const dbReader = env => async (sql, binds = []) => (await env.DB.prepare(sql).bind(...binds).all()).results;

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
  if (from >= through || !snapshot || snapshot.count || !sameLedger(a,snapshot) ||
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

const signedMinor = r => r.amount_minor * (r.direction === 'inflow' ? 1 : -1);
const total = values => values.reduce((sum,value) => sum + value,0);

// SimpleFIN only. Each bank movement that no listed row explains stays open by
// itself until rows saved later add up to it. Two unexplained movements can
// cancel out in the total, for example a missing payment and a missing refund
// of the same size. The total then agrees, but neither one has been found.
//
// Every movement keeps the two checks it fell between. A payment that posted
// before the first of them was already in that balance, so it cannot explain a
// later movement. A debit may post later after a reported hold or a break
// between checks. Never substitute the available balance for a posted one.
const MAX_OPEN = 10, HOLD_DAYS = 3, MAX_TRIES = 20000;
const addDays = (day,count) => new Date(Date.parse(day + 'T00:00:00Z') + count * 86400000).toISOString().slice(0,10);

// Give every movement its own rows, to the cent. Rows left over must belong to
// today's movement. A matching sum over all movements together is not enough:
// it would let an unrelated late payment stand in for a missing one.
function eachExplained(parts, rows, cut) {
  let tries = 0;
  const step = (index, unused) => index === parts.length ? unused.every(r => r.any || r.day >= cut)
    : rowsFor(parts[index],unused,chosen => step(index + 1,unused.filter(r => !chosen.includes(r))),() => ++tries > MAX_TRIES);
  return step(0,rows);
}

// Up to four rows, or every row of those days, that add up to one movement.
function rowsFor([after,seen,amount,hold], unused, accept, spent) {
  const limit = amount < 0 ? addDays(seen,HOLD_DAYS) : seen;
  const able = unused.filter(r => r.any || r.day >= after && (r.day <= seen ||
    r.signed === amount && (hold || r.afterBreak === seen) && r.day <= limit)).slice(0,16);
  const choose = (from, chosen, sum) => {
    if (spent()) return false;
    if (chosen.length && sum === amount && accept(chosen)) return true;
    if (chosen.length === 4) return false;
    for (let i = from; i < able.length; i++) if (choose(i + 1,[...chosen,able[i]],sum + able[i].signed)) return true;
    return false;
  };
  if (choose(0,[],0)) return true;
  const days = unused.filter(r => !r.any && r.day >= after && r.day <= seen);
  return days.length > 4 && total(days.map(r => r.signed)) === amount && accept(days);
}

async function openMovements(read, a, snapshot, gap, position, day, holds = []) {
  const movement = (from, amount) => [from,day,amount,amount < 0 && holds.includes(amount)];
  if (!a.unresolved_gap || !instant(a.as_of) || !exact(a.gap_minor) || !exact(a.bank_position_minor)) {
    // A day without an answer keeps no date. The last saved balance has one.
    const [saved] = await read(`SELECT as_of_date AS day,provider_position_minor AS position FROM fin_balance_snapshots
      WHERE tenant_id=? AND account_slug=? AND source_feed=? AND provider_position_minor IS NOT NULL AND as_of_date<?
      ORDER BY as_of_date DESC,recorded_at DESC,id DESC LIMIT 1`,[a.tenant_id,a.account_slug,a.source_feed,day]);
    const before = instant(a.as_of) ? a.as_of.slice(0,10) : saved?.day || day;
    if (gap) return [movement(before,gap)];
    // A row dated on the opening day is listed only now, and a later balance
    // already agreed without it. So the opening balance held it, and an equal
    // movement today belongs to another payment that is still missing.
    const mark = String(a.ledger_fingerprint || '').split(':')[1], opened = JSON.parse(a.anchor_json), start = opened.asOf.slice(0,10);
    if (!saved || saved.day <= start) return [];
    const sum = rows => total(rows.filter(r => !r.pending).map(signedMinor));
    // Older installations kept only a digest. Compare the total posted
    // on the opening day with the frozen opening, never the latest balance.
    const inside = mark ? sum(snapshot.rows.filter(r => r.id > Number(mark) && r.posted_on === start))
      : sum(snapshot.rows.filter(r => r.posted_on === start)) - opened.posted;
    if (!mark && inside && !opened.reviewedOpening && a.state === 'match')
      return [[saved.day,day,inside],[saved.day,day,-inside]];
    const agreed = opened.position - opened.posted + (opened.reviewedOpening?.adjustment || 0) +
      sum(snapshot.rows.filter(r => r.id <= Number(mark) && r.posted_on >= start && r.posted_on <= saved.day)) === saved.position;
    return inside && agreed ? [[saved.day,day,inside],[saved.day,day,-inside]] : [];
  }
  const last = lastComparison(a);
  const change = gap - total(last.parts.map(part => part[2]));
  // Without a saved row mark, only rows dated after the last check are surely new.
  const cut = last.asOf.slice(0,10);
  const opening = JSON.parse(a.anchor_json).asOf.slice(0,10);
  // A row dated on the opening day may already be inside the opening balance.
  // It has no day of its own here, so it can never explain an open movement.
  const fresh = snapshot.rows.filter(r => !r.pending && (last.through === null ? r.posted_on > cut : r.id > last.through))
    .map(r => ({ day:r.posted_on > opening ? r.posted_on : '', signed:signedMinor(r),
      // The next observed balance after missed days can include a settlement
      // from the last check. A continuous run has no such blind interval.
      afterBreak:day > addDays(cut,1) ? cut : null }));
  // Whatever else changed in the ledger since then counts as one amended amount.
  const amended = position - last.position - change - total(fresh.map(r => r.signed));
  // A legacy fingerprint has no row mark. An opening-day change can be
  // mistaken for an edit because all older arrivals are in the residual.
  const openingChanged = last.through === null && total(snapshot.rows
    .filter(r => !r.pending && r.posted_on === opening).map(signedMinor)) !== JSON.parse(a.anchor_json).posted;
  if (amended && !openingChanged) fresh.push({ any:true, signed:amended });
  if (fresh.length) for (let pick = (1 << last.parts.length) - 1; pick; pick--) {
    const explained = last.parts.filter((_,i) => pick & 1 << i);
    if (total(explained.map(part => part[2])) === -change && eachExplained(explained,fresh,cut))
      return last.parts.filter((_,i) => !(pick & 1 << i));
  }
  if (!change) return last.parts;
  if (last.parts.length < MAX_OPEN) return [...last.parts,movement(cut,change)];
  return [...last.parts.slice(0,-1),[last.parts.at(-1)[0],day,last.parts.at(-1)[2] + change]];
}

/** Capture only a terminal current provider response. A prior bank position and
 * the exact posted ledger at that observation form a fixed opening checkpoint.
 * Never reset that checkpoint on a gap: the next daily pull must not hide it.
 * Backfill before the opening is excluded; net agreement cannot
 * certify gross history or detect equal and opposite omitted postings. */
export async function recordBankBalanceCheck(env, { itemRef, provider, balances = [], now, complete = true, late = [], listed = new Set() }) {
  const read = dbReader(env);
  const accounts = await read(inventorySql(moneyPlaidEnvironment(env)), [tenant(env)]);
  if (accounts.length > MAX_ACCOUNTS) throw Error('Bank balance account bound exceeded');
  const selected = accounts.filter(a => a.item_ref === itemRef && a.provider === provider);
  const counts = new Map();
  for (const a of selected) counts.set(a.account_ref,(counts.get(a.account_ref) || 0)+1);
  for (const a of selected) {
    const b = accountBalance(a,balances);
    const snapshot = await ledgerSnapshot(read,a,moneyPlaidEnvironment(env),b?.asOf);
    const asOf = b?.asOf || null, boundIdentity = a.id ? identity(a) : null;
    let {state,anchor,computed,gap,offset,open} = await compareBankBalance(read,a,b,snapshot,
      {now,complete,repeated:counts.get(a.account_ref) > 1});
    let uncertain = false;
    if (provider === 'simplefin' && anchor && (offset || state === 'match' || gapState(state))) {
      const notes = late.filter(row => row.account_ref === a.account_ref);
      const pairs = [...(anchor.pairs || []), ...notes.filter(r => r.kind === 'pair')]
        .filter(pair => !listed.has(pair.first) || !listed.has(pair.second));
      if (anchor.late) anchor.late = anchor.late.filter(n => !n.receipt ||
        !notes.some(r => r.kind === 'pair' && r.second === n.receipt.second));
      if (pairs.length) anchor.pairs = pairs;
      else delete anchor.pairs;
      await noteLateRows(read,a,anchor,notes.filter(r => r.kind !== 'pair' && r.kind !== 'reuse'),state,gap,now);
      if (pairs.length && state === 'match') {
        // Keep a real prior difference dated. When none exists, invent no
        // dollar gap. The two payments themselves still need checking.
        state = 'ledger_unverified';
        uncertain = true;
        gap = null;
        offset = Boolean(a.unresolved_gap);
        open = { asOf, position:b.positionMinor, parts:[] };
      }
      // Reusing a reference changes the evidence for this comparison, never
      // the saved opening. Retain the warning when the row rolls out of view.
      const reuse = [...(instant(a.as_of) ? lastComparison(a).reuse || [] : []),
        ...notes.filter(r => r.kind === 'reuse').map(({day,saved,amount}) => ({kind:'reuse',day,saved,amount}))];
      if (reuse.length) open = { asOf, position:b.positionMinor, parts:[], ...open, reuse:reuse.slice(-5) };
    }
    const fingerprint = snapshot && snapshot.fingerprint +
      (provider === 'simplefin' ? ':' + snapshot.through + (open ? ':' + JSON.stringify(open) : '') : '');
    if (offset) {
      // The totals agree again, but the difference shown earlier was never
      // explained. Keep that dated difference on view and remember this cut.
      await env.DB.prepare(`UPDATE bank_balance_checks SET state='ledger_unverified',checked_at=?,anchor_json=?,ledger_fingerprint=?
        WHERE tenant_id=? AND item_ref=? AND account_ref=? AND unresolved_gap=1 AND checked_at<?`)
        .bind(now,JSON.stringify(anchor),fingerprint,a.tenant_id,itemRef,a.account_ref,now).run();
      continue;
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
        snapshot?.pending ?? null,snapshot?.count ?? null,fingerprint,gapState(state) || uncertain ? 1 : 0,state).run();
  }
  return { accounts:selected.length };
}

function accountBalance(a, balances) {
  const values = balances.filter(b => b.providerAccountId === a.provider_source_id &&
    (a.provider !== 'simplefin' || (b.connectionId ?? null) === a.connection_id));
  return values.length === 1 ? values[0] : null;
}

// Decide without writing, so older rows can be tried before they are saved.
async function compareBankBalance(read, a, b, snapshot, { now, complete = true, repeated = false }) {
  const provider = a.provider;
  let state = repeated ? 'ledger_unverified' : !a.id ? 'account_missing' : !b || !exact(b.positionMinor) || b.currency !== a.currency
    ? 'provider_unavailable' : !complete || !snapshot ? 'ledger_unverified' : 'opening_required';
  const asOf = b?.asOf || null;
  let anchor = a.anchor_json ? JSON.parse(a.anchor_json) : null;
  const boundIdentity = a.id ? identity(a) : null;
  if (anchor?.identity !== boundIdentity) anchor = null;
  let computed = null, gap = null, offset = false, open = null;
  if (state === 'opening_required') {
    // Provider timestamps and the posted listing must describe the same cut.
    // A stale intraday balance with date-only postings cannot prove that cut.
    const unplaced = snapshot.rows.some(r => !r.pending && (r.posted_on > asOf?.slice(0,10) ||
      r.posted_on === asOf?.slice(0,10) && Date.parse(asOf) !== Date.parse(now)));
    if (!instant(asOf) || !instant(now) || Date.parse(asOf) > Date.parse(now) ||
        Date.parse(now)-Date.parse(asOf) > 86400000 || unplaced ||
        anchor && Date.parse(asOf) <= Date.parse(anchor.asOf) ||
        a.unresolved_gap && exact(a.gap_minor) && Date.parse(asOf) <= Date.parse(lastComparison(a).asOf)) state = 'time_unverified';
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
      if (provider === 'simplefin' && (state === 'match' || gapState(state))) {
        const parts = await openMovements(read,a,snapshot,gap,b.positionMinor,asOf.slice(0,10),b.holds);
        offset = state === 'match' && parts.length > 0;
        if (parts.length) open = { asOf, position:b.positionMinor, parts };
        if (offset && !a.unresolved_gap) {
          // Nothing is on show yet, so show the movement that has no payment.
          offset = false; state = 'gap'; gap = parts[0][2]; computed = b.positionMinor - gap;
        } else if (offset) state = 'ledger_unverified';
      }
      if (state === 'match' || gapState(state)) delete anchor.pendingReview;
      if (state === 'match' && placement) anchor.reviewedOpening = placement;
    }
  }
  return {state,anchor,computed,gap,offset,open};
}

/** Which of these older rows explain an open movement to the cent? Reads only.
 * Every row must be a payment the caller has already told apart from all saved
 * ones. Returns their positions in the list, and nothing when unsure. */
export async function lateRowsExplained(env, { itemRef, accountRef, balances, now, rows }) {
  const read = dbReader(env), environment = moneyPlaidEnvironment(env);
  const accounts = (await read(inventorySql(environment),[tenant(env)])).filter(a => a.item_ref === itemRef &&
    a.provider === 'simplefin' && a.account_ref === accountRef);
  const a = accounts[0], b = a && accountBalance(a,balances), opening = a?.anchor_json && JSON.parse(a.anchor_json).asOf;
  if (accounts.length !== 1 || !a.unresolved_gap || !b || !instant(opening)) return [];
  const snapshot = await ledgerSnapshot(read,a,environment,b.asOf);
  if (!snapshot) return [];
  // Start from today's own comparison, before any older row is saved.
  const {state,open} = await compareBankBalance(read,a,b,snapshot,{now});
  if (!open || state === 'match') return [];
  // A row dated on or before the opening day may already be inside the opening.
  let unused = rows.map((row,index) => ({...row,index})).filter(row => row.day > opening.slice(0,10)), tries = 0;
  const found = [];
  for (const part of open.parts) rowsFor(part,unused,chosen => {
    found.push(...chosen.map(row => row.index));
    unused = unused.filter(row => !chosen.includes(row));
    return true;
  },() => ++tries > MAX_TRIES);
  return found;
}

/** First day of the oldest open SimpleFIN difference on this connection. The
 * saved daily balances already show it, so a difference from an earlier version
 * counts from its own first day. This only decides how far back to read. */
export async function bankDifferenceSince(env, itemRef) {
  const read = dbReader(env);
  const accounts = (await read(inventorySql(moneyPlaidEnvironment(env)),[tenant(env)])).filter(a => a.item_ref === itemRef &&
    a.provider === 'simplefin' && a.id && a.unresolved_gap && a.anchor_json && instant(a.as_of) && a.identity_json === identity(a));
  const sum = through => `(SELECT COALESCE(SUM(CASE t.direction WHEN 'inflow' THEN t.amount_minor ELSE -t.amount_minor END),0)
    FROM fin_transactions t WHERE t.tenant_id=b.tenant_id AND t.account_slug=b.account_slug AND t.removed_at IS NULL
      AND t.superseded_by_id IS NULL AND t.pending=0 AND t.posted_on>=? AND t.posted_on${through}b.as_of_date)`;
  let since = null;
  for (const a of accounts) {
    const anchor = JSON.parse(a.anchor_json), opening = anchor.asOf.slice(0,10);
    const base = anchor.position - anchor.posted + (anchor.reviewedOpening?.adjustment || 0);
    const days = await read(`SELECT b.as_of_date AS day,b.provider_position_minor AS position,${sum('<=')} AS closed,${sum('<')} AS opened
      FROM fin_balance_snapshots b WHERE b.tenant_id=? AND b.account_slug=? AND b.source_feed=? AND b.as_of_date>?
        AND b.provider_position_minor IS NOT NULL ORDER BY b.as_of_date DESC LIMIT 60`,
      [opening,opening,a.tenant_id,a.account_slug,a.source_feed,opening]);
    let first = lastComparison(a).parts[0]?.[1] || a.as_of.slice(0,10);
    for (const {day,position,closed,opened} of days) {
      if (day >= first) continue;
      if (base + closed === position || base + opened === position) break;
      first = day;
    }
    if (!since || first < since) since = first;
  }
  return since;
}

/** Name rows left out of an older day's repeat read. That read has no balance
 * comparison of its own, so the note joins the comparison already saved. */
export async function noteUnclearRows(env, { itemRef, late, now }) {
  const read = dbReader(env);
  for (const a of (await read(inventorySql(moneyPlaidEnvironment(env)),[tenant(env)])).filter(a => a.item_ref === itemRef &&
    a.provider === 'simplefin' && a.anchor_json && late.some(row => row.account_ref === a.account_ref))) {
    const anchor = JSON.parse(a.anchor_json);
    await noteLateRows(read,a,anchor,late.filter(row => row.account_ref === a.account_ref),a.unresolved_gap ? 'gap' : 'match',a.gap_minor,now);
    await env.DB.prepare(`UPDATE bank_balance_checks SET anchor_json=? WHERE tenant_id=? AND item_ref=? AND account_ref=? AND anchor_json=?`)
      .bind(JSON.stringify(anchor),a.tenant_id,itemRef,a.account_ref,a.anchor_json).run();
  }
}

// Say which listed row was added late or left out, and why. A difference that
// stays open for a known reason is easier to check against a statement.
async function noteLateRows(read, a, anchor, rows, state, gap, now) {
  const done = row => ['added','amended'].includes(row.kind), recent = new Date(Date.parse(now) - 7 * 86400000).toISOString().slice(0,10);
  const prior = (anchor.late || []).filter(row => (done(row) ? row.on >= recent :
    disputedListing(row) || state !== 'match' && row.kind !== 'before_opening') &&
    !rows.some(next => next.day === row.day && next.amount === row.amount));
  const notes = [...prior,...rows.map(({account_ref,...row}) => ({...row,...(done(row) && {on:now.slice(0,10)})}))];
  if (gapState(state) && gap && !notes.some(row => row.kind === 'before_opening')) {
    const opening = anchor.asOf.slice(0,10);
    const found = await read(`SELECT posted_on FROM fin_transactions WHERE tenant_id=? AND account_slug=? AND source_feed=?
      AND removed_at IS NULL AND superseded_by_id IS NULL AND pending=0 AND posted_on<? AND posted_on>=date(?,'-7 day')
      AND recorded_at>? AND amount_minor=? AND direction=? ORDER BY posted_on DESC LIMIT 1`,
      [a.tenant_id,a.account_slug,a.source_feed,opening,opening,anchor.asOf,Math.abs(gap),gap > 0 ? 'inflow' : 'outflow']);
    if (found[0]) notes.push({kind:'before_opening',day:found[0].posted_on,amount:gap});
  }
  if (notes.length) anchor.late = notes.slice(-5);
  else delete anchor.late;
}

function accountLabel(row) {
  if (/^\d{4}$/.test(row.mask || '')) return `Account ending ${row.mask}${row.shared_mask ? ` (${row.label || row.account_slug})` : ''}`;
  return `${row.label || row.provider_label || 'Bank account'} (${row.institution || row.bank_label || 'bank not recorded'}; last four not recorded)`;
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
// Owner words for rows that were listed late or cannot be placed.
const disputedListing = note => ['same_reference','replaced','unmoved','reuse','unplaced'].includes(note.kind);
function lateText(row) {
  const anchor = row.anchor_json ? JSON.parse(row.anchor_json) : null;
  if (!anchor || row.identity_json !== identity(row)) return '';
  const money = n => `${row.currency} ${moneyMinorText(Math.abs(n),row.currency)}`;
  const name = amount => `${money(amount)} ${amount < 0 ? 'payment' : 'deposit'}`;
  let text = '';
  for (const pair of (anchor.pairs || []).slice(0,3)) {
    const kind = pair.amount < 0 ? 'payments' : 'deposits';
    text += ' I counted both ' + money(pair.amount) + ' entries dated ' + pair.saved + ' and ' + pair.day +
      '. I cannot tell whether these are two ' + kind + '. Please compare both with your statement.';
  }
  if (row.unresolved_gap && instant(row.as_of) && exact(row.gap_minor) && openDifference(row) === 0)
    text += ' The totals agree again, but I cannot prove what explains that difference, so it stays open.';
  for (const note of [...(anchor.late || []), ...(row.reuse || [])]) {
    const part = row.unresolved_gap ? 'part of the difference' : 'the difference';
    if (note.kind === 'added') text += ` The bank listed a ${name(note.amount)} dated ${note.day} late. I added it once, and it explains ${part}.`;
    if (note.kind === 'amended') text += ` The bank changed the ${name(note.before)} dated ${note.day} to ${money(note.amount)}. I updated it, and that explains ${part}.`;
    if (note.kind === 'unplaced') text += ' The bank also lists a ' + name(note.amount) + ' dated ' + note.day +
      '. I have not added it. Please check it against your statement.';
    if (note.kind === 'reuse') text += ' The bank used the same reference on ' + note.saved + ' and ' + note.day +
      '. I counted both entries. Please check both dates on your statement in case the bank changed the date.';
    if (note.kind === 'same_reference') text += ` The bank now lists a ${name(note.amount)} dated ${note.day} with the same reference as the one saved for ${note.saved}. It may be the same one, so I counted it once.`;
    if (note.kind === 'replaced') text += ` The bank now lists a ${name(note.amount)} dated ${note.day} and no longer lists the one saved for ${note.saved}. It may be the same one, so I counted it once.`;
    if (note.kind === 'unmoved') text += ` The bank now lists a ${name(note.amount)} dated ${note.day}, but I cannot prove that it is a new payment. It may be the one saved for ${note.saved}, so I counted it once.`;
    if (note.kind === 'not_added') text += ` The bank lists a ${name(note.amount)} dated ${note.day} that I have not added, because I cannot prove that it explains the difference.`;
    if (note.kind === 'before_opening') text += ` A ${name(note.amount)} dated ${note.day} has the same amount, but it is dated before the opening balance. I cannot prove that it explains the difference.`;
  }
  return text;
}
function describe(row, owner) {
  const date = instant(row.as_of) ? row.as_of.slice(0,10) : 'an unavailable date';
  const money = n => `${row.currency} ${moneyMinorText(Math.abs(n),row.currency)}`;
  const label = accountLabel(row);
  let text = row.state === 'match' ? `Matches the bank as of ${date}.`
    : gapState(row.state) ? `Off by ${money(row.gap_minor)} as of ${date}.`
    : ({opening_required:'A saved opening bank observation is available; the next same-time daily comparison is missing.',
      account_missing:'This provider account is missing from the Brain ledger.',provider_unavailable:'The provider current balance is unavailable.',
      time_unverified:'The bank balance and posted ledger cannot be placed at the same time.',
      ledger_unverified:'The posted ledger comparison is unavailable or has changed since the bank check.',
      stale:'The daily bank comparison is out of date.', unchecked:'The daily bank comparison has not run.'})[row.state];
  const late = lateText(row);
  if (row.unresolved_gap && !gapState(row.state)) {
    const prior = exact(row.gap_minor) && instant(row.as_of) && row.identity_json === identity(row)
      ? ` The last difference was ${money(row.gap_minor)} on ${date}.` : '';
    const checking = `Checking again after the next complete bank update.${prior} The current difference is unknown.${late}`;
    if (owner) return `${label}: ${checking}`;
    text = checking + ' ' + text;
  }
  if (owner && gapState(row.state)) {
    const since = row.anchor_json && JSON.parse(row.anchor_json).asOf;
    const records = instant(since) ? `the records since ${since.slice(0,10)}` : 'the saved records';
    if (row.state === 'pending_gap') text += ' Pending holds may explain the difference.';
    return `${label}: ${text}${late} I’ll recheck your bank balance against ${records} after the next complete update.`;
  }
  const difference = balanceDifference(row, row.state);
  if (!owner && difference) text += ' ' + difference;
  if (row.disputedListing) text = 'The totals agree, but some entries still need checking.' + late;
  else if (gapState(row.state) || row.state === 'match') text += late;
  if (row.state === 'pending_gap') text += ' The gap equals the net pending holds; that may explain it, but does not prove a match.';
  text += row.provider === 'simplefin' ? ' Pending is not collected by this feed; its amount is unknown.'
    : ` Pending holds are excluded from the computed balance${exact(row.pending_net_minor) ? ` (${row.pending_count} holds, net ${row.currency} ${moneyMinorText(row.pending_net_minor,row.currency)})` : '; their amount is unknown'}.`;
  if (row.anchor_json) {
    const {asOf:opening, reviewedOpening} = JSON.parse(row.anchor_json);
    if (reviewedOpening && row.state === 'match') {
      text += ` Based on your review, I counted the ${money(reviewedOpening.adjustment)} difference for ${opening.slice(0,10)} as part of the opening balance.`;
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
        if (a.identity_json !== identity(a) || !snapshot || !sameLedger(a,snapshot)) state = 'ledger_unverified';
        else if (state === 'match' && anchor?.reviewedOpening &&
          !await reviewedHistory(read,a,anchor.asOf.slice(0,10),anchor.reviewedOpening.through,anchor.reviewedOpening.proof)) state = 'ledger_unverified';
        else if (['match','opening_required'].includes(state) && (!instant(a.checked_at) || Date.parse(a.checked_at)>now || now-Date.parse(a.checked_at)>86400000 ||
          !instant(a.as_of) || now-Date.parse(a.as_of)>86400000)) state = gapState(a.state) ? a.state : 'stale';
      }
      // A net match can coexist with a disputed posting date. Both money
      // readers already limit unverified comparisons and keep answering.
      if (a.provider === 'simplefin' && instant(a.as_of)) a.reuse = lastComparison(a).reuse;
      if (state === 'match' && a.provider === 'simplefin' && a.anchor_json &&
          (a.reuse?.length || JSON.parse(a.anchor_json).late?.some(disputedListing))) {
        state = 'ledger_unverified';
        a.disputedListing = true;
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
            (oldCheck ? ` (last checked ${a.checked_at?.slice(0,10) || 'date unknown'})` : '') + '.' + lateText(a)
          : same && anchor.pairs?.length ? label.trim() + '.' + lateText(a)
            : 'A bank difference remains open. Check the account and its dated balances before comparing posted entries.');
      }
      checks.push({ label:accountLabel(a),tenant_id:a.tenant_id,...(includeConnectionRefs ? {item_ref:a.item_ref} : {}),account_slug:a.account_slug || null,state,
        ...(!owner && a.unresolved_gap ? {owner_text:describe({...a,state},true)} : {}),
        ...(owner ? { difference:balanceDifference(a, state) } : {}),
        unresolved_gap:Boolean(a.unresolved_gap),as_of:a.as_of || null,gap_minor:gapState(state) ? a.gap_minor : null, text:describe({...a,state},owner) });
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

/** A match certifies only the observed net comparison, never complete history. */
export async function helpBankTieOutStatus(env, {now = Date.now()} = {}) {
  if (await bankBalanceCheckReason(env) === 'tie_out_gap') return 'gap';
  const observed = await readBankBalanceChecks(env, {now});
  if (observed.reason === 'tie_out_gap') return 'gap';
  return !observed.unavailable && observed.checks.length > 0 &&
    observed.checks.every(row => row.state === 'match' && !row.unresolved_gap) ? 'verified' : 'unavailable';
}
