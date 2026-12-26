import { readWithPostingChecks } from './ledger-reader.js';
import {withOwnerCorrections} from './save-anything.js';
import { readBankBalanceChecks, moneyBankBalanceChecks, bankComparisonReason, bankComparisonUnresolved } from './bank-balance-tie-out.js';
import { bankAnswer, bankAnswerSql } from './bank-link-answers.js';
import { cleanMoneyCtes } from './clean-money.js';
import { latestBalances } from './money-balances.js';
import { describeAccounts, fitOverview, OVERVIEW_DETAIL_MAX_BYTES, shortenUncertainAmounts } from './money-reply-fit.js';
import { queryMoney } from './money-query.js';
import { accountKindReviewSql, applyAccountKindReview } from './fin-account-kinds.js';
import { compactMoneyAccountMetadata, MONEY_DAY_ARGUMENTS, MONEY_OVERVIEW_NEXT_STEP, overviewConfidenceText, unavailableMoneyOverview, unreadMoneyDays } from './money-query-contract.js';
import { confidenceText, unknownMoneyConfidence, limitMoneyConfidence, moneyAccountHistorySql, moneyAccountStart, verifiedMoneySyncInstant } from './money-confidence.js';
import { ownerEvidenceNote, ownerOutputText } from './owner-evidence.js';
import { MATERIALIZED_SANDBOX_SCOPE, assignedMoneyFeedSql, assignedMoneyFeedSyncSql, moneyDataLabel, moneyItemEnvironmentSql, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { importedCopyNotes } from './feed-import-copies.js';
import { moneyPresentation, shownDigits } from './money-format.js';
import { moneyDayArguments } from './local-date-time.js';
import { isoDay, moneyDateRange, POSTING_DATE_FLOOR } from './money-query-budget.js';

const unavailable = () => Object.assign(new Error('Could not read this part of the money overview.'),
  { code: 'MONEY_OVERVIEW_UNAVAILABLE' });
export const OVERVIEW_ARGUMENTS_TEXT = 'The money overview takes only dates: from and through, or period_from and period_to.';
const invalid = () => Object.assign(new Error(OVERVIEW_ARGUMENTS_TEXT), { code: 'MONEY_OVERVIEW_INVALID' });
const dayAfter = (day, offset) => new Date(Date.parse(day + 'T12:00:00Z') + offset * 86400000).toISOString().slice(0, 10);

// The days a chat asked for, under either pair of names. No dates mean the
// last twelve months. A word instead of dates says why they cannot be used.
function askedDays(days, timeZone) {
  const range = moneyDateRange(moneyDayArguments(days, timeZone));
  if (!range) return 'date_conflict';
  const { period_from: from, period_to: to } = range;
  return [from, to].some(day => day !== undefined && (!isoDay(day) || day < POSTING_DATE_FLOOR)) || from > to ? 'date_unclear' : { from, to };
}

function calendar(zone, instant, asked) {
  let timeZone = zone, basis = 'configured', format;
  try {
    if (typeof zone !== 'string' || !zone) throw new Error();
    format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    timeZone = 'UTC'; basis = 'fallback_utc';
    format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  }
  const parts = Object.fromEntries(format.formatToParts(instant).map(p => [p.type, p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  // One reply holds twelve months, the newest ones of a longer period.
  const end = asked.to < today ? asked.to : today;
  const months = Array.from({ length: 12 }, (_, i) => {
    const first = new Date(Date.UTC(Number(end.slice(0, 4)), Number(end.slice(5, 7)) - 12 + i, 1)).toISOString().slice(0, 10);
    const last = dayAfter(new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 1)).toISOString().slice(0, 10), -1);
    const from = asked.from > first ? asked.from : first, through = i === 11 ? end : last;
    // A month cut short by the question says which of its days it counts.
    return { month: first.slice(0, 7), from, through, totals: [], part: from > first || asked.to !== undefined && through < last };
  }).filter(month => !(asked.from > month.through));
  return { today, time_zone: timeZone, time_zone_basis: basis, months };
}

// Fixed projection, never caller SQL. Credential columns and provider IDs cannot
// cross this boundary. A configured live feed alone does not prove connection.
// D1 limits expression depth to 100, and Plaid's test environment, checked at
// every level, nested 103. Resolve it once, as the confidence evidence does.
const connectionSql = (environment, instant) => environment === 'sandbox' ? `WITH mq_sandbox_items AS MATERIALIZED (
  SELECT b.tenant_id,b.item_ref FROM main.bank_feed_items b WHERE ${moneyItemEnvironmentSql('b', environment)}
) ${connectionSql(MATERIALIZED_SANDBOX_SCOPE, instant)}` : `SELECT a.tenant_id,a.account_slug,a.label,a.institution,a.mask,a.account_kind,a.balance_role,
  a.currency,a.status,a.feed_mode,a.opened_on,a.closed_on,${moneyAccountHistorySql(environment)} AS history_json,${accountKindReviewSql('a')} AS account_kind_review_json,
  EXISTS(SELECT 1 FROM bank_feed_items b WHERE ${assignedMoneyFeedSql(environment)}) AS connected,
  ${assignedMoneyFeedSyncSql(environment, instant)} AS last_sync,${bankAnswerSql} AS bank_answer
  FROM fin_accounts a WHERE a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
  ORDER BY a.tenant_id,a.account_slug LIMIT 1001`;

// Expand the approved posting decisions just once for all three projections.
// SQLite 3.54 can exhaust its cursor budget before materializing repeated
// references. Each retained row contributes once per month and once per
// account-month. Each excluded row belongs only to its exclusion bucket.
function grossMovementsSql(from, today) {
  return `SELECT bucket,CASE bucket
    WHEN 'month' THEN json_object('month',period,'currency',currency,
      'money_in_minor',received,'money_out_minor',sent,'income_minor',NULL,'expense_minor',NULL,
      'estimated_in_minor',received,'estimated_out_minor',sent,'row_count',n)
    WHEN 'account_month' THEN json_object('month',period,'tenant_id',tenant,'account_slug',slug,
      'currency',currency,'money_in_minor',received,'money_out_minor',sent,'row_count',n)
    ELSE json_object('tenant_id',tenant,'account_slug',slug,'reason',excluded_reason,
      'direction',excluded_direction,'currency',currency,'amount_minor',excluded,'row_count',n)
    END FROM (
      SELECT CASE WHEN NOT kept THEN 'older_copies' WHEN by_account THEN 'account_month' ELSE 'month' END AS bucket,
        CASE WHEN kept THEN substr(posted_on,1,7) END AS period,
        CASE WHEN by_account THEN tenant_id END AS tenant,
        CASE WHEN by_account THEN account_slug END AS slug,
        CASE WHEN NOT kept THEN reason END AS excluded_reason,
        CASE WHEN NOT kept THEN direction END AS excluded_direction,currency,
        SUM(CASE WHEN kept AND direction='inflow' THEN amount_minor ELSE 0 END) AS received,
        SUM(CASE WHEN kept AND direction='outflow' THEN amount_minor ELSE 0 END) AS sent,
        SUM(CASE WHEN NOT kept THEN amount_minor ELSE 0 END) AS excluded,count(*) AS n
      FROM mq_row_status CROSS JOIN (SELECT 0 AS by_account UNION ALL SELECT 1)
      WHERE posted_on BETWEEN '${from}' AND '${today}' AND (kept OR by_account)
      GROUP BY bucket,period,tenant,slug,excluded_reason,excluded_direction,currency
    )`;
}

function overviewSql(from, today, grossOnly = false) {
  const accounts = `SELECT 'account' AS section,json_object(
    'tenant_id',c.tenant_id,'account_slug',c.account_slug,'account_identity',c.account_identity,
    'last4',c.account,'label',c.account_label,'kind',a.account_kind,'currency',c.currency,
    'status',a.status,'feed_mode',a.feed_mode,'identity_basis',c.identity_basis,
    'first_row',c.first_row,'last_row',c.last_row,'row_count',c.row_count,
    'coverage_status',c.coverage_status,'covered_from',c.covered_from,'covered_to',c.covered_to,
    'coverage_confirmed',c.coverage_verified,
    'opened_on',a.opened_on,'closed_on',a.closed_on,
    'unreadable_rows',c.unreadable_rows,'unconfirmed_rows',c.unconfirmed_rows,
    'duplicate_rows_removed',c.duplicate_rows_removed,'possible_duplicate_count',c.possible_duplicate_count,
    'last_observed_at',c.last_observed_at,'last_sync',c.last_sync,
    'pending_rows',c.pending_rows,'pending_collection',c.pending_collection,'pending_stale_rows',c.pending_stale_rows
  ) AS value FROM coverage c JOIN fin_accounts a ON a.tenant_id=c.tenant_id AND a.account_slug=c.account_slug AND a.superseded_by_id IS NULL`;
  if (grossOnly) return `${accounts}
  UNION ALL ${grossMovementsSql(from, today)}
  ORDER BY section,value LIMIT 1001`;
  return `${accounts}
  UNION ALL SELECT 'month',json_object('month',substr(posted_on,1,7),'currency',currency,
    'money_in_minor',SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END),
    'money_out_minor',SUM(CASE WHEN direction='outflow' THEN amount_minor ELSE 0 END),
    'income_minor',SUM(income_minor),'expense_minor',SUM(expense_minor),
    'estimated_in_minor',SUM(CASE WHEN estimated=1 AND direction='inflow' THEN amount_minor ELSE 0 END),
    'estimated_out_minor',SUM(CASE WHEN estimated=1 AND direction='outflow' THEN amount_minor ELSE 0 END),
    'row_count',count(*)) FROM txn WHERE posted_on BETWEEN '${from}' AND '${today}'
    GROUP BY substr(posted_on,1,7),currency
  ORDER BY section,value LIMIT 1001`;
}

function gapsFor(account, from, to) {
  // No transactions on a day is not a missing feed day. Only confirmed coverage
  // bounds can subtract history from the unverified window; respect account life.
  const startOfLife = moneyAccountStart(account);
  if (startOfLife && startOfLife > from) from = startOfLife;
  if (account.closed_on && account.closed_on < to) to = account.closed_on;
  if (from > to) return [];
  if (!account.coverage_confirmed) return [{ from, to, reason: 'unverified_history' }];
  const start = account.covered_from, end = account.covered_to;
  if (end < from || start > to) return [{ from, to, reason: 'outside_confirmed_coverage' }];
  const gaps = [];
  if (from < start) gaps.push({ from, to: dayAfter(start, -1), reason: 'outside_confirmed_coverage' });
  if (end < to) gaps.push({ from: dayAfter(end, 1), to, reason: 'outside_confirmed_coverage' });
  return gaps;
}

const GROSS_ONLY_COVERAGE = 'Money in/out are gross posted movements after approved account-link precedence only. Transfers, repayments, refunds and possible duplicate feeds may be included. Income/expense are unknown, not zero. Estimated in/out show the entire unclassified gross amounts, not certified income/expense. Currencies stay separate.';

function coverageText(result, windowed) {
  const lines = [`Today: ${result.today} (${result.time_zone}${result.time_zone_basis === 'fallback_utc' ? ', explicit UTC fallback; owner time zone unavailable' : ''}).`,
    `Monthly window: ${result.window.from} through ${result.window.to}${result.window.current_month_partial ? '; current month through today' : ''}.`,
    result.measure === 'unclassified_posted_movements'
      ? GROSS_ONLY_COVERAGE
      : 'Money in/out are gross clean posted cash movements; income/expense totals separately exclude classified transfers, repayments and refunds. Currencies stay separate.'];
  if (result.months && !result.accounts.some(a => a.row_count > 0))
    lines.push(`No clean bank rows are available${windowed ? ' in the monthly window' : ''}. Zero observed amounts do not prove no activity.`);
  if (result.accounts?.length === 0) lines.push('No accounts are recorded; account coverage is unknown.');
  for (const a of result.accounts || []) {
    const identity = `Account ${JSON.stringify(a.label || a.account_slug)} (${a.last4 || 'last four unknown'}, ${a.kind || 'kind unknown'}, ${a.currency}): ` +
      `${a.connected === null ? 'connection unknown' : a.connected ? 'connected' : 'not connected'}; ${a.status}. ` +
      `Provider kind: ${a.provider_kind || 'unknown'}; owner review: ${a.kind_review_state}. `;
    if (!a.coverage_available) { lines.push(identity + 'Could not read clean account coverage; history, row counts and dollar impact are unknown.'); continue; }
    const observed = `${a.first_row || 'none'} through ${a.last_row || 'none'} (${a.row_count})`;
    const rows = windowed
      ? `Observed rows in the monthly window only: ${observed}; earlier history was not read for this overview (earliest posted row on record ${a.history?.first_posted || 'unknown'}). `
      : `Observed rows: ${observed}. `;
    lines.push(identity + rows +
      `Account start: ${a.account_start || 'not established'}${a.account_start && !a.opened_on ? ` (first posted transaction; completed provider request starts ${a.history.completed_from})` : ''}. ` +
      `Confirmed complete coverage: ${a.coverage_confirmed ? `${a.covered_from} through ${a.covered_to}` : 'not established'}. ` +
      `Gaps/unverified history: ${a.gaps.length ? a.gaps.map(g => `${g.from} through ${g.to} (${g.reason})`).join('; ') : 'none within confirmed bounds'}. ` +
      `Pending not counted: ${a.pending_collection==='not_collected' ? 'not collected by this feed (amount unknown)' : a.pending_rows}; unreadable: ${a.unreadable_rows}; unconfirmed: ${a.unconfirmed_rows}; possible duplicate rows: ${a.possible_duplicate_count}; precedence duplicates removed: ${a.duplicate_rows_removed}; identity: ${a.identity_basis}. ` +
      'Counts are not dollar amounts; see the evidence limits for measured uncertainty amounts. Other unreadable, unconfirmed and duplicate impacts may be unknown.');
  }
  for (const limitation of result.limitations) lines.push(limitation.text);
  lines.push('Row dates are observations, not proof of complete history. Connection status does not prove a successful current sync; the evidence limits state any missing or stale successful-sync evidence. Monthly amounts may be incomplete where coverage is unverified. Scope the answer coverage line to its actual accounts and dates. Unknown history has unknown dollar impact. Keep exact gross posted amounts exact; label uncertain classification amounts as estimates and show the uncertain rows.');
  if (result.bank_tie_out?.coverage_text) lines.push(result.bank_tie_out.coverage_text);
  return lines.join('\n');
}

const COVERAGE_DETAIL = 'Call brain_money_query on the coverage view for the accounts in the question to get last four, observed and confirmed date bounds, row counts, and missing history. Supply statements or verified feed history for uncovered dates.';

function compactConfidenceDetails(values) {
  const counts = new Map();
  const partyAmounts = new Map();
  for (const value of values) {
    const party = /^(.*?) (has no complete party type certificate: .*)$/.exec(value);
    if (party) {
      const amounts = partyAmounts.get(party[2]) || [];
      amounts.push(party[1]);
      partyAmounts.set(party[2], amounts);
      continue;
    }
    // Amount-bearing reasons keep their account identity. Their repair text
    // can refer to the amounts already listed in the reasons.
    const accountDetail = value.replace(/^Account ending (?:\d{4}|\(last four unknown\))(?:: | )/, '');
    const repair = accountDetail.replace(/^resolve .* with posted statement rows, a proved owned counterpart for transfers\/payments, or confirmed classification evidence\.$/,
        'Resolve the listed uncertain movements with posted statement rows, a proved owned counterpart for transfers/payments, or confirmed classification evidence.');
    // The dates of every silent stretch stand on its account, in unverified_dates.
    const silent = repair.replace(/^(possible feed hole) \S+ through \S+ (in a busy account); (.*)$/, '$1 $2, see unverified_dates; $3')
      .replace(/^(complete statements or a bank history reconciliation) for \S+ through \S+$/, '$1 for those dates.');
    const detail = repair === accountDetail && /\b[A-Z]{3} [\d$€£]/.test(value) ? value : silent;
    counts.set(detail, (counts.get(detail) || 0) + 1);
  }
  return [
    ...[...counts].map(([detail, count]) => count === 1 ? detail : `(${count} entries) ${detail}`),
    ...[...partyAmounts].map(([detail, amounts]) => `${amounts.join(', ')}. Each ${detail}`),
  ];
}

function compactCoverage(result, windowed) {
  const accounts = result.accounts;
  const count = predicate => accounts.filter(predicate).length;
  const coverage = [
    `The monthly window runs from ${result.window.from} through ${result.window.to} (${result.time_zone}).`,
    result.measure === 'unclassified_posted_movements'
      ? `${GROSS_ONLY_COVERAGE} For income or spending by month, call brain_money_query grouped by month for the asked period.`
      : 'Money in/out are gross clean posted cash movements. Income/expense separately exclude classified transfers, repayments and refunds. Currencies stay separate.',
    ...(result.months && !accounts.some(a => a.row_count > 0) ? ['Zero observed amounts do not prove no activity.'] : []),
    `Across ${accounts.length} accounts, ${count(a => a.connected === true)} have a verified connection, ${count(a => a.connected !== true)} lack a verified connection, ${count(a => a.gaps?.length)} have gaps or unverified history, and ${count(a => !a.coverage_available)} have coverage unavailable.`,
    ...(windowed ? ['Observed rows cover the monthly window only. Earlier history is required to verify gaps crossing the window start.'] : []),
    ...result.limitations.map(({ text }) => text),
    result.bank_tie_out?.coverage_text || '',
    accounts.length > 20
      ? 'Use brain_money_query on the coverage view for asked accounts, dates and counts; verify uncovered history against statements or synced records.'
      : COVERAGE_DETAIL,
  ].join('\n');
  result.accounts = accounts.map(({ tenant_id, account_slug, label, bank, last4, kind, currency, connected, last_sync, balance, balance_as_of, empty, gaps }) =>
    ({ tenant_id, account_slug, label, bank, last4, kind, currency, connected, last_sync, balance, balance_as_of, empty,
      ...(gaps?.length && { unverified_dates: gaps.map(({ from, to }) => [from, to]) }) }));
  for (const field of ['reasons', 'missing']) result.confidence[field] = compactConfidenceDetails(result.confidence[field]);
  if (result.monthly_account_columns && accounts.length > 20) {
    const identity = a => JSON.stringify([a.tenant_id, a.account_slug, a.currency]);
    const indexes = new Map(result.accounts.map((account, index) => [identity(account), index]));
    const rows = result.months.flatMap(month => month.accounts || []);
    // Only replace an identity when the inventory contains its exact tenant,
    // account and currency. Every monthly money/count cell stays unchanged.
    if (indexes.size === accounts.length && rows.every(row => indexes.has(JSON.stringify(row.slice(0, 3))))) {
      for (const month of result.months) month.accounts = month.accounts.map(row =>
        [indexes.get(JSON.stringify(row.slice(0, 3))), ...row.slice(3)]);
      result.monthly_account_columns = ['account_index', ...result.monthly_account_columns.slice(3)];
    }
  }
  if (accounts.length > 20) {
    Object.assign(result, compactMoneyAccountMetadata(result.accounts, ['tenant_id', 'currency', 'kind', 'connected', 'last_sync', 'balance_as_of']));
    result.next_step = 'Do not repeat brain_money_overview. Read brain_money_guide; use permitted evidence or one bounded raw fin_transactions query. Always answer with actual accounts and evidenced dates; disclose unknown calendar, coverage and dollar impact. A raw slice is not a whole-book total.';
  }
  return coverage;
}

// forChat also keeps the reply short enough to be read inside a chat.
export async function overviewMoney(env, { now = Date.now, timeoutMs = 10000, budgetNow = () => performance.now(), forChat = false, days = {}, ...queryOptions } = {}) {
  const deadlineAt = budgetNow() + timeoutMs;
  const instant = now();
  const asked = askedDays(days, env.BRAIN_TIMEZONE);
  if (typeof asked === 'string') return unreadMoneyDays(unavailableMoneyOverview(), asked);
  const result = calendar(env.BRAIN_TIMEZONE, instant, asked);
  const { date, period } = moneyPresentation({ now: result.today + 'T12:00:00Z', timeZone: 'UTC' });
  if (!result.months.length) return unreadMoneyDays(unavailableMoneyOverview(), 'date_ahead', date(result.today));
  const environment = moneyPlaidEnvironment(env);
  Object.assign(result, moneyDataLabel(environment));
  const through = result.months.at(-1).through;
  result.window = { from: result.months[0].from, to: through, current_month_partial: through === result.today };
  const months = result.months;
  result.months = null; result.accounts = null; result.limitations = [];
  // Independent reads share one deadline. A stalled connection read must not
  // discard completed clean totals, and overflow must not discard the calendar
  // or the safe account inventory. Neither snapshot certifies the other.
  // The evidence clock may be anchored. Use a separate elapsed clock and one
  // deadline for preflight, classification, fallback and inventory together.
  // A D1 read cannot be cancelled, but expiry must prevent a later read from
  // starting and must not discard the other branch's completed evidence.
  let timer, expired = false;
  const remainingBudget = () => {
    const remaining = deadlineAt - budgetNow();
    if (expired || remaining <= 0) throw unavailable();
    return remaining;
  };
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(unavailable()); }, Math.max(0, deadlineAt - budgetNow()));
  });
  const withinBudget = operation => Promise.race([
    Promise.resolve().then(() => { remainingBudget(); return operation(); }), deadline,
  ]);
  const fixedRead = async sql => {
    const read = await readWithPostingChecks(sql, query => withinBudget(() => env.DB.prepare(query).all()));
    if (read?.success === false || !Array.isArray(read?.results) || read.results.length > 1000) throw unavailable();
    return read.results;
  };
  const cleanRead = async () => {
    // Decide in SQL before building an expensive snapshot that would be
    // discarded. Small in-window books retain the full classifier and its
    // earlier processor context, even when older recorded history is large.
    const count = await fixedRead(`SELECT count(*) AS n FROM (SELECT 1 FROM main.fin_transactions mq_input
      WHERE removed_at IS NULL AND superseded_by_id IS NULL AND pending=0 AND posted_on BETWEEN '${result.window.from}' AND '${through}'
      AND ${moneyLedgerScopeSql('fin_transactions', 'mq_input', environment)} LIMIT 10001)`);
    let query;
    if (count[0]?.n > 10000) query = { complete: false };
    else {
      try { query = await withinBudget(() => queryMoney(env, { sql: overviewSql(result.window.from, through), max_rows: 1000 }, {
      ...queryOptions, maxSnapshotRows:queryOptions.maxScanRows ?? 10000, timeoutMs: remainingBudget(), now: () => instant, pendingQuestion:false,
      overflowWindow: { from: result.window.from, to: through },
      confidenceScope: { from: result.window.from, to: through, filters: {}, currenciesSeparated: true } }));
    } catch (failure) {
      if (!['MONEY_QUERY_SCAN_LIMIT','MONEY_QUERY_HISTORY_LIMIT','MONEY_QUERY_TOO_HEAVY'].includes(failure?.code)) throw failure;
      query = { complete: false };
      }
    }
    if (query.complete === false) {
      // Fixed aggregation keeps the entire source in SQLite. No partial
      // transaction snapshot or per-row type certificates cross this boundary.
      // Gross movements need no transfer or processor pairing. Never label
      // these unclassified dollars as income, expense or deduplicated totals.
      const rows = await fixedRead(`WITH ${cleanMoneyCtes(null, false, environment, instant)} ${overviewSql(result.window.from, through, true)}`);
      query = { rows, confidence: unknownMoneyConfidence(
          'Monthly gross posted movements were aggregated from every recorded posted row in the monthly window after approved account-link precedence. Transfer, refund, repayment, processor and possible duplicate classifications were not certified; the entire returned gross in/out amounts are unclassified. Missing or unreadable history has unknown dollar impact.',
          'Read the supporting accounts and periods with bounded money queries or statements to verify duplicate feeds and classify income/expense, transfers, refunds, repayments and earlier processor activity. Check confirmed date coverage and current bank sync.'), grossOnly: true };
    }
    if(query.truncated)throw unavailable();
    const accounts = [], olderCopies = [];
    for (const row of query.rows) {
      const value = JSON.parse(row.value);
      if (row.section === 'account') {
        const evidence=query.evidence?.accounts?.find(a=>a.tenant_id===value.tenant_id && a.account_slug===value.account_slug);
        // Saved under the UTC day of the check. No bank history reaches past the owner's today.
        const covered_to=value.covered_to>result.today ? result.today : value.covered_to;
        accounts.push({...value,covered_to,history_holes:evidence?.history_holes || []});
      }
      else if (row.section === 'account_month') {
        const month = months.find(m => m.month === value.month);
        if (!month) throw unavailable();
        delete value.month; (month.accounts ||= []).push(value);
      }
      else if (row.section === 'month') {
        const month = months.find(m => m.month === value.month);
        if (!month) throw unavailable();
        const possible = query.monthly_moves?.get(JSON.stringify([value.month, value.currency]));
        if (possible) value.possible_moves = possible;
        delete value.month; month.totals.push(value);
      } else if (row.section === 'older_copies') olderCopies.push(value);
      else throw unavailable();
    }
    if (olderCopies.length) query.confidence.caveats = importedCopyNotes({ accounts: accounts.map(a => ({ ...a, mask: a.last4 })), excluded: olderCopies })
      .map(why => ({ code: 'feed_replaces_import', why }));
    const currencies = new Set(accounts.map(a => a.currency));
    for (const month of months) for (const total of month.totals) currencies.add(total.currency);
    for (const month of months) {
      if (!month.part) delete month.from;
      delete month.part;
      for (const currency of currencies) if (!month.totals.some(total => total.currency === currency)) month.totals.push({
        currency, money_in_minor: 0, money_out_minor: 0, income_minor: 0, expense_minor: 0,
        estimated_in_minor: 0, estimated_out_minor: 0, row_count: 0,
      });
      month.totals.sort((a, b) => a.currency.localeCompare(b.currency));
    }
    return { accounts, windowed: Boolean(query.window), confidence: query.confidence, grossOnly: query.grossOnly };
  };
  const inventoryRead = async () => {
    const rows = await fixedRead(connectionSql(environment, instant));
    return rows.map(raw => {
      const a = applyAccountKindReview(raw);
      // Only these reviewed fields may leave the trusted private projection.
      return { tenant_id: a.tenant_id, account_slug: a.account_slug, label: a.label, bank: a.institution || undefined, last4: shownDigits(a.mask, a.label),
        kind: a.account_kind, provider_kind: a.provider_account_kind, role: a.balance_role,
        kind_review_state: a.account_kind_review?.state || 'unreviewed',
        kind_balance_conflict: Boolean(a.account_kind_balance_conflict), currency: a.currency,
        status: a.status, feed_mode: a.feed_mode, opened_on: a.opened_on, closed_on: a.closed_on, history: JSON.parse(a.history_json),
        connected: a.connected === 1, last_sync: bankAnswer(a.bank_answer)?.answered_at ?? (verifiedMoneySyncInstant(a.last_sync, instant) === null ? null : a.last_sync),
        coverage_available: false, row_count: null, gaps: null };
    });
  };
  let clean, inventory;
  try { [clean, inventory] = await Promise.allSettled([cleanRead(), inventoryRead()]); }
  finally { clearTimeout(timer); }
  const windowed = clean.status === 'fulfilled' && clean.value.windowed;
  const key = a => JSON.stringify([a.tenant_id, a.account_slug]);
  if (clean.status === 'fulfilled') {
    result.confidence = clean.value.confidence;
    if (clean.value.grossOnly) {
      result.measure = 'unclassified_posted_movements';
      // Fixed columns avoid repeating six field names for each account/month.
      result.monthly_account_columns = ['tenant_id','account_slug','currency','money_in_minor','money_out_minor','row_count'];
      for (const month of months) {
        month.accounts ||= [];
        for (const account of clean.value.accounts) if (!month.accounts.some(a => a.tenant_id === account.tenant_id && a.account_slug === account.account_slug && a.currency === account.currency))
          month.accounts.push({ ...account, money_in_minor: 0, money_out_minor: 0, row_count: 0 });
        month.accounts = month.accounts.map(a => result.monthly_account_columns.map(k => a[k]));
      }
      result.limitations.push({ scope: 'classification', code: 'MONEY_OVERVIEW_UNCLASSIFIED',
        text: 'Gross posted amounts are available for every month. Income/expense classification and possible duplicate removal need verification; use the monthly gross in/out amounts as the unclassified dollar exposure, not as income or spending.' });
    }
    result.months = months;
    result.accounts = clean.value.accounts.map(a => ({ ...a, provider_kind: a.kind, kind: null,
      kind_review_state: 'unavailable', connected: null, coverage_available: true,
      gaps: [...gapsFor(a, result.window.from, through),...(a.history_holes || [])] }));
  } else {
    const code = ['MONEY_QUERY_SCAN_LIMIT', 'MONEY_QUERY_TIMEOUT', 'MONEY_QUERY_UNAVAILABLE'].includes(clean.reason?.code)
      ? clean.reason.code : 'MONEY_OVERVIEW_UNAVAILABLE';
    result.limitations.push({ scope: 'clean_coverage_and_monthly_totals', code,
      text: code === 'MONEY_QUERY_SCAN_LIMIT'
        ? 'Could not read clean account coverage and monthly totals because transaction history exceeds the scan budget. The missing history may include earlier processor activity needed to classify payouts. Its dollar impact is unknown.'
        : 'Could not read clean account coverage and monthly totals. Their dollar impact is unknown.' });
  }
  if (inventory.status === 'fulfilled') {
    const byAccount = new Map((result.accounts || []).map(a => [key(a), a]));
    for (const a of inventory.value) {
      const covered = byAccount.get(key(a));
      byAccount.set(key(a), { ...covered, ...a, ...(covered ? { coverage_available: true, row_count: covered.row_count, gaps: covered.gaps } : {}) });
    }
    result.accounts = [...byAccount.values()];
    if (clean.status === 'fulfilled' && (result.accounts.length !== clean.value.accounts.length || result.accounts.some(a => a.kind_review_state === 'unavailable')))
      result.limitations.push({ scope: 'account_inventory', code: 'MONEY_OVERVIEW_UNAVAILABLE', text: 'Account inventory changed between reads. Some account coverage or kinds could not be verified; dollar impact is unknown.' });
  } else result.limitations.push({ scope: 'account_inventory', code: 'MONEY_OVERVIEW_UNAVAILABLE',
    text: 'Could not read the reviewed account kinds and connection inventory. Connection status and effective kinds are unknown; dollar impact is unknown.' });
  for (const a of result.accounts || []) {
    a.account_start = moneyAccountStart(a);
    if (a.coverage_available) a.gaps = [...gapsFor(a, result.window.from, through),...(a.history_holes || [])];
  }
  result.accounts?.sort((a, b) => a.tenant_id.localeCompare(b.tenant_id) || a.account_slug.localeCompare(b.account_slug));
  result.status = result.limitations.length ? 'partial' : 'complete';
  result.confidence ||= unknownMoneyConfidence();
  // Inventory and coverage are independent reads. A later loss of coverage or
  // connection cannot inherit a High score from the earlier clean snapshot.
  for (const a of result.accounts || []) {
    const label = `Account ending ${/^\d{4}$/.test(a.last4) ? a.last4 : '(last four unknown)'}`;
    const addGap = (reason, fix, cap) => {
      if (!result.confidence.reasons.some(r => r.includes(label) && r.includes(reason)))
        result.confidence = limitMoneyConfidence(result.confidence, `${label}: ${reason}`, `${label}: ${fix}`, cap);
    };
    // The overview counts posted rows only, so a feed that does not collect
    // pending is named without dropping the posted totals below High.
    if (a.pending_collection === 'not_collected') addGap('pending not collected by this feed; posted totals exclude pending; amount unknown.',
      'Check current pending entries at the bank, or connect a feed that collects pending transactions.', 95);
    if (a.connected !== true) addGap('connection is not verified by the overview inventory.',
      `Verify the account connection and complete history for ${result.window.from} through ${through}.`, 69);
    if (!a.coverage_available) addGap('clean coverage is unavailable.',
      `Read and confirm history for ${result.window.from} through ${through}; missing dollar impact is unknown.`, 69);
    if (windowed) addGap(`history before ${result.window.from} was not read; a feed gap that starts before the window cannot be checked.`,
      `Compare statements around ${result.window.from} for this account; missing dollar impact is unknown.`, 89);
    for (const gap of a.gaps || []) addGap(`${gap.from} through ${gap.to}`,
      `Supply and confirm complete history for ${gap.from} through ${gap.to}; missing dollar impact is unknown.`, 89);
    for (const [field, cap] of [['unreadable_rows', 69], ['unconfirmed_rows', 89], ['possible_duplicate_count', 89]])
      if (a[field] > 0) addGap(`${a[field]} ${field.replaceAll('_', ' ')} observed in the overview.`,
        `Compare the affected rows with statements for ${result.window.from} through ${through}; unresolved dollar impact is unknown.`, cap);
  }
  for (const limitation of result.limitations) result.confidence = limitMoneyConfidence(result.confidence, limitation.text,
    'Read the unavailable ' + limitation.scope.replaceAll('_', ' ') + ' and verify its accounts, dates and dollar impact.');
  if (result.time_zone_basis !== 'configured') result.confidence = limitMoneyConfidence(result.confidence,
    'The owner calendar uses a UTC fallback; the requested local dates are unverified.', 'Configure the owner time zone and verify the requested period.');
  const [bankTieOut, balances] = await Promise.all([readBankBalanceChecks(env,{now:instant}),
    latestBalances(env, { accounts: result.accounts || [], now: instant })]);
  const accountNotes = describeAccounts(result, balances, env);
  result.bank_tie_out = moneyBankBalanceChecks(bankTieOut);
  const unresolvedTieOut = bankTieOut.checks.filter(bankComparisonUnresolved);
  if (unresolvedTieOut.length)
    result.confidence = limitMoneyConfidence(result.confidence,bankComparisonReason(bankTieOut.checks),'Compare the bank balance and posted transactions for this account.',69);
  if (result.bank_tie_out.unavailable) result.confidence = limitMoneyConfidence(result.confidence,
    result.bank_tie_out.coverage_text,'Read the daily bank balance comparison.',69);
  result.next_step = MONEY_OVERVIEW_NEXT_STEP;
  // Each limit above rebuilds the confidence without its caveats. Put back the
  // lines about older copies and the owner question; they end the coverage text.
  const feedLines = (clean.value?.confidence.caveats || []).filter(c => c.code === 'feed_replaces_import');
  if (feedLines.length) result.confidence = { ...result.confidence, caveats: feedLines };
  // queryMoney's evidence_score gap joins the reasons/missing arrays into a
  // second prose copy. The same projection is already used for money-query
  // MCP replies. Retain all scores, reasons, repairs and measured risk gaps;
  // removing this copy keeps an ordinary overview from becoming a huge reply.
  if (Array.isArray(result.confidence.gaps)) result.confidence = { ...result.confidence,
    gaps: result.confidence.gaps.filter(gap => gap.code !== 'evidence_score') };
  result.confidence = shortenUncertainAmounts(result.confidence);
  // Quantified uncertainty was carried after the old badge. Retain those
  // amounts and repair evidence even though the score itself is now internal.
  const withDataLabel = coverage => result.data_label ? 'The Plaid figures are ' + result.data_label + '.\n' + coverage : coverage;
  const coverage = withDataLabel(coverageText(result, windowed));
  result.coverage_text = ownerOutputText([coverage, ownerEvidenceNote(result.confidence, coverage)].filter(Boolean).join('\n'));
  result.confidence_text = confidenceText(result.confidence);
  // Keep detailed coverage for small account inventories, in a chat only as
  // long as it can be read there in one piece.
  const limit = result.accounts?.length > 8 ? 24000 : forChat ? OVERVIEW_DETAIL_MAX_BYTES : Infinity;
  let named;
  if (result.accounts && new TextEncoder().encode(JSON.stringify(result)).byteLength > limit) {
    const { reasons, missing } = result.confidence;
    result.coverage_detail = 'summary';
    result.coverage_text = ownerOutputText(withDataLabel(compactCoverage(result, windowed)));
    result.confidence_text = overviewConfidenceText(result.confidence);
    // The compact lines count accounts without naming them. A chat gets the lines with their accounts where that is
    // not longer. What the owner corrected is added behind these lines later, and stays there.
    const counted = [result.confidence.reasons.length, result.confidence.missing.length];
    named = confidence => ({ ...confidence, reasons: [...reasons, ...confidence.reasons.slice(counted[0])], missing: [...missing, ...confidence.missing.slice(counted[1])] });
  }
  const left = [];
  if (asked.from < result.window.from) left.push(`Only the newest twelve months are listed. ${period(asked.from, dayAfter(result.window.from, -1))} is left out. Ask for those days on their own.`);
  if (asked.to > result.today) left.push(`The amounts run through today. The days after ${date(result.today)} are still to come.`);
  if (left.length) result.not_shown = left;
  const feedNotes = (result.confidence.caveats || []).filter(c => c.code === 'feed_replaces_import').map(c => c.why);
  feedNotes.unshift(...accountNotes);
  if (feedNotes.length) result.coverage_text += '\n' + feedNotes.join('\n');
  const reply = await withOwnerCorrections(env,result,{notes:{from:result.window?.from,to:through}});
  if (!forChat) return reply;
  const short = fitOverview(reply, named);
  // The reasons stand beside it. One line is enough here, as in a large book.
  short.confidence_text ??= overviewConfidenceText(short.confidence);
  return short;
}

export function validateOverviewArguments(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !Object.hasOwn(MONEY_DAY_ARGUMENTS, key))) throw invalid();
}

export async function handleMoneyOverview(env, request, { waitUntil } = {}) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
  try {
    if (request.method !== 'POST') return new Response(JSON.stringify({ ...unavailableMoneyOverview(), error: 'Use a private JSON POST body.' }), { status: 405, headers });
    let body;
    try { body = await request.json(); } catch { throw invalid(); }
    validateOverviewArguments(body);
    return new Response(JSON.stringify(await overviewMoney(env, { waitUntil, forChat: true, days: body })), { headers });
  } catch (e) {
    if (e?.code === 'MONEY_OVERVIEW_INVALID') return new Response(JSON.stringify({
      ...unavailableMoneyOverview(), code: 'MONEY_OVERVIEW_INVALID', error: OVERVIEW_ARGUMENTS_TEXT,
    }), { status: 400, headers });
    return new Response(JSON.stringify(unavailableMoneyOverview()), { headers });
  }
}
