import { unknownMoneyConfidence } from './money-confidence.js';
import { isoDay, shiftDay, moneyDateRange } from './money-query-budget.js';

const fields = new Set(['preset', 'measure', 'period', 'period_from', 'period_to', 'account_slugs', 'time_zone', 'include_coverage']);
const columns = { received: 'income_minor', spent: 'expense_minor', deposits: 'amount_minor' };
const detail = 'Ask to see the transactions behind this total.';

function summaryPeriod(body, today) {
  const { period, period_from: from, period_to: to } = body;
  if (period === undefined) return isoDay(from) && isoDay(to) && from <= to ? { from, to } : null;
  if (from !== undefined || to !== undefined) return null;
  const year = today.slice(0, 4), monthStart = today.slice(0, 7) + '-01';
  switch (period) {
    case 'this_month': return { from: monthStart, to: today };
    case 'last_month': {
      const end = shiftDay(monthStart, -1);
      return { from: end.slice(0, 7) + '-01', to: end };
    }
    case 'this_year': return { from: year + '-01-01', to: today };
    case 'last_year': {
      const end = shiftDay(year + '-01-01', -1);
      return { from: end.slice(0, 4) + '-01-01', to: end };
    }
    default: return null;
  }
}

export function prepareMoneySummary(body, asOf) {
  body = moneyDateRange(body);
  if (!body) return null;
  const period = summaryPeriod(body, asOf.date);
  const { measure, account_slugs, time_zone } = body;
  if (!period || !Object.keys(body).every(key => fields.has(key)) || typeof measure !== 'string' || !Object.hasOwn(columns, measure) ||
      (body.include_coverage !== undefined && typeof body.include_coverage !== 'boolean') ||
      (time_zone !== undefined && typeof time_zone !== 'string') ||
      (account_slugs !== undefined && (!Array.isArray(account_slugs) || !account_slugs.length ||
        account_slugs.length > 50 || account_slugs.some(slug => typeof slug !== 'string' || !slug.trim() || slug.length > 200)))) return null;
  const { from, to } = period;
  const column = columns[measure];
  // Both directions use unsigned amounts. Count only positive postings, including
  // inflows that do not contribute to income. The example reuses this predicate.
  const deposits = measure === 'deposits';
  const filter = deposits ? "direction='inflow' AND amount_minor>0" : `${column}<>0`;
  const predicate = `posted_on BETWEEN '${from}' AND '${to}' AND ${filter}`;
  const count = deposits ? 'COUNT(*) AS deposit_count,' : '';
  const sql = `SELECT tenant_id,side,currency,${count}SUM(${column}) AS cents FROM txn WHERE ${predicate} GROUP BY tenant_id,side,currency ORDER BY tenant_id,side,currency`;
  return { measure, period, asOf, column, predicate, includeCoverage: body.include_coverage === true,
    query: { sql, period_from: from, period_to: to,
      account_slugs, time_zone, max_rows: 1000,
      ...(!deposits && { measure: measure === 'received' ? 'net_receipts' : 'posted_spending' }) } };
}

function cleanAccount(account, reasons) {
  return account.period_verified && account.side !== 'unassigned' && !account.unverified_dates.length &&
    !account.uncertain.first_row && !account.uncertain.inflow_minor && !account.uncertain.outflow_minor &&
    account.pending.amount_known && account.pending.rows === 0 && account.pending.stale.rows === 0 &&
    !account.excluded.length && !account.lifecycle_conflicts.length && !account.history_holes.length &&
    !account.unreadable.length && !account.unconfirmed_rows && !account.possible_duplicate_minor && !account.same_account_repeat_minor &&
    !reasons.some(reason => {
      if (account.last4) return reason.includes(`Account ${account.last4}`) || reason.includes(`ending ${account.last4}`);
      return account.label && reason.includes(`(${account.label}`);
    });
}

