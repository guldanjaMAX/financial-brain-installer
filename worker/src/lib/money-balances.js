// "What is in my account?" answered in one read: every account with its latest
// saved balance in dollars, the moment it was read on the owner's own clock,
// and ready totals for cash and for what is owed. The observation order and
// the sign rules are those of the guide's Balances recipe; a test compares the
// two. Nothing is stored, corrected or guessed here.
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { currentMoneyLinksSql } from './feed-replaces-import.js';
import { removedAccount, removedBalanceText } from './bank-balance-scope.js';
import { positionInputs } from './money-balance-evidence.js';
import { readBalanceRecomputeSnapshot } from './money-balance-recompute.js';
import { unknownMoneyConfidence } from './money-confidence.js';
import { moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { localMomentText, moneyBankAccount, moneyPresentation, moneyText, ownerMoneyDay } from './money-format.js';
import { isoDay } from './money-query-budget.js';
import { localDateFor, MONEY_QUERY_OFFSET_MAX, presetPage } from './money-query-contract.js';

const DAYS = ['period_end', 'period_to', 'through', 'to'];
// The answer rules ask for a period on every money query. Its start, or a page
// size, changes nothing about the balance on one day.
const ACCEPTED = new Set(['preset', ...DAYS, 'period_from', 'from', 'max_rows', 'offset', 'account_slugs', 'time_zone']);
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// A slow side read costs its own words, never the figures it stands beside.
const SIDE_READ_WAIT_MS = 3000;

const balancesSql = (day, slugs) => `WITH latest AS (SELECT x.*,ROW_NUMBER() OVER (PARTITION BY x.tenant_id,x.account_slug
    ORDER BY x.as_of_date DESC,x.recorded_at DESC,x.id DESC) AS place FROM fin_balance_snapshots x
    WHERE date(x.as_of_date,'+0 days')=x.as_of_date AND x.as_of_date<='${day}')
  SELECT a.tenant_id,a.account_slug,a.mask AS account,a.label,a.institution,a.account_kind,a.balance_role,a.status,a.closed_on,a.feed_mode,
    CASE WHEN e.kind IN ('business','property') THEN 'business' WHEN e.kind IN ('person','household') THEN 'personal' ELSE 'unassigned' END AS side,
    COALESCE(b.currency,a.currency) AS currency,b.as_of_date,b.recorded_at,b.id AS observation_id,b.provenance,
    CASE WHEN b.provider_position_minor IS NOT NULL THEN CASE WHEN a.balance_role='liability' THEN -b.provider_position_minor ELSE b.provider_position_minor END
      WHEN EXISTS(SELECT 1 FROM simplefin_account_assignments s WHERE s.tenant_id=b.tenant_id AND ('simplefin-'||substr(s.account_ref,5))=b.account_slug
        AND b.source_feed=('bank-feed:'||s.item_ref)) THEN NULL ELSE b.current_minor END AS current_minor,
    b.available_minor,b.provider_position_minor
  FROM fin_accounts a LEFT JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug AND e.superseded_by_id IS NULL
    LEFT JOIN latest b ON b.tenant_id=a.tenant_id AND b.account_slug=a.account_slug AND b.place=1
  WHERE a.superseded_by_id IS NULL${slugs ? ` AND a.account_slug IN (${slugs.map(slug => `'${slug}'`).join(',') || "''"})` : ''}
  ORDER BY a.tenant_id,a.account_slug`;

// What a balance row cannot say by itself: whether anything was ever saved for
// the account, and which two entries the owner approved as one account.
async function readFacts(env) {
  const environment = moneyPlaidEnvironment(env);
  const { results } = await env.DB.prepare(`WITH mq_base_accounts AS MATERIALIZED (SELECT a.* FROM fin_accounts a
      WHERE a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)})
    SELECT a.tenant_id,a.account_slug,l.account_identity,EXISTS(SELECT 1 FROM fin_transactions t
      WHERE t.tenant_id=a.tenant_id AND t.account_slug=a.account_slug AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
        AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}) AS has_rows
    FROM mq_base_accounts a LEFT JOIN (${currentMoneyLinksSql}) l
      ON l.tenant_id=a.tenant_id AND a.account_slug IN (l.manual_account_slug,l.live_account_slug) LIMIT 1001`).all();
  return new Map(results.map(row => [key(row), row]));
}

function prepare(body, env, now) {
  const clock = localDateFor({ timeZone: body.time_zone || env.BRAIN_TIMEZONE, now });
  const asked = DAYS.map(name => body[name]).find(value => value !== undefined);
  const slugs = body.account_slugs;
  if (!Object.keys(body).every(name => ACCEPTED.has(name)) || (asked !== undefined && !isoDay(asked)) ||
      (body.offset !== undefined && !(Number.isSafeInteger(body.offset) && body.offset >= 0 && body.offset <= MONEY_QUERY_OFFSET_MAX)) ||
      (slugs !== undefined && (!Array.isArray(slugs) || !slugs.length || slugs.length > 50 || slugs.some(slug => typeof slug !== 'string')))) return null;
  const past = asked !== undefined && asked < clock.date;
  // A bank balance is filed under the UTC day it was read. On an American
  // evening that is already tomorrow, and the newest balance would be missed.
  const utcDay = new Date(now).toISOString().slice(0, 10), ahead = !past && utcDay > clock.date;
  const day = past ? asked : ahead ? utcDay : clock.date;
  const known = slugs?.filter(slug => SLUG.test(slug));
  return { past, day, now, slugs, clock, timeZone: clock.time_zone,
    query: { sql: balancesSql(day, known), period_from: day, period_to: day, max_rows: 1000,
      time_zone: ahead ? 'UTC' : clock.time_zone, ...(known?.length && { account_slugs: known }) } };
}

const key = row => JSON.stringify([row.tenant_id, row.account_slug]);
const plural = (count, one, many = one + 's') => `${count} ${count === 1 ? one : many}`;
const listed = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const grouped = (rows, by) => {
  const groups = new Map();
  for (const row of rows) groups.set(by(row), [...(groups.get(by(row)) || []), row]);
  return [...groups.values()];
};
const newestFirst = (a, b) => b.as_of_date.localeCompare(a.as_of_date) || b.recorded_at.localeCompare(a.recorded_at) || b.observation_id - a.observation_id;
const total = rows => {
  const minor = rows.reduce((sum, row) => sum + row.current_minor, 0), text = moneyText(minor, rows[0].currency);
  return { total_minor: text === null ? null : minor, total: text, accounts: rows.length };
};

const CASH = ['checking', 'savings'];
const KINDS = [...CASH, 'card', 'line_of_credit', 'loan', 'investment', 'retirement'];
const DEBT_WORDS = { card: ['card'], loan: ['loan'], line_of_credit: ['line of credit', 'lines of credit'] };
const SIDES = { business: 'business', personal: 'personal', unassigned: 'not marked business or personal' };
const SOURCES = { extracted: 'from a bank statement', owner_stated: 'as you entered it', derived: 'worked out from saved records' };

// The day a balance is from, with the time when the bank link read it.
function readingText(row, { date, now, timeZone, clock }) {
  const day = date(row.as_of_date), moment = row.provenance === 'feed' && clock.configured ? localMomentText(row.recorded_at, { now, timeZone }) : null;
  if (!moment) return day;
  return [row.recorded_at.slice(0, 10), ownerMoneyDay(row.recorded_at, timeZone)?.day].includes(row.as_of_date) ? moment : `${day}, checked ${moment}`;
}

function balanceText({ current_minor: minor, currency, balance_role, account_kind, unclear }) {
  const text = moneyText(minor, currency);
  if (text === null) return null;
  const size = moneyText(Math.abs(minor), currency);
  if (unclear) return `${size}, but the saved file does not say if this is owed or a credit`;
  if (balance_role === 'liability') return minor > 0 ? `you owe ${size}` : minor < 0 ? `${size} credit in your favor` : `${size} owed`;
  return minor < 0 && CASH.includes(account_kind) ? `${text} (overdrawn)` : text;
}

function describeRows(raw, facts, view) {
  const rows = raw.map(row => {
    const fact = facts?.get(key(row)), minor = Number.isSafeInteger(row.current_minor) ? row.current_minor : null;
    return { ...row, current_minor: minor, fact, name: moneyBankAccount({ institution: row.institution, label: row.label, mask: row.account }),
      closed: row.status === 'closed' && !(row.closed_on > view.day),
      // A negative debt from a file can be a credit or simply the file's own sign.
      unclear: row.balance_role === 'liability' && minor < 0 && row.provenance !== 'feed' && row.provider_position_minor == null };
  });
  // Two entries the owner approved as one account share one balance, the
  // newest, and what is saved for either of them.
  for (const pair of grouped(rows.filter(row => row.fact?.account_identity), row => row.tenant_id + row.fact.account_identity)) {
    if (pair.some(row => row.fact.has_rows)) for (const row of pair) row.fact = { ...row.fact, has_rows: 1 };
    const [newest, ...older] = pair.filter(row => row.current_minor !== null && !row.closed).sort(newestFirst);
    for (const row of older) row.copyOf = newest.name;
  }
  for (const row of rows) {
    if (row.current_minor === null || row.closed || row.copyOf || row.unclear) continue;
    if (row.balance_role === 'liability') row.counted_in = 'owed';
    else if (row.balance_role === 'asset' && CASH.includes(row.account_kind)) row.counted_in = 'cash';
  }
  const place = row => (row.closed || row.copyOf ? 200 : row.current_minor === null ? 100 : 0) + (KINDS.indexOf(row.account_kind) + 1 || 50);
  return rows.sort((a, b) => place(a) - place(b) || a.side.localeCompare(b.side) || a.account_slug.localeCompare(b.account_slug));
}

function note(row, { date, day, past, limited }) {
  const notes = [], live = row.feed_mode === 'live';
  // A connection that may see only some categories cannot tell that nothing is saved.
  const noRows = row.fact?.has_rows === 0 && !limited;
  if (row.closed) notes.push(`Closed${isoDay(row.closed_on) ? ` on ${date(row.closed_on)}` : ''}. Not counted.`);
  if (row.copyOf) notes.push(`The same account as ${row.copyOf}, which has the newer balance. Not counted twice.`);
  if (row.current_minor !== null) {
    if (noRows) notes.push('No transactions are saved for this account yet.');
  } else if (row.as_of_date) notes.push('A balance was saved but could not be read. A new bank update or a statement would fix that.');
  else if (past) notes.push(`No balance was saved on or before ${date(day)}.`);
  else {
    notes.push(noRows ? 'Empty: no balance and no transactions are saved yet.' : 'No balance is saved yet.');
    notes.push(live ? `Its bank link has not brought ${noRows ? 'anything' : 'one'} in so far.` : 'A bank statement with its closing balance would add it.');
  }
  return notes.join(' ');
}

const balanceAsOf = (row, view) => [readingText(row, view), SOURCES[row.provenance]].filter(Boolean).join(', ');

const ownerRow = (row, view) => ({ tenant_id: row.tenant_id, account_slug: row.account_slug, name: row.name, account: row.account,
  account_kind: row.account_kind, side: row.side, ...(row.status !== 'open' && { status: row.status }), currency: row.currency,
  current_minor: row.current_minor, balance: balanceText(row),
  ...(row.as_of_date && { balance_as_of: balanceAsOf(row, view) }),
  ...(moneyText(row.available_minor, row.currency) !== null && row.available_minor !== row.current_minor &&
    { available_minor: row.available_minor, available: moneyText(row.available_minor, row.currency) }),
  counted_in: row.counted_in ?? null, ...(note(row, view) && { note: note(row, view) }) });

// Money in one tenant and one currency is one figure. Others stay separate.
const perCurrency = rows => grouped(rows, row => JSON.stringify([row.tenant_id, row.currency]));

function totals(rows, view) {
  const tenants = new Set(rows.map(row => row.tenant_id)).size, owner = row => tenants > 1 ? `${row.tenant_id}: ` : '';
  const lines = [], cashRows = rows.filter(row => row.counted_in === 'cash'), debts = rows.filter(row => row.counted_in === 'owed');
  const cash = perCurrency(cashRows).map(group => {
    const sides = grouped(group, row => row.side).map(side => ({ side: side[0].side, ...total(side) }));
    const sum = total(group);
    lines.push(`${owner(group[0])}${sum.total} cash in ${plural(group.length, 'checking or savings account')}` +
      (sides.length > 1 ? ` (${sides.map(side => `${SIDES[side.side]} ${side.total}`).join(', ')})` : '') + '.');
    return { tenant_id: group[0].tenant_id, currency: group[0].currency, ...sum, ...(sides.length > 1 && { by_side: sides }) };
  });
  const owed = perCurrency(debts).map(group => {
    // A credit on one card does not pay another card.
    const credits = group.filter(row => row.current_minor < 0), open = group.filter(row => row.current_minor >= 0);
    const kinds = grouped(open, row => row.account_kind).map(kind => ({ account_kind: kind[0].account_kind, ...total(kind) }));
    const words = kind => plural(kind.accounts, ...DEBT_WORDS[kind.account_kind] ?? ['other debt']);
    const sum = open.length ? total(open) : null, credit = credits.length ? total(credits) : null;
    if (sum) lines.push(`${owner(group[0])}You owe ${sum.total}` + (kinds.length > 1 ? `: ${listed(kinds.map(kind => `${kind.total} on ${words(kind)}`))}` : ` on ${words(kinds[0])}`) +
      '. This is not taken off the cash.');
    if (credit) lines.push(`${owner(group[0])}${plural(credits.length, 'card or loan', 'cards or loans')} ${credits.length === 1 ? 'has' : 'have'} a credit of ${moneyText(-credit.total_minor, group[0].currency)} in your favor.`);
    return { tenant_id: group[0].tenant_id, currency: group[0].currency, ...(sum ?? { total_minor: 0, total: moneyText(0, group[0].currency), accounts: 0 }),
      ...(kinds.length > 1 && { by_kind: kinds }), ...(credit && { credit_minor: -credit.total_minor, credit: moneyText(-credit.total_minor, group[0].currency) }) };
  });
  const counted = [...cashRows, ...debts].sort(newestFirst);
  if (counted.length) {
    const [last, first] = [counted[0], counted.at(-1)].map(row => readingText(row, view));
    lines.push(`${view.past ? `These are the last balances saved on or before ${view.date(view.day)}` : 'Balances are'} from ${first === last ? last : `${first} to ${last}`}.`);
  }
  const names = list => list.length > 3 ? plural(list.length, 'account') + ' (named in the list)' : listed(list.map(row => row.name));
  const isCash = row => row.balance_role === 'asset' && CASH.includes(row.account_kind);
  const missing = rows.filter(row => isCash(row) && row.current_minor === null && !row.closed);
  if (missing.length) lines.push(`${cash.length ? 'Not in the cash total' : 'There is no cash figure yet'}, because no balance is saved: ${names(missing)}.`);
  const unclear = rows.filter(row => row.unclear && !row.closed && !row.copyOf);
  if (unclear.length) lines.push(`Not in what you owe, because the saved file does not say if it is owed or a credit: ${names(unclear)}.`);
  // Same last four digits alone never merge two entries. Say what it would change.
  const alike = grouped([...cashRows, ...debts].filter(row => /^\d{4}$/.test(row.account || '')),
    row => JSON.stringify([row.tenant_id, row.counted_in, row.currency, row.account_kind, row.account])).filter(group => group.length > 1);
  for (const groups of grouped(alike, ([row]) => JSON.stringify([row.tenant_id, row.counted_in, row.currency]))) {
    const what = `${owner(groups[0][0])}${groups[0][0].counted_in === 'cash' ? 'the cash total' : 'what you owe'} is`, older = same => same.sort(newestFirst).slice(1);
    if (groups.length > 3) lines.push(`${groups.length} times, entries with the same last four digits may be one account. If they all are, ${what} ${total(groups.flatMap(older)).total} too high.`);
    else for (const same of groups) lines.push(`${same.length} entries end in ${same[0].account} and may be the same account. If so, ${what} ${total(older(same)).total} too high.`);
  }
  if (!view.factsRead && rows.length > 1) lines.push('It could not be checked whether two entries are one account, so one may be counted twice.');
  return { cash, owed, lines };
}

// The full reasons repeat every account. Each row already carries its own
// remark, so a big book keeps what fits and says how to see the rest.
function shortConfidence({ level, percent, reasons = [], missing = [] }) {
  const fit = (items, more) => {
    const kept = [];
    let size = 0;
    for (const item of items) if ((size += item.length) <= 3000) kept.push(item); else break;
    return kept.length < items.length ? [...kept, `${plural(items.length - kept.length, 'more check')} not listed. ${more}`] : kept;
  };
  // Closed accounts are left out of these totals, and the read itself is ours.
  const own = item => !/^Account .*: (?:closed on|exclude the closed account)|^query shape not certified|^Use a literal-date-bounded/.test(item);
  const more = 'Pass account_slugs for one account to see its checks.';
  const result = { level, percent, reasons: fit(reasons.filter(own), more), missing: fit(missing.filter(own), more) };
  if (percent < 100 && !result.reasons.length) result.reasons = ['A saved balance is only as new as the moment it was read.'];
  if (percent < 100 && !result.missing.length) result.missing = ['The balance the bank shows right now.'];
  return result;
}

const calendar = ({ clock }) => ({ local_date: clock.date, time_zone: clock.time_zone, basis: clock.configured ? 'owner_time_zone' : 'server_utc' });

function unavailable(asked, code = 'MONEY_QUERY_UNAVAILABLE') {
  const invalid = code === 'MONEY_QUERY_INVALID';
  const next = invalid ? 'Send {"preset":"balances"}. Only period_end (one calendar day), account_slugs, time_zone and offset can be added.'
    : 'Use any balances in the money overview with their dates, then try {"preset":"balances"} again.';
  const confidence = unknownMoneyConfidence('The saved balances could not be read just now.', next);
  return { preset: 'balances', ...(asked && { as_of: calendar(asked) }), status: 'partial', code, rows: null, row_count: null, complete: false, truncated: false,
    confidence, next_step: next, answer: 'Your balances could not be read just now.\n' +
      'Coverage: no account could be checked in this try.\n' +
      'Missing or counted twice: every balance is still unknown. That does not mean zero.\n' +
      'Estimates: none.\n' +
      'How to check: try again in a minute, or look in your bank\'s own app.' };
}

export async function moneyBalances(env, body, options, readQuery) {
  const asked = prepare(body, env, (options?.now ?? Date.now)());
  if (!asked) return unavailable(null, 'MONEY_QUERY_INVALID');
  const pending = Promise.resolve().then(() => readFacts(env)).catch(() => null);
  let result, timer;
  try { result = await readQuery(env, asked.query, options); }
  catch (failure) { return unavailable(asked, failure?.code); }
  const facts = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, SIDE_READ_WAIT_MS, null); })]);
  clearTimeout(timer);
  const view = { ...asked, limited: Boolean(env[CONNECTOR_READ_SCOPE]), factsRead: Boolean(facts),
    date: moneyPresentation({ now: asked.now, timeZone: asked.timeZone }).date };
  const rows = describeRows(result.rows, facts, view), { cash, owed, lines } = totals(rows, view);
  const removed = result.removed || [];
  for (const account of removed) lines.push(removedBalanceText(account, view.date));
  const unknown = asked.slugs?.filter(slug => ![...rows, ...removed].some(row => row.account_slug === slug));
  if (!rows.length && !removed.length) lines.push(asked.slugs ? 'None of the named accounts was found.'
    : view.limited ? 'This connection is not allowed to see any bank account.'
      : 'No bank account is saved in this Brain yet. A connected bank or a bank statement adds its balance here.');
  const { data_label, bank_tie_out, bank_history_gaps, owner_corrections, owner_correction_notice, complete, truncated } = result;
  return { preset: 'balances', ...(data_label && { data_label }), as_of: calendar(asked), ...(asked.past && { balances_through: asked.day }),
    totals_text: lines.join(' '), cash, owed, ...(removed.length && { removed }), ...presetPage(rows.map(row => ownerRow(row, view)), body.offset), complete, truncated,
    ...(unknown?.length && { accounts_not_found: unknown }), ...(bank_tie_out && { bank_tie_out }), ...(bank_history_gaps && { bank_history_gaps }),
    ...(owner_corrections && { owner_corrections }), ...(owner_correction_notice && { owner_correction_notice }),
    confidence: shortConfidence(result.confidence),
    next_step: 'Say each balance as written in balance, with its balance_as_of. current_minor is whole cents. Loans and cards are owed and never cash.' };
}

