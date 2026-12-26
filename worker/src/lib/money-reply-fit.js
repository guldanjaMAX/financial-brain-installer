// Keeps the money overview readable inside the chat. A chat program moves a
// reply of more than 50,000 characters into a file nobody opens, and the owner
// then hears only that the overview is too large. What an owner asks about
// first stays: the accounts with their balances and the newest months. What is
// left out is counted and named, with the words that bring it back.
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { moneyBankAccount, moneyPresentation } from './money-format.js';
import { removedBalanceText } from './bank-balance-scope.js';
import { monthsInDollars } from './money-in-dollars.js';
import { replyOnce } from './money-reasons-once.js';

// Above this the overview of a few busy accounts uses the short form too.
export const OVERVIEW_DETAIL_MAX_BYTES = 20_000;
// The phone reply carries the same data twice, as text and as data.
const REPLY_MAX_BYTES = 49_800;
// One sentence for each uncertain amount is fine for a few of them.
const AMOUNTS_IN_SENTENCES = 30, LARGEST_NAMED = 8;
const ONE_ACCOUNT = 'Ask about one account to see its checks.';

const bytes = text => new TextEncoder().encode(text).byteLength;
const key = row => JSON.stringify([row.tenant_id, row.account_slug]);
const plural = (count, one, many = one + 's') => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
const listed = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** Puts the balances and the word "empty" on the accounts. Returns what the owner should read about them. */
export function describeAccounts(result, balances, env) {
  const accounts = result.accounts || [], lines = [];
  for (const account of accounts) {
    const held = balances?.get(key(account));
    if (held?.removed) {
      (result.removed ??= []).push(held.removed);
      lines.push(removedBalanceText(held.removed, moneyPresentation({ now: result.today + 'T12:00:00Z', timeZone: 'UTC' }).date));
    } else Object.assign(account, held);
  }
  if (accounts.length && !balances) lines.push('The saved account balances could not be read just now. Ask again for the balances in a minute.');
  // "Nothing in these twelve months" is not "nothing". The first posting on
  // record decides, for both entries of one approved account together. A
  // connection that may see only some records cannot tell, so it says nothing.
  const whole = account => account.account_identity ?? key(account);
  const used = new Set(accounts.filter(account => !account.coverage_available || !account.history || account.history.first_posted ||
    account.row_count > 0 || account.pending_rows > 0 || account.unreadable_rows > 0).map(whole));
  const empty = env[CONNECTOR_READ_SCOPE] ? [] : accounts.filter(account => !used.has(whole(account)));
  for (const account of empty) account.empty = true;
  if (empty.length) {
    const names = empty.slice(0, 10).map(({ bank, label, last4 }) => moneyBankAccount({ institution: bank, label, mask: last4 }));
    if (empty.length > names.length) names.push(plural(empty.length - names.length, 'more account'));
    lines.push(`Empty so far, no transactions are saved: ${listed(names)}.` + (empty.some(account => account.feed_mode === 'live') ? ' A newly linked bank may still be loading.' : ''));
  }
  return lines;
}

// The evidence check writes the same long sentence once for every uncertain
// amount. In a year of ordinary postings that alone is several hundred
// thousand characters. Say it once, with how many there are and the largest.
const UNCERTAIN = /^([A-Z]{3}) \$?([\d,]+(?:\.\d+)?) for ([\s\S]*?) has no complete party type certificate: /;
const UNCERTAIN_CODE = 'party_type_certificate_unproved';

export function shortenUncertainAmounts(confidence) {
  const amounts = new Map(), others = [];
  for (const reason of confidence.reasons) {
    const match = UNCERTAIN.exec(reason);
    if (!match) { others.push(reason); continue; }
    const [, currency, digits, party] = match;
    amounts.set(currency, [...(amounts.get(currency) || []), { size: Number(digits.replaceAll(',', '')), text: currency === 'USD' ? '$' + digits : `${currency} ${digits}`,
      party: party === 'an unresolved party' ? '' : ` (${party.replace(/\s+/g, ' ').trim().slice(0, 40)})` }]);
  }
  if (confidence.reasons.length - others.length <= AMOUNTS_IN_SENTENCES) return confidence;
  const lines = [...amounts].map(([currency, items]) => {
    items.sort((a, b) => b.size - a.size);
    const named = items.slice(0, LARGEST_NAMED), rest = items.length - named.length;
    return `${plural(items.length, `${currency} amount`)} ${items.length === 1 ? 'is' : 'are'} not certain yet: it is not clear who was paid or what for. ` +
      `${rest ? 'The largest are' : 'They are'} ${listed(named.map(item => item.text + item.party))}.` +
      (rest ? ` The other ${rest.toLocaleString('en-US')} are ${items[LARGEST_NAMED].text} or less each.` : '') + ' They are counted as they are.';
  });
  const kept = gaps => gaps?.filter(gap => gap.code !== UNCERTAIN_CODE);
  return { ...confidence, reasons: [...lines, ...others], ...(confidence.gaps && { gaps: kept(confidence.gaps) }),
    ...(confidence.selection_gaps && { selection_gaps: kept(confidence.selection_gaps) }) };
}