export function moneySummaryReply(summary, result, example) {
  const { confidence, evidence, rows, complete, truncated, certificate, as_of, data_label } = result;
  const flagged = [], names = [];
  const accounts = evidence.accounts;
  for (const account of accounts) {
    if (!cleanAccount(account, confidence.reasons)) {
      flagged.push(account);
      continue;
    }
    const { account_slug, label, bank, last4, tenant_id, side, currency, stated_from, stated_through } = account;
    const name = label && label !== account_slug ? `${label} (${account_slug})` : account_slug;
    const scope = [bank, last4 || 'last 4 not recorded', tenant_id, side, currency].filter(Boolean);
    if (stated_from !== summary.period.from || stated_through !== summary.period.to) scope.push(`${stated_from} through ${stated_through}`);
    names.push(`${name}, ${scope.join(', ')}`);
  }
  const missing = [...new Set(summary.query.account_slugs)].filter(slug => !accounts.some(account => account.account_slug === slug));
  const { level, percent, reasons, missing: checks, gaps, caveats } = confidence;
  const disclosures = [...(caveats ?? [])];
  if (missing.length) disclosures.push({ code: 'requested_accounts_unverified',
    why: 'Some requested accounts could not be verified. Their dollar impact is unknown.' });
  return { preset: 'summary',
    ...(confidence.caveats?.some(c=>c.code==='feed_replaces_import') && {feed_replacement_notes:confidence.caveats.filter(c=>c.code==='feed_replaces_import').map(c=>c.why)}),
    measure: summary.measure, period: summary.period,
    as_of: { local_date: as_of.local_date, time_zone: as_of.time_zone, ...(summary.includeCoverage && { basis: as_of.basis }) },
    // Use only the same scoped evidence as the headline. No second ledger read.
    ...(summary.includeCoverage && {
      bank_tie_out: result.bank_tie_out,
      bank_history_gaps: result.bank_history_gaps ?? [],
      ...(evidence.excluded_movements && { excluded_movements: evidence.excluded_movements }),
    }),
    ...(data_label && { data_label }),
    rows, row_count: rows.length, complete, truncated,
    ...(result.possible_moves_minor && { possible_moves_minor: result.possible_moves_minor }),
    ...(result.possible_overstatement && { possible_overstatement: result.possible_overstatement }),
    ...(result.possible_income && { possible_income: result.possible_income }),
    ...(evidence.deposit_parts && { deposit_parts: evidence.deposit_parts }),
    evidence: { covered: { count: names.length, names }, accounts: flagged,
      ...(missing.length && { missing_account_slugs: missing }) },
    confidence: { level, percent, reasons, missing: checks,
      gaps: gaps?.filter(gap => gap.code !== 'evidence_score') ?? [], ...(disclosures.length && { caveats: disclosures }) },
    example, certificate: certificate ? { id: certificate.id, query: certificate.query } : null, next_step: detail };
}

export function unavailableMoneySummary(body, summary, code = 'MONEY_QUERY_UNAVAILABLE') {
  const invalid = code === 'MONEY_QUERY_INVALID';
  const period = summary?.period ?? null;
  const missing = invalid ? 'Choose deposits, received or spent and give one period or two calendar dates.'
    : 'A complete bank read or statements for the requested dates would help verify the amount.';
  const confidence = unknownMoneyConfidence('The amount is still unknown because the bank read did not complete.', missing);
  const requested = Array.isArray(body.account_slugs) ? body.account_slugs.filter(slug => typeof slug === 'string') : [];
  return { preset: 'summary', measure: typeof body.measure === 'string' && Object.hasOwn(columns, body.measure) ? body.measure : null, period,
    ...(summary && { as_of: { local_date: summary.asOf.date, time_zone: summary.asOf.time_zone } }),
    status: 'partial', code, rows: null, row_count: null, complete: false, truncated: false,
    evidence: { covered: { count: 0, names: [] }, accounts: [], ...(requested.length && { missing_account_slugs: requested }) },
    confidence, example: null, certificate: null, next_step: missing,
    answer: 'The amount is still unknown.\n' +
      `Coverage: ${period ? `${period.from} through ${period.to}. ` : ''}The bank rows for the requested accounts could not be verified.\n` +
      'Missing or counted twice: amount not known yet.\n' +
      'Estimates: There is no supported estimate yet.\n' +
      `How to check: ${missing}` };
}
