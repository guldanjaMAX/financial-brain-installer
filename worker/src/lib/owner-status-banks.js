// The banks in the status answer: each connection's own last good check, its
// accounts, and the months of the year that hold no rows. No dollar figure is
// read or shown, and no bank is asked.
import { bankConnectionHealth, bankHealthRows } from './bank-feed-health.js';
import { readBankBalanceChecks } from './bank-balance-tie-out.js';
import { BANK_SIGN_IN_ISSUE, UNSHOWN_ISSUE, bankLinkAnswers } from './bank-link-answers.js';
import { SIMPLEFIN_PAYMENT_LINE } from './cloud-sync-status.js';
import { DISCOVERED_LEDGER_REFERENCE_SQL, DISCOVERED_PROVIDER_CONFLICT_SQL, MONEY_FEED_ASSIGNMENTS_SQL, moneyDataLabel,
  moneyItemEnvironmentSql, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { verifiedMoneySyncInstant } from './money-confidence.js';
import { capital, count, list, monthWords } from './owner-status-words.js';
import { plainName } from './unread-names.js';

const DAY = 86_400_000;
const MAX_ACCOUNTS = 200;

function accountsSql(environment) {
  const row = `t.tenant_id=a.tenant_id AND t.account_slug=a.account_slug AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
    AND t.pending=0 AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}`;
  const edge = way => `(SELECT t.posted_on FROM main.fin_transactions t WHERE ${row} AND t.posted_on IS NOT NULL ORDER BY t.posted_on ${way} LIMIT 1)`;
  // One index seek per account and month. A long ledger costs no more than a short one.
  return `WITH RECURSIVE months(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM months WHERE n<12)
    SELECT a.account_slug,a.label,a.mask,a.institution,a.account_kind,a.feed_mode,a.status,a.opened_on,
      COALESCE((SELECT max(p.item_ref) FROM (${MONEY_FEED_ASSIGNMENTS_SQL}) p WHERE p.tenant_id=a.tenant_id AND ${DISCOVERED_LEDGER_REFERENCE_SQL}),
        CASE WHEN substr(a.source_feed,1,10)='bank-feed:' THEN substr(a.source_feed,11) END) AS item_ref,
      (SELECT max(l.live_account_slug) FROM fin_account_links l WHERE l.tenant_id=a.tenant_id AND l.manual_account_slug=a.account_slug
        AND l.unlinked_at IS NULL) AS live_slug,
      ${edge('ASC')} AS first_row,${edge('DESC')} AS last_row,
      (SELECT c.covered_to FROM fin_account_coverage c WHERE c.account_slug=a.account_slug AND c.tenant_id=a.tenant_id
        AND date(c.covered_to,'+0 days')=c.covered_to) AS statement_end,
      (SELECT group_concat(m.n) FROM months m WHERE EXISTS(SELECT 1 FROM main.fin_transactions t WHERE ${row}
        AND t.posted_on BETWEEN ?2||'-'||printf('%02d',m.n)||'-01' AND ?2||'-'||printf('%02d',m.n)||'-31')) AS filled
    FROM main.fin_accounts a WHERE a.tenant_id=?1 AND a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
    ORDER BY a.account_slug LIMIT ${MAX_ACCOUNTS + 1}`;
}
// Accounts a connected bank offers that have no place in the books yet.
const waitingSql = environment => `SELECT count(*) AS n FROM (${MONEY_FEED_ASSIGNMENTS_SQL}) p
  JOIN bank_feed_items b ON b.tenant_id=p.tenant_id AND b.item_ref=p.item_ref AND b.removed_at IS NULL AND b.status='connected'
    AND ${moneyItemEnvironmentSql('b', environment)}
  WHERE p.tenant_id=?1 AND NOT (${DISCOVERED_PROVIDER_CONFLICT_SQL}) AND NOT EXISTS (SELECT 1 FROM main.fin_accounts a
    WHERE a.tenant_id=p.tenant_id AND a.superseded_by_id IS NULL AND ${DISCOVERED_LEDGER_REFERENCE_SQL})`;
const connectionsSql = environment => `SELECT b.item_ref,b.institution_label,b.last_synced_at,h.state AS history,c.last_errlist_json AS notices,c.backfill_next>c.backfill_end AS history_read,
    EXISTS (SELECT 1 FROM simplefin_sync_windows w WHERE w.tenant_id=c.tenant_id AND w.item_ref=c.item_ref
      AND w.fetched_at=b.last_synced_at AND w.state='promoted' AND w.revision=w.staging_revision AND w.errlist_json='[]') AS read_verified
  FROM bank_feed_items b LEFT JOIN bank_feed_backfill h ON h.tenant_id=b.tenant_id AND h.item_ref=b.item_ref
  LEFT JOIN simplefin_connections c ON c.tenant_id=b.tenant_id AND c.item_ref=b.item_ref
  WHERE b.tenant_id=?1 AND ${moneyItemEnvironmentSql('b', environment)} ORDER BY b.item_ref LIMIT ${MAX_ACCOUNTS + 1}`;

// Names come from the bank or a file. A long number inside one is an account number.
function bankName(value) {
  const name = plainName(value, 60);
  return name && /\p{L}/u.test(name) && !/\d(?:[ -]*\d){4}/.test(name) ? name : null;
}
const KIND_WORDS = { checking: 'checking', savings: 'savings', card: 'card', loan: 'loan', line_of_credit: 'credit line', investment: 'investment account',
  retirement: 'retirement account', merchant: 'card sales account', point_of_sale: 'sales account', escrow: 'escrow account' };
function accountName(row, bank) {
  const mask = /^\d{4}$/.test(row.mask ?? '') ? row.mask : null;
  let label = bankName(row.label) ?? KIND_WORDS[row.account_kind] ?? 'account';
  if (bank && label.toLowerCase().startsWith(bank.toLowerCase() + ' ')) label = label.slice(bank.length + 1);
  return mask && !label.includes(mask) ? `${label} ending ${mask}` : label;
}
const COMMON = new Set(['bank', 'banks', 'the', 'of', 'and', 'credit', 'union', 'national', 'first', 'federal', 'savings', 'usa', 'online', 'personal', 'business']);
const bankWords = name => (name ?? '').toLowerCase().split(/[^\p{L}\d]+/u).filter(word => word.length > 1 && !COMMON.has(word));
const sameBank = (a, b) => !bankWords(a).length || !bankWords(b).length || bankWords(a).some(word => bankWords(b).includes(word));

/** What the bank service itself said about a login that no longer works. Quoted, never followed. The Brain's own sentence is no quote. */
function notice(json) {
  try {
    const issue = JSON.parse(json || '[]').find(row => row?.kind === 'blocking' && typeof row.text === 'string');
    if ([BANK_SIGN_IN_ISSUE, UNSHOWN_ISSUE].includes(issue?.text)) return issue.text;
    const said = issue ? plainName(issue.text, 140) : null;
    return said ? `The bank service says: "${said}".` : null;
  } catch { return null; }
}

/** Accounts and connections as saved. An older bank file is folded into the live account it belongs to. */
async function readBanks(env, now, year) {
  const environment = moneyPlaidEnvironment(env), tenant = String(env.BANK_FEED_TENANT || 'primary');
  const read = async (sql, ...binds) => (await env.DB.prepare(sql).bind(tenant, ...binds).all()).results;
  const [rows, waiting, items, health, balances, answers] = await Promise.all([
    read(accountsSql(environment), String(year).padStart(4, '0')), read(waitingSql(environment)), read(connectionsSql(environment)),
    bankHealthRows(env, { includeRetained: true }), readBankBalanceChecks(env, { now, owner: true }),
    bankLinkAnswers(async (sql, binds) => (await env.DB.prepare(sql).bind(...binds).all()).results, tenant),
  ]);
  const at = value => { const ms = Date.parse(value ?? ''); return Number.isFinite(ms) && ms <= now ? ms : null; };
  const connections = new Map(items.map(item => {
    const row = health.find(other => other.item_ref === item.item_ref);
    // A complete historical pull clears the item's error and stamps both the pull and the attempt.
    // Equal timestamps need the matching promoted window. Older days cannot certify a current daily sync.
    const synced = verifiedMoneySyncInstant(item.last_synced_at, now), tried = verifiedMoneySyncInstant(row?.last_attempt_at, now);
    const paid = unpaid(row) && row.help_provider === 'simplefin' && row.status === 'connected' &&
      !row.last_error_at && !row.status_detail && tried !== null && synced !== null &&
      (synced > tried || (synced === tried && item.read_verified === 1));
    const state = row ? bankConnectionHealth(paid ? { ...row, last_error_code: null, last_error_meaning: null } : row, now) : null;
    const good = at(state?.last_successful_sync_at) ?? (paid ? null : at(item.last_synced_at));
    const since = good ?? at(row?.connected_at), quiet = since !== null && now - since > 2 * DAY;
    // "Waiting" is fine for a new connection, not for one that has been silent for days.
    return [item.item_ref, { bank: bankName(item.institution_label), state, removed: !row || Boolean(row.removed_at), history: item.history, historyRead: item.history_read === 1, good, since, quiet,
      behind: state?.state === 'overdue' || state?.state === 'waiting' && quiet, notice: notice(item.notices), tried: at(state?.last_attempt_at) }];
  }));
  const accounts = rows.slice(0, MAX_ACCOUNTS).map(row => {
    const connection = connections.get(row.item_ref), bank = bankName(row.institution) ?? connection?.bank ?? null;
    const check = balances.checks.find(other => other.account_slug === row.account_slug), name = accountName(row, bank);
    return { slug: row.account_slug, bank, name, title: [bank, name].filter(Boolean).join(' '), mask: row.mask, live: row.feed_mode === 'live', linked: row.live_slug,
      connection: connection && !connection.removed ? connection : null, answer: answers.get(row.account_slug) ?? null, closed: row.status === 'closed', opened: row.opened_on,
      first: row.first_row, last: row.last_row, statementEnd: row.statement_end, filled: new Set((row.filled ?? '').split(',').filter(Boolean).map(Number)), files: [],
      difference: Boolean(check && (check.unresolved_gap || check.state === 'gap')), balanceAt: at(check?.as_of),
      // Two equal balances around no rows at all prove nothing.
      matches: Boolean(check?.state === 'match' && !check.unresolved_gap && row.last_row) };
  });
  // Rows from an older bank file for the same real account are that account's
  // history. They are not a second account with holes of its own.
  for (const file of accounts.filter(account => !account.live && account.first)) {
    const linked = accounts.filter(account => account.live && account.slug === file.linked);
    const same = linked.length ? linked
      : accounts.filter(account => account.live && /^\d{4}$/.test(file.mask ?? '') && account.mask === file.mask && sameBank(account.bank, file.bank));
    if (same.length === 1) { same[0].files.push(file); file.partOf = same[0]; }
  }
  return { accounts, connections: [...connections.values()].filter(connection => !connection.removed), waiting: waiting[0].n,
    more: rows.length > MAX_ACCOUNTS, othersFine: balances.others_fine, test: moneyDataLabel(environment).data_label };
}

/** The months of one year in which an account has no rows, or null when none are expected at all. */
function emptyMonths(account, year, clock) {
  const through = year < clock.year ? 12 : year > clock.year ? 0 : clock.month, opened = account.opened ?? '';
  const from = opened.slice(0, 4) > String(year) ? 13 : opened.slice(0, 4) === String(year) ? Number(opened.slice(5, 7)) : 1;
  const expected = Array.from({ length: Math.max(0, through - from + 1) }, (_, i) => from + i);
  if (!expected.length) return null;
  const fromFile = expected.filter(month => !account.filled.has(month) && account.files.some(file => file.filled.has(month)));
  const empty = expected.filter(month => !account.filled.has(month) && !fromFile.includes(month));
  const running = year === clock.year ? clock.month : null;
  const first = [account.first, ...account.files.map(file => file.first)].filter(Boolean).sort()[0];
  const last = [account.last, ...account.files.map(file => file.last)].filter(Boolean).sort().at(-1);
  const day = value => clock.day(value, year), key = month => `${year}-${String(month).padStart(2, '0')}`;
  const why = !first ? 'it has no rows at all yet' : [
    empty.includes(from) && first.slice(0, 7) > key(from) ? `its first row is from ${day(first)}` : '',
    empty.includes(through) && last.slice(0, 7) < key(through) ? (account.live ? `its newest row is from ${day(last)}` : `it comes from a bank file that ends ${day(last)}`) : '',
  ].filter(Boolean).join(' and ');
  return { title: account.title, empty, words: empty.length === expected.length && empty.length > 1 ? 'every month' : monthWords(empty, running), why,
    fromFile: fromFile.length ? `${monthWords(fromFile, running)} ${fromFile.length === 1 ? 'comes' : 'come'} from an older bank file` : '' };
}

/** One bank on a link where another bank did not answer: its own last good check, or that it is the one to sign in to. */
function ownConnection(connection, members, now) {
  const answers = members.map(account => account.answer).filter(Boolean);
  if (!answers.length || connection.state?.needs_sign_in || connection.state?.needs_reconnect) return connection;
  const silent = answers.filter(answer => !answer.answered_at);
  if (silent.length) return silent.some(answer => answer.sign_in) ? { ...connection, signIn: true, notice: null } : connection;
  const good = Date.parse(answers[0].answered_at), quiet = now - good > 2 * DAY;
  return { ...connection, good, since: good, quiet, behind: quiet, notice: null, state: { ...connection.state, state: quiet ? 'overdue' : 'healthy' },
    history: connection.historyRead ? null : connection.history };
}

const unpaid = state => state?.last_error_code === 'simplefin_payment_required';

function connectionLine(bank, connection, members, clock) {
  const { state, good, tried, history, since } = connection;
  const balance = Math.max(0, ...members.map(account => account.balanceAt ?? 0));
  const say = [good !== null ? `last good check ${clock.when(good)}.` : balance ? `last balance from the bank ${clock.when(balance)}.` : 'no good check yet.'];
  if (state?.needs_sign_in) say.push('The bank wants you to sign in again.');
  else if (state?.needs_reconnect) say.push('It has to be connected again. Everything saved is kept.');
  else if (connection.signIn) say.push('This bank wants you to sign in again at SimpleFIN.');
  else if (unpaid(state)) say.push('It waits until your SimpleFIN plan is paid.');
  else if (connection.behind) say.push(good === null && since !== null ? `It was connected ${clock.when(since)}.` : 'It is behind: it should check every day.');
  else if (state?.state === 'error') say.push(`The last try${tried === null ? '' : `, ${clock.when(tried)},`} did not finish. It tries again by itself.`);
  else if (good === null) say.push('The first full check comes in by itself.');
  if (connection.notice && state?.state !== 'healthy') say.push(connection.notice);
  if (['queued', 'running'].includes(history)) say.push('Not all of its rows are in yet.');
  if (history === 'failed') say.push('Some of its rows did not come in.');
  if (members.length) say.push(capital(list(members.map(account => `${account.name} (${account.last ? `newest row ${clock.day(account.last)}` : 'no rows yet'}${
    // A connection can be fine while one bank behind it stopped sending.
    account.balanceAt && good && good - account.balanceAt > 3 * DAY ? `, last balance from the bank ${clock.dayOf(account.balanceAt)}` : ''})`))) + '.');
  const same = members.filter(account => account.matches), different = members.filter(account => account.difference);
  if (same.length) say.push(`The saved rows match the bank's own balance${same.length === members.length ? '' : ` for ${list(same.map(account => account.name))}`}.`);
  if (different.length) say.push(`The saved rows and the bank's own balance do not match for ${list(different.map(account => account.name))}, so rows may be missing or doubled.`);
  return `${bank}: ${say.join(' ')}`;
}

/** `named` keeps only one bank, or with `byAccount` one account. `found` is false when it matches nothing. */
export async function readBankStatus(env, { now, clock, origin, year, named = null, byAccount = false, showFileDates = true }) {
  const banks = await readBanks(env, now, year);
  let { accounts, connections } = banks;
  if (named) {
    accounts = [...new Set(accounts.map(account => account.partOf ?? account).filter(account => named(account.bank, byAccount && account.name, account.connection?.bank)))];
    connections = connections.filter(connection => named(connection.bank) || accounts.some(account => account.connection === connection));
  }
  const lines = [], needs = [], gaps = [], differing = [], signIn = new Set(), atSimpleFin = new Set(), reconnect = new Set(), late = new Set();
  let payment = false;
  const page = origin ? `Banks (${origin}/app?view=banks)` : 'Banks';
  const open = accounts.filter(account => !account.closed && !account.partOf);
  for (const link of connections) {
    // One connection can serve several banks. Each bank gets its own line.
    const groups = new Map();
    for (const account of open.filter(row => row.connection === link)) {
      const bank = account.bank ?? 'Your bank';
      groups.set(bank, [...groups.get(bank) ?? [], account]);
    }
    if (!groups.size) groups.set(link.bank ?? 'A bank connection', []);
    for (const [bank, members] of groups) {
      const connection = ownConnection(link, members, now), { state, good, history } = connection;
      lines.push(connectionLine(bank, connection, members, clock));
      if (state?.needs_sign_in) signIn.add(bank);
      else if (state?.needs_reconnect) reconnect.add(bank);
      else if (connection.signIn) atSimpleFin.add(bank);
      else if (unpaid(state)) { payment = true; gaps.push(`the newest ${bank} check did not finish`); }
      else if (connection.behind) { if (connection.quiet) late.add(bank); else gaps.push(`the newest ${bank} check is late`); }
      else if (state?.state === 'error') gaps.push(`the newest ${bank} check did not finish`);
      else if (good === null) gaps.push(`${bank} has no full check yet`);
      if (['queued', 'running', 'failed'].includes(history)) gaps.push(`some ${bank} rows are not in yet`);
      const different = members.filter(account => account.difference);
      if (different.length) differing.push([different, `the saved rows and the bank's balance do not match for ${list(different.map(account => account.title))}`]);
    }
  }
  const place = gaps.length;
  if (signIn.size) needs.push({ rank: 1, text: `sign in to ${list([...signIn])} again. Open ${page} and choose Sign in again` });
  if (atSimpleFin.size) needs.push({ rank: 1, text: `sign in to ${list([...atSimpleFin])} again at SimpleFIN` });
  if (payment) needs.push({ rank: 1, text: SIMPLEFIN_PAYMENT_LINE.slice(0, -1) });
  if (reconnect.size) needs.push({ rank: 1, text: `connect ${list([...reconnect])} again. Open ${page}; everything saved is kept` });
  if (late.size) needs.push({ rank: 2, text: `${list([...late])} had no good check for more than 2 days. Open ${page} to see why` });
  const loose = open.filter(account => !account.connection);
  const disconnected = loose.filter(account => account.live).length;
  if (disconnected) gaps.push(`${count(disconnected, 'bank account is', 'bank accounts are')} not connected to a bank now`);
  // The account and its day, and once that the difference stops there. That is
  // left out as soon as this answer reports anything else about a bank.
  const fine = !gaps.length && !needs.length && !banks.waiting && !banks.more && banks.othersFine;
  gaps.splice(place, 0, ...differing.map(([different, words], i) => {
    const checked = Math.max(0, ...different.map(account => account.balanceAt ?? 0));
    const about = [checked && `checked ${clock.dayOf(checked)}`, i === differing.length - 1 && fine].filter(Boolean);
    return words + (about.length ? ` (${about.join('; ')})` : '');
  }));
  if (loose.length) lines.push(`Not connected to a bank now: ${list(loose.map(account => `${account.title} (${account.last ? `newest row ${clock.day(account.last)}` : 'no rows'})`))}.`);
  const today = [clock.year, String(clock.month).padStart(2, '0'), String(clock.date).padStart(2, '0')].join('-');
  // A month-by-month report already dates the file beside its empty months.
  if (showFileDates) for (const account of loose.filter(row => !row.live && row.last)) {
    const through = [account.last, account.statementEnd].filter(date => date && date <= today).sort().at(-1);
    if (through && through < today) lines.push(`${account.title} is loaded from files, not from a bank connection. Its records stop at ${through}; later days are not loaded.`);
  }
  if (banks.waiting && !named) {
    const one = banks.waiting === 1, linked = count(banks.waiting, 'linked bank account');
    lines.push(`${linked} ${one ? 'is' : 'are'} not set up yet, so ${one ? 'its' : 'their'} rows are not used.`);
    needs.push({ rank: 5, text: `finish ${linked}. Open ${page} and say which business ${one ? 'it belongs' : 'they belong'} to` });
  }
  if (banks.more) lines.push(`Only the first ${MAX_ACCOUNTS} accounts are listed.`);
  const months = open.map(account => emptyMonths(account, year, clock)).filter(Boolean);
  return { found: accounts.length > 0 || connections.length > 0, lines: banks.test ? lines.map(line => `${banks.test}: ${line}`) : lines, needs, gaps,
    empty: months.filter(row => row.empty.length), whole: months.filter(row => !row.empty.length), closed: accounts.filter(account => account.closed && !account.partOf).length };
}