/** Keeps the lines that fit, those with an amount first, in their old order. Counts the rest. */
export function fitLines(items, maxBytes, more, first = /\d\.\d\d\b/) {
  const order = [...items.keys()].sort((a, b) => first.test(items[b]) - first.test(items[a]) || a - b), kept = new Set();
  let size = 0;
  for (const index of order) if (size + bytes(items[index]) <= maxBytes) { kept.add(index); size += bytes(items[index]); }
  return kept.size === items.length ? items
    : [...items.filter((_, index) => kept.has(index)), `${plural(items.length - kept.size, 'more line')} not listed. ${more}`];
}

// What a long query answer gives up first: the limits a second time (as one
// text and as data), examples the ledger still has, sentences after the first
// ones, then date ranges after the first ones of each account. Figures,
// accounts and what was not read always stay.
const EVIDENCE_LIMITS = [{}, {}, { reasons: 6000, missing: 4000 }, { reasons: 3000, missing: 1500 }, { reasons: 3000, missing: 1500, dates: 3 }];
export const EVIDENCE_STEPS = EVIDENCE_LIMITS.length;
export function shortenEvidence({ confidence_text, ...input }, step) {
  if (!step) return { ...input, confidence: shortenUncertainAmounts(input.confidence) };
  const { dates = Infinity, ...lines } = EVIDENCE_LIMITS[step], result = { ...input };
  const first = (ranges, more) => ranges.length > dates + 1 ? [...ranges.slice(0, dates), more(ranges.length - dates)] : ranges;
  const { selection_gaps, gaps, ...confidence } = input.confidence, critical = gaps?.filter(gap => gap.code === 'input_incomplete');
  for (const field of ['reasons', 'missing']) confidence[field] = fitLines(confidence[field], lines[field] ?? Infinity, ONE_ACCOUNT);
  result.confidence = { ...confidence, ...(critical?.length && { gaps: critical }) };
  if (Array.isArray(input.bank_history_gaps)) result.bank_history_gaps = input.bank_history_gaps.map(gap =>
    gap.dates ? { ...gap, dates: first(gap.dates, count => `${count} more date ranges`) } : gap);
  if (!input.evidence) return result;
  const { rows, ...movements } = input.evidence.excluded_movements || {};
  result.evidence = { ...input.evidence, ...(rows && { excluded_movements: { ...movements, truncated: true, note: movements.note.split(' The supporting list is partial.')[0] +
    ' The rows are not listed here. Read ordered txn rows for these money_kind values in the same accounts and dates to see them.' } }) };
  // Every silent stretch is among the unverified dates already.
  if (input.evidence.accounts) result.evidence.accounts = input.evidence.accounts.map(({ history_holes, ...account }) => {
    const ranges = account.unverified_dates || [], known = new Set(ranges.map(range => JSON.stringify(range)));
    const others = history_holes?.filter(range => !known.has(JSON.stringify(range)));
    return { ...account, ...(account.unverified_dates && { unverified_dates: first(ranges, more_ranges => ({ more_ranges })) }), ...(others?.length && { history_holes: others }) };
  });
  return result;
}

// Tried in this order until the reply fits. What one short question brings back
// goes first. The accounts with their balances and the newest months go last.
const LEVELS = [{}, { lines: 6000 }, { lines: 6000, accountMonths: 9 }, { lines: 6000, accountMonths: 6 }, { lines: 6000, accountMonths: 3 }, { lines: 6000, accountMonths: 0 },
  { lines: 2000, accountMonths: 0 }, { lines: 2000, accountMonths: 0, months: 6 }, { lines: 2000, accountMonths: 0, months: 3 }];