// The same latest balances for the overview's account list, in one light read
// instead of a second full money query. A file balance is recalculated only when
// an owner-confirmed history of that very document could change it.
const confirmedDocumentSql = `SELECT 1 AS found FROM main.fin_account_coverage WHERE provenance='owner_stated' AND coverage_status='complete'
  AND basis_state='confirmed' AND superseded_by_id IS NULL AND source_doc_uid IS NOT NULL LIMIT 1`;

/** Resolves to a map by account, or to null when nothing was read in time. */
export async function latestBalances(env, { accounts, now }) {
  if (!accounts.length) return null;
  const read = async sql => (await env.DB.prepare(sql).all()).results;
  const work = async () => {
    const asked = prepare({}, env, now), environment = moneyPlaidEnvironment(env);
    const scoped = positionInputs({ day: null, through: asked.day }, environment, false);
    const rows = await read(`WITH ${scoped},fin_accounts AS (SELECT * FROM mq_balance_accounts),
      fin_balance_snapshots AS (SELECT * FROM mq_position), current_balances AS (${asked.query.sql})
      SELECT b.*, r.account_slug AS removed_slug,r.last_confirmed_as_of FROM current_balances b
      LEFT JOIN mq_removed r ON r.tenant_id=b.tenant_id AND r.account_slug=b.account_slug LIMIT 1001`);
    if (rows.some(row => row.provenance === 'extracted' && row.provider_position_minor === null) && (await read(confirmedDocumentSql)).length) {
      const corrected = await readBalanceRecomputeSnapshot(read, '', environment).then(({ balances }) => new Map(balances.map(row => [row.id, row.current_minor])), () => null);
      for (const row of rows) if (row.provenance === 'extracted' && row.provider_position_minor === null) row.current_minor = corrected?.get(row.observation_id) ?? row.current_minor;
    }
    const facts = new Map(accounts.map(account => [key(account), { account_identity: account.account_identity }]));
    const view = { ...asked, date: moneyPresentation({ now, timeZone: asked.timeZone }).date };
    const balances = new Map(describeRows(rows.filter(row => !row.removed_slug), facts, view)
      .filter(row => balanceText(row) !== null && !row.closed && !row.copyOf)
      .map(row => [key(row), { balance: balanceText(row), balance_as_of: balanceAsOf(row, view) }]));
    for (const row of rows) if (row.removed_slug) balances.set(key(row), { removed: removedAccount(row) });
    return balances;
  };
  let timer;
  try { return await Promise.race([work(), new Promise(resolve => { timer = setTimeout(resolve, SIDE_READ_WAIT_MS, null); })]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}