function shape(full, { lines = Infinity, accountMonths = Infinity, months = Infinity, accounts = Infinity }) {
  const result = { ...full }, left = [...(full.not_shown ?? [])], one = ONE_ACCOUNT;
  // The bank comparison and the limitations are said twice. Keep the copy that the guide names.
  const comparison = (full.bank_tie_out?.coverage_text || '').split('\n'), said = new Set([...comparison, ...(full.limitations || []).map(({ text }) => text)]);
  result.coverage_text = [...full.coverage_text.split('\n').filter(line => !said.has(line)), 'The bank comparison is in bank_tie_out.'].join('\n');
  if (full.bank_tie_out) result.bank_tie_out = { ...full.bank_tie_out, coverage_text: fitLines(comparison, lines, one, /Off by|difference/).join('\n') };
  const confidence = { ...full.confidence };
  for (const field of ['reasons', 'missing']) confidence[field] = fitLines(confidence[field], lines, one);
  for (const field of ['gaps', 'selection_gaps']) if (confidence[field] && bytes(JSON.stringify(confidence[field])) > lines) {
    left.push(`${plural(confidence[field].length, 'measured risk')} (${field}) not listed. ${one}`);
    delete confidence[field];
  }
  result.confidence = confidence;
  const newest = full.months?.slice(-months) ?? [], { period } = moneyPresentation({ now: full.today + 'T12:00:00Z', timeZone: 'UTC' });
  if (newest.length < full.months?.length) {
    left.push(`Earlier months (${period(full.months[0].from ?? full.months[0].month + '-01', full.months.at(-newest.length - 1).through)}) are not listed. Ask for more months: brain_money_query on txn, grouped by month.`);
    result.months = newest;
  }
  // Nothing is sorted by kind in a large book, so there the estimated amounts are the same amounts again.
  const again = total => total.estimated_in_minor === total.money_in_minor && total.estimated_out_minor === total.money_out_minor;
  if (full.monthly_account_columns && newest.every(({ totals }) => totals.every(again))) {
    left.push('estimated_in_minor and estimated_out_minor are left out, they equal money in and money out.');
    result.months = newest.map(month => ({ ...month, totals: month.totals.map(({ estimated_in_minor, estimated_out_minor, ...total }) => total) }));
  }
  if (full.monthly_account_columns && accountMonths < newest.length) {
    left.push(`Amounts per account and month are ${accountMonths ? `listed for the newest ${accountMonths} months only` : 'not listed'}. For others: brain_money_query on txn, grouped by account and month.`);
    result.months = result.months.map((month, index) => { const { accounts: rows, ...totals } = month; return index < newest.length - accountMonths ? totals : month; });
    if (!accountMonths) delete result.monthly_account_columns;
  }
  if (full.accounts?.length > accounts) {
    const known = index => Boolean(full.accounts[index].balance);
    const kept = new Set([...full.accounts.keys()].sort((a, b) => known(b) - known(a) || a - b).slice(0, accounts));
    result.accounts = full.accounts.filter((_, index) => kept.has(index));
    left.push(`${plural(full.accounts.length - accounts, 'more account')} of ${full.accounts.length} not listed. For all of them: brain_money_query with {"preset":"balances"}.`);
  }
  return dressed(left.length ? { ...result, not_shown: left } : result);
}
const dressed = result => { const in_dollars = monthsInDollars(result.months ?? []); return in_dollars ? { in_dollars, ...result } : result; };

/**
 * Shortens step by step until the reply fits. Every cut is counted and says how to see the rest.
 * Then each reason is said once. named() gives the lines that still name their accounts.
 */
export function fitOverview(full, named) {
  const size = result => { const text = JSON.stringify(result); return bytes(text) + bytes(JSON.stringify(text)); }, fits = result => size(result) <= REPLY_MAX_BYTES;
  if (fits(dressed(full))) {
    const short = replyOnce(dressed(full)), withAccounts = named && replyOnce(dressed({ ...full, confidence: named(full.confidence) }));
    return withAccounts && size(withAccounts) <= size(short) ? withAccounts : short;
  }
  for (const level of LEVELS) { const result = shape(full, level); if (fits(result)) return replyOnce(result); }
  let low = 0, high = full.accounts?.length ?? 0;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(shape(full, { ...LEVELS.at(-1), accounts: middle }))) low = middle; else high = middle - 1;
  }
  return replyOnce(shape(full, { ...LEVELS.at(-1), accounts: low }));
}
