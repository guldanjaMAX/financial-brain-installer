import { readWithPostingChecks } from './ledger-reader.js';
import { currentMoneyLinksSql } from './feed-replaces-import.js';
import { positionInputs } from './money-balance-evidence.js';
import { queryMoney } from './money-query.js';
import { cleanMoneyCtes } from './clean-money.js';
import { normalizeLedgerText } from './money-analysis.js';
import { PLATFORM_NAMES } from './money-platform.js';
import { localDateFor } from './money-query-contract.js';
import { DEFAULT_TENANT } from './fin-d1.js';
import { effectiveAccountKindSql } from './fin-account-kinds.js';
import { moneyMinorText } from './money-format.js';
import { answerSelfcheckErrorReason } from './answer-selfcheck-reasons.mjs';
import { moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { searchFailureCategory } from './store-d1.js';

export const ANSWER_SELFCHECK_PATH = '/api/admin/brain/answer-selfcheck';

const liabilities = "'card','loan','line_of_credit'";
const cash = "'checking','savings'";

function month(today, offset) {
  const date = new Date(today.slice(0, 7) + '-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  const from = date.toISOString().slice(0, 10);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return [from, date.toISOString().slice(0, 10)];
}

async function read(env, sql, ...binds) {
  const response = await readWithPostingChecks(sql, query => {
    const statement = env.DB.prepare(query);
    return (binds.length ? statement.bind(...binds) : statement).all();
  });
  if (response?.success === false || !Array.isArray(response?.results)) throw new Error();
  return response.results;
}

async function boundedRead(action, ms = 10000) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(action), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(), { name: 'TimeoutError' })), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// This oracle deliberately has no dependency on txn or the engine's movement
// classifier. Require a unique same-currency counterpart and explicit transfer
// or repayment wording before excluding movement. Ambiguous rules can disagree.
//
// The second reading (open=true) is consulted only after the first one
// disagrees with the engine. It marks every unpaired posting that the bank
// records themselves show may be the owner's own movement: an equal opposite
// posting in another account within three days, or transfer, repayment or
// returned-money wording. It still never reads txn or the engine's classifier.
const openWords = ['transfer', 'loan payment', 'card payment', 'credit card', 'payment thank you'];
const returnedWords = ['refund', 'reversal', 'reversed', 'return', 'chargeback', 'dispute', 'provisional credit', 'tax ref'];
const worded = words => words.map(word => `p.wording LIKE '%${word}%'`).join(' OR ');
// Account type is an input fact, not a movement decision. Respect only the
// current, identity-bound owner review. Keep conflicting deposits visible.
const reviewedKind = `CASE WHEN a.balance_role='liability' AND ${effectiveAccountKindSql('a')} IN (${cash})
  THEN a.account_kind ELSE ${effectiveAccountKindSql('a')} END`;
// The rows the answers set aside, such as an old file's copy of a payment the
// bank link has too. Read only after the first reading disagrees. The check
// keeps its own sums and sets a row aside only when the approved bank link
// really holds an equal posting within five days.
const setAsideSql = (environment, instant) => `WITH fin_transactions AS MATERIALIZED (
  SELECT * FROM main.fin_transactions WHERE tenant_id=? AND posted_on BETWEEN date(?,'-6 days') AND date(?,'+6 days')
), ${cleanMoneyCtes(null, false, environment, instant)} SELECT json_group_array(id) AS ids FROM mq_row_status WHERE NOT kept`;
const setAside = `t.id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM fin_account_links l
    JOIN fin_transactions p ON p.tenant_id=l.tenant_id AND p.account_slug=l.live_account_slug
    WHERE l.tenant_id=t.tenant_id AND l.manual_account_slug=t.account_slug AND l.unlinked_at IS NULL
      AND p.pending=0 AND p.removed_at IS NULL AND p.superseded_by_id IS NULL
      AND p.amount_minor=t.amount_minor AND p.direction=t.direction AND p.currency=t.currency
      AND p.posted_on BETWEEN date(t.posted_on,'-5 days') AND date(t.posted_on,'+5 days'))`;
const raw = (environment, open, payerDetails, kind) => `WITH posted AS MATERIALIZED (
  SELECT t.id,t.account_slug,t.posted_on,t.amount_minor,t.direction,t.currency,t.description,${payerDetails ? 't.payee,' : ''}${open ? `
    lower(replace(coalesce(t.category,'') || ' ' || coalesce(t.description,''),'_',' ')) AS wording,` : ''}
    ${kind} AS account_kind,a.entity_slug,a.mask,
    lower(trim(coalesce(nullif(trim(t.payee),''),t.description,t.payee))) AS payer
  FROM fin_transactions t JOIN fin_accounts a USING (tenant_id,account_slug)
  WHERE t.tenant_id=? AND t.posted_on BETWEEN date(?,'-6 days') AND date(?,'+6 days')
    AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
    AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}
    AND a.superseded_by_id IS NULL AND t.amount_minor >= 0
    AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
    AND NOT (${setAside})
  LIMIT 10001
), candidates AS (
  SELECT o.id AS debit, i.id AS credit, i.account_kind AS destination,
    count(*) OVER (PARTITION BY o.id) AS debit_matches,
    count(*) OVER (PARTITION BY i.id) AS credit_matches
  FROM posted o JOIN posted i ON o.amount_minor=i.amount_minor AND o.currency=i.currency AND o.entity_slug=i.entity_slug
    AND o.account_slug<>i.account_slug AND abs(julianday(o.posted_on)-julianday(i.posted_on))<=3
  WHERE (SELECT count(*) FROM posted)<=10000 AND o.direction='outflow' AND i.direction='inflow' AND o.amount_minor>0
    AND length(i.mask)=4 AND instr(coalesce(o.description,''),i.mask)>0
    AND lower(coalesce(o.description,'')) NOT LIKE '%fee%'
    AND (o.account_kind IN (${cash}) AND i.account_kind IN (${liabilities})
      AND lower(coalesce(o.description,'') || ' ' || coalesce(i.description,'')) LIKE '%payment%'
      OR o.account_kind IN (${cash}) AND i.account_kind IN (${cash})
      AND length(o.mask)=4 AND instr(coalesce(i.description,''),o.mask)>0
      AND lower(coalesce(o.description,'')) LIKE '%transfer%'
      AND lower(coalesce(i.description,'')) LIKE '%transfer%')
), paired AS (
  SELECT * FROM candidates WHERE debit_matches=1 AND credit_matches=1
), ${open ? `mirrored AS MATERIALIZED (
  SELECT o.id AS debit, i.id AS credit
  FROM posted o JOIN posted i ON o.amount_minor=i.amount_minor AND o.currency=i.currency
    AND o.account_slug<>i.account_slug AND abs(julianday(o.posted_on)-julianday(i.posted_on))<=3
  WHERE (SELECT count(*) FROM posted)<=10000 AND o.direction='outflow' AND i.direction='inflow' AND o.amount_minor>0
    AND o.account_kind IN (${cash})
), mirror AS MATERIALIZED (
  SELECT debit AS id FROM mirrored UNION SELECT credit FROM mirrored
), strict AS (` : 'activity AS ('}
  SELECT p.*,
    CASE WHEN p.direction='inflow' AND p.account_kind NOT IN (${liabilities}) AND incoming.credit IS NULL
      THEN p.amount_minor ELSE 0 END AS received,
    CASE WHEN p.direction='outflow' AND outgoing.debit IS NULL THEN p.amount_minor ELSE 0 END AS spent,
    CASE WHEN outgoing.destination IN (${cash}) THEN p.amount_minor ELSE 0 END AS moved${open ? `,
    (outgoing.debit IS NULL AND incoming.credit IS NULL AND (mirror.id IS NOT NULL OR ${worded(openWords)}
      OR p.direction='inflow' AND (${worded(returnedWords)}))) AS unsettled` : ''}
  FROM posted p LEFT JOIN paired outgoing ON outgoing.debit=p.id
  LEFT JOIN paired incoming ON incoming.credit=p.id${open ? `
  LEFT JOIN mirror ON mirror.id=p.id` : ''}
  WHERE p.posted_on BETWEEN ? AND ?
)${open ? `, activity AS (
  SELECT s.*, CASE WHEN s.unsettled THEN 0 ELSE s.received END AS received_open,
    CASE WHEN s.unsettled THEN 0 ELSE s.spent END AS spent_open,
    s.moved + CASE WHEN s.unsettled AND s.direction='outflow' AND s.account_kind IN (${cash}) THEN s.amount_minor ELSE 0 END AS moved_open
  FROM strict s
)` : ''}`;

// Both readings can agree and still count one own move as income: each counts a
// deposit until a transfer is proved. So an income figure that agrees is read
// once more for deposits that may be the owner's own money. Only the bank
// records decide. Each distinct wording is read once; ids and amounts stay in D1.
const nominationLimit = 5000;
const nominations = tenant => `SELECT DISTINCT a.currency,a.payer AS label,a.payee,a.description,t.category,
    t.category_basis_state AS category_basis,o.id IS NOT NULL AS mirrored,o.payee AS out_payee,o.description AS out_description,1 AS evidence
  FROM activity a JOIN fin_transactions t ON t.id=a.id
  LEFT JOIN posted o ON o.amount_minor=a.amount_minor AND o.currency=a.currency AND o.direction='outflow'
    AND o.account_kind IN (${cash}) AND o.account_slug<>a.account_slug
    AND abs(julianday(o.posted_on)-julianday(a.posted_on))<=3
    AND NOT EXISTS (SELECT 1 FROM paired WHERE debit=o.id)
    AND NOT EXISTS (SELECT 1 FROM fin_account_links l WHERE l.tenant_id=${tenant} AND l.unlinked_at IS NULL
      AND (l.manual_account_slug=a.account_slug AND l.live_account_slug=o.account_slug
        OR l.manual_account_slug=o.account_slug AND l.live_account_slug=a.account_slug))
    AND NOT EXISTS (SELECT 1 FROM fin_entities e WHERE e.tenant_id=${tenant} AND e.superseded_by_id IS NULL
      AND e.relationship='counterparty' AND e.entity_slug IN (a.entity_slug,o.entity_slug))
  WHERE a.received>0 AND (o.id IS NOT NULL OR lower(coalesce(t.category,'') || ' ' || coalesce(a.description,'')) GLOB '*tr*f*r*'
    OR lower(coalesce(a.description,'')) GLOB '*xf*r*' OR lower(coalesce(a.description,'')) GLOB '*trf*')
  LIMIT ${nominationLimit + 1}`;
const ownNamesSql = `SELECT label AS name FROM fin_accounts WHERE tenant_id=?1 AND superseded_by_id IS NULL
  UNION SELECT institution FROM fin_accounts WHERE tenant_id=?1 AND superseded_by_id IS NULL
  UNION SELECT legal_name FROM fin_entities WHERE tenant_id=?1 AND superseded_by_id IS NULL AND relationship='owned'
  UNION SELECT display_label FROM fin_entities WHERE tenant_id=?1 AND superseded_by_id IS NULL AND relationship='owned'`;
const transferWord = /\b(?:transfers?|transferred|xfers?|xfr|tfr|trf|trnsfr|trsf)\b/;
const accountWord = /\b(?:checking|savings?|chk|ckg|sav|mma|money market|brokerage)\b/;
const personRail = /\b(?:zelle|venmo|cash app|wire|fedwire)\b/;
const accountTransferCategory = /^(?:internal |bank |account )?transfer(?: in)?(?: account transfer| savings)?$/;
const knownBanks = new RegExp('\\b(?:bank of america|wells fargo|capital one|us bank|navy federal|american express|charles schwab|goldman sachs|' +
  'chase|jpmorgan|citi|citibank|ally|bofa|pnc|truist|usaa|schwab|fidelity|vanguard|sofi)\\b', 'g');
// Words that name a bank channel, an account or a company form, never a party.
const channelWords = new Set(`transfer transfers transferred xfer xfers xfr tfr trf trnsfr trsf funds fund internal external account accounts
  acct acc bank banking book ach eft wire fedwire zelle venmo cash app in out to from into of the and for on by via at with
  credit debit cr dr deposit deposits dep withdrawal withdrawals withdraw wd wdl atm branch counter teller check checks cheque draft
  payment payments pmt pymt received recd sent send incoming outgoing remote mobile online internet web telephone phone automatic auto
  scheduled recurring preauthorized electronic instant real time rtp same day savings saving checking chk ckg sav share shares money
  market mma brokerage regular personal business ending number no ref reference conf confirmation transaction trans trn id memo
  llc inc corp ltd co lp pllc posted misc other dda move moved jan feb mar apr may jun jul aug sep sept oct nov dec`.split(/\s+/));

// What one bank line says: the other party it names, if any, and whether it
// speaks of a transfer or of an account.
function bankLine(payee, description, ownNames) {
  const plain = value => ` ${normalizeLedgerText(value)} `.replace(/ (?:ref|reference|conf|confirmation|transaction)(?: (?:no|number|id))? (?=\S*\d)\S+/g, ' ')
    .replace(knownBanks, ' ');
  const named = value => {
    const words = new Set(plain(value).split(' ').filter(word => word.length > 1 && !/\d/.test(word)));
    for (const own of ownNames) if (own.every(word => words.has(word))) for (const word of own) words.delete(word);
    return new Set([...words].filter(word => !channelWords.has(word)));
  };
  const text = `${plain(description)} ${plain(payee)}`;
  return { names: new Set([...named(payee), ...named(description)]), payeeNamed: named(payee).size > 0 && !accountWord.test(plain(payee)),
    transfer: transferWord.test(text), account: accountWord.test(text), rail: personRail.test(text) };
}

function possibleOwnMove(row, ownNames) {
  const category = normalizeLedgerText(row.category);
  // The owner's own word that a deposit is income settles it.
  if (row.category_basis === 'confirmed' && /\b(?:income|sales?|revenue)\b/.test(category) && !/\b(?:not|non|no)\b/.test(category)) return false;
  // A payment platform's payout is sales money, also when its account is connected.
  if (platformReceipt(row.payee, row.description)) return false;
  const into = bankLine(row.payee, row.description, ownNames);
  if (row.mirrored) {
    // The same amount left another own account within three days. It stays
    // possible unless the two lines point at different outside parties, or one
    // names an outside party and the other (a check, cash) speaks of no move.
    const out = bankLine(row.out_payee, row.out_description, ownNames);
    const [fewer, more] = into.names.size <= out.names.size ? [into, out] : [out, into];
    const moves = line => line.transfer || line.account, sends = line => moves(line) || line.rail;
    if (!more.names.size || !fewer.names.size && sends(more) && sends(fewer) ||
        fewer.names.size && [...fewer.names].every(name => more.names.has(name)) ||
        moves(into) && moves(out) && !into.rail && !out.rail) return true;
  }
  // One side only: a transfer in from an account that this Brain does not hold.
  return !into.rail && (into.transfer || accountTransferCategory.test(category)) &&
    (!into.names.size || into.account && !into.payeeNamed);
}

const traceColumn = (amount, engine) => amount
  ? `,json_group_array(json_array(id,account_slug,posted_on,${amount},${engine ? 'money_kind' : 'account_kind'})) AS entries` : '';
const grouped = (measure, table, where = '', trace = '') =>
  `SELECT currency, ${measure} AS figure, count(*) AS evidence${trace} FROM ${table} ${where} GROUP BY currency ORDER BY currency`;

// Q5 shares the vocabulary, never the engine's processor or movement decisions.
// Only the structured payee can be an exact identity. A memo needs bank wording.
const platform = `(?:${PLATFORM_NAMES.join('|')})`;
const recorded = new RegExp(`^${platform}(?: inc| payments)?$`);
const descriptor = new RegExp([
  `^(?:ach credit )?${platform}(?: inc| payments)? (?:payout|transfer|refunds?|dispute|chargeback|(?:rolling )?reserve)(?: |$)`,
  `^${platform} inc deposit(?: |$)`,
  `^orig co name ${platform} orig id [a-z0-9]+ .+ co entry descr (?:transfer|payout)(?: |$)`,
  `^transfer from ${platform}$`,
  '^square inc sq[0-9]{6} [a-z0-9]+$',
].join('|'));

function platformReceipt(payee, description) {
  const name = normalizeLedgerText(payee), memo = normalizeLedgerText(description);
  const named = recorded.test(name) ||
    (/[.,]/.test(payee) && recorded.test(normalizeLedgerText(payee.replace(/[.,]/g, ''))));
  if (!named && !descriptor.test(memo)) return false;
  // Possible advances stay in the payer comparison even on a named platform.
  const words = memo + ' ' + name;
  return !(/\b(?:stripe|square|sq|paypal|shopify)\b/.test(words) &&
    /\b(?:capital|loans?|lending|advance|financing)\b/.test(words));
}

function rawWinners(rows) {
  // A genuinely empty month has a sentinel. A partial read cannot prove a
  // winner, even if the missing postings would all have been excluded.
  if (!rows.length) throw new Error();
  if (rows.some(row => row.overflow)) return rows;
  if (rows.length === 1 && rows[0].evidence === null && rows[0].id === null) return [];
  const totals = new Map(), highest = new Map(), seen = new Set();
  for (const { id, currency, label, payee, description, figure, evidence,account_slug,posted_on,account_kind } of rows) {
    if (evidence !== rows.length || !Number.isSafeInteger(id) || seen.has(id) ||
        !Number.isSafeInteger(figure) || figure <= 0 ||
        typeof currency !== 'string' || typeof label !== 'string' || payee === undefined || description === undefined)
      throw new Error();
    seen.add(id);
    if (platformReceipt(payee, description)) continue;
    const key = JSON.stringify([currency, label]);
    const group = totals.get(key) || { currency, label, figure: 0, evidence: 0 };
    group.figure += figure;
    if (account_slug) (group.entries ??= []).push([id,account_slug,posted_on,figure,account_kind]);
    group.evidence++;
    if (!Number.isSafeInteger(group.figure)) throw new Error();
    totals.set(key, group);
    highest.set(currency, Math.max(highest.get(currency) || 0, group.figure));
  }
  return [...totals.values()].filter(row => row.figure === highest.get(row.currency));
}

const largestPayer = (table, payer, measure, where, trace) => `WITH payers AS (
  SELECT currency, ${payer} AS label, sum(${measure}) AS figure, count(*) AS evidence${traceColumn(trace && measure,true)}
  FROM ${table} WHERE ${where} AND ${measure}>0 AND ${payer} IS NOT NULL GROUP BY currency,${payer}
), ranked AS (
  SELECT *, rank() OVER (PARTITION BY currency ORDER BY figure DESC) AS ranking FROM payers
) SELECT currency,label,figure,evidence${trace ? ',entries' : ''} FROM ranked WHERE ranking=1 ORDER BY currency,label`;
const overlap = (table, where, marked, trace) => {
  const amount = marked
    ? 'CASE WHEN duplicate_minor>0 THEN duplicate_minor WHEN marked=0 AND account_slug>first_account THEN amount_minor ELSE 0 END'
    : 'CASE WHEN account_slug>first_account THEN amount_minor ELSE 0 END';
  return `WITH postings AS (
  SELECT *,min(account_slug) OVER (PARTITION BY posted_on,currency,direction,amount_minor) AS first_account
    ${marked ? ',max(duplicate_minor) OVER (PARTITION BY posted_on,currency,direction,amount_minor) AS marked' : ''}
  FROM ${table} ${where}
) ${grouped('sum('+amount+')','postings','',traceColumn(trace && amount,marked))}`;
};

const repeating = (table, payer, measure, where, lastMonth, trace) => `WITH history AS (
  SELECT currency, ${payer} AS label, posted_on, ${measure} AS figure,
    ${trace ? `json_array(json_array(id,account_slug,posted_on,${measure},${table==='txn'?'money_kind':'account_kind'})) AS entries,` : ''}
    lag(posted_on) OVER (PARTITION BY currency,${payer} ORDER BY posted_on,id) AS prior_day,
    lag(${measure}) OVER (PARTITION BY currency,${payer} ORDER BY posted_on,id) AS prior_amount,
    row_number() OVER (PARTITION BY currency,${payer} ORDER BY posted_on DESC,id DESC) AS latest
  FROM ${table} WHERE ${where} AND ${measure}>0 AND ${payer} IS NOT NULL
)
SELECT currency,label,figure,2 AS evidence${trace?',entries':''} FROM history WHERE latest=1 AND posted_on>='${lastMonth}'
  AND substr(posted_on,1,7)<>substr(prior_day,1,7)
  AND julianday(posted_on)-julianday(prior_day) BETWEEN 25 AND 35
  AND abs(figure-prior_amount)*10<=prior_amount ORDER BY currency,label`;

function balances(kind, through, tenant, engine, environment, accountKind, trace) {
  const accountFilter = `${engine ? 'a.account_kind' : accountKind} IN (${kind}) AND a.superseded_by_id IS NULL
    AND a.status<>'closed' AND a.tenant_id=${tenant}`;
  const snapshotFilter = `b.tenant_id=a.tenant_id AND b.account_slug=a.account_slug
    AND b.currency=a.currency AND b.basis_state='confirmed' AND b.as_of_date<='${through}'
    AND b.current_minor IS NOT NULL`;
  const accounts = engine
    ? `SELECT a.tenant_id,a.account_slug,a.currency,(SELECT json_array(b.id,a.account_slug,b.as_of_date,b.current_minor,a.account_kind,b.recorded_at) AS entry FROM fin_balance_snapshots b WHERE ${snapshotFilter}
       ORDER BY b.as_of_date DESC,b.recorded_at DESC,b.id DESC LIMIT 1) AS balance
       FROM fin_accounts a WHERE ${accountFilter}`
    : `SELECT a.tenant_id,a.account_slug,a.currency,json_array(b.id,a.account_slug,b.as_of_date,b.current_minor,${accountKind},b.recorded_at) AS balance FROM fin_accounts a LEFT JOIN fin_balance_snapshots b
       ON ${snapshotFilter} AND ${moneyLedgerScopeSql('fin_balance_snapshots', 'b', environment)}
       WHERE ${accountFilter} AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)} AND NOT EXISTS (
         SELECT 1 FROM fin_balance_snapshots newer WHERE newer.tenant_id=b.tenant_id
           AND newer.account_slug=b.account_slug AND newer.currency=b.currency AND newer.basis_state='confirmed'
           AND newer.as_of_date<='${through}' AND newer.current_minor IS NOT NULL
           AND ${moneyLedgerScopeSql('fin_balance_snapshots', 'newer', environment)}
           AND (newer.as_of_date,newer.recorded_at,newer.id)>(b.as_of_date,b.recorded_at,b.id)
       )`;
  const amount = "json_extract(balance,'$[3]')";
  return `SELECT currency, CASE WHEN count(${amount})=count(*) THEN sum(${amount}) END AS figure,
    count(${amount}) AS evidence${trace ? ',json_group_array(json(balance)) AS entries' : ''}
    FROM (SELECT x.*,row_number() OVER (PARTITION BY x.tenant_id,coalesce(l.live_account_slug,x.account_slug)
      ORDER BY json_extract(balance,'$[2]') DESC,json_extract(balance,'$[5]') DESC,json_extract(balance,'$[0]') DESC) AS rn
      FROM (${accounts}) x LEFT JOIN (${currentMoneyLinksSql.replaceAll('mq_base_accounts','fin_accounts')}) l
        ON x.tenant_id=l.tenant_id AND x.account_slug IN (l.live_account_slug,l.manual_account_slug))
    WHERE rn=1 GROUP BY currency ORDER BY currency`;
}

function questions(today, tenant, environment, zone, trace = false, accountKind = reviewedKind, copies = '[]') {
  const [from, to] = month(today, -1);
  const [history, earlierEnd] = month(today, -3);
  const filter = (start, end) => `tenant_id=${tenant} AND posted_on BETWEEN '${start}' AND '${end}'`;
  const current = filter(from, to);
  const rawQuery = (sql, start = from, end = to, open = false, payerDetails = false) => {
    // The left join emits a sentinel even when the query has no evidence.
    // That distinguishes a genuinely empty period from a capped scan.
    return [`${raw(environment, open, payerDetails, accountKind)}, report AS (${sql}), cap AS (SELECT count(*)>10000 AS overflow FROM posted)
      SELECT report.*,cap.overflow FROM cap LEFT JOIN report ON NOT cap.overflow`,
    [start, end, copies, start, end]];
  };
  const sums = (engine, oracle, start = from, end = to) => [
    grouped(`SUM(${engine})`, 'txn', `WHERE ${filter(start, end)}`,traceColumn(trace && engine,true)),
    rawQuery(grouped(`sum(${oracle})`, 'activity','',traceColumn(trace && oracle,false)), start, end),
    { from: start, through: end },
    // Second reading: the far bound, plus each posting that separates it from the first.
    rawQuery(`SELECT currency, sum(${oracle}_open) AS figure, count(*) AS evidence,
      json_group_array(abs(${oracle}_open-${oracle})) FILTER (WHERE ${oracle}_open<>${oracle}) AS parts
      FROM activity GROUP BY currency ORDER BY currency`, start, end, true),
  ];
  const receipts = open => {
    const measure = open ? 'received_open' : 'received';
    return rawQuery(`SELECT id,currency,payer AS label,payee,description,${trace?'account_slug,posted_on,account_kind,':''}${measure} AS figure,count(*) OVER () AS evidence
      FROM activity WHERE ${measure}>0 AND payer IS NOT NULL`, from, to, open, true);
  };
  const balance = (kind, date) => {
    // The independent anti-join still ranks raw observations and counts
    // evidence itself. Both readings must ask about the same bank membership.
    const inputs = positionInputs({ day: date < today ? date : null, through: date, zone }, environment, false);
    return [balances(kind,date,tenant,true,environment,accountKind,trace),
      [`WITH ${inputs}, fin_balance_snapshots AS (SELECT * FROM mq_position),
        fin_accounts AS (SELECT a.* FROM main.fin_accounts a WHERE NOT EXISTS (
          SELECT 1 FROM mq_removed r WHERE r.tenant_id=a.tenant_id AND r.account_slug=a.account_slug))
        ${balances(kind,date,'?',false,environment,accountKind,trace)}`]];
  };
  // Fifth entry, income questions only: deposits that may be own transfers.
  const own = (start = from, end = to) => rawQuery(nominations(tenant), start, end, false, true);
  // Owner rehearsal order. The affordability question checks its opening cash
  // figure. The recurring-pay question checks the observed deposit pattern.
  return [
    [...sums('income_minor', 'received'), own()],
    sums('expense_minor+interest_expense_minor', 'spent'),
    balance("'checking'", today),
    balance("'savings'", to),
    [largestPayer('txn', 'payer_group', 'income_minor', `${current} AND processor IS NULL`,trace),
      receipts(false), { from, through: to }, receipts(true), own()],
    sums("CASE WHEN money_kind='own_transfer' AND direction='outflow' THEN amount_minor ELSE 0 END", 'moved'),
    [overlap('txn', `WHERE ${current}`, true,trace), rawQuery(overlap('activity', '', false,trace)), { from, through: to }],
    [repeating('txn', 'payer_group', 'income_minor', `${filter(history, to)} AND processor IS NULL`, from,trace),
      rawQuery(repeating('activity', 'payer', 'received', '1=1', from,trace), history, to), { from: history, through: to },
      rawQuery(repeating('activity', 'payer', 'received_open', '1=1', from), history, to, true), own(history, to)],
    [...sums('income_minor', 'received', history, earlierEnd), own(history, earlierEnd)],
    balance(cash, today),
  ];
}

function verdict(result, truth, question) {
  const confidence = ['High', 'Medium', 'Low'].includes(result?.confidence?.level)
    ? result.confidence.level : 'unknown';
  const unavailable = { pass: false, difference: 'unknown', confidence, coverage: 'incomplete' };
  const unavailableBecause = (reason, reason_code) => ({ ...unavailable, reason, reason_code });
  if (truth.some(row => row.overflow)) return unavailableBecause('oracle_limit', 'ORACLE_LIMIT_EXCEEDED');
  if ([3, 4, 10].includes(question) && truth.some(row => row.figure === null))
    return unavailableBecause('balance_observation_missing', 'FIGURE_UNAVAILABLE');
  if (!result?.complete) return unavailableBecause('input_incomplete', 'ENGINE_INCOMPLETE');
  if (result.truncated) return unavailableBecause('result_truncated', 'ENGINE_TRUNCATED');
  if (!Array.isArray(result.rows) || [...result.rows, ...truth].some(row => !Number.isSafeInteger(row.figure)))
    return unavailableBecause('figure_unavailable', 'FIGURE_UNAVAILABLE');
  if (confidence === 'unknown') return unavailableBecause('confidence_unavailable', 'CONFIDENCE_UNAVAILABLE');
  const accounts = result.evidence?.accounts?.filter(account => account.open_in_period !== false) ?? [];
  const coverage = truth.length === 0 && result.rows.length === 0 ? 'no_records'
    : accounts.length && accounts.every(account => account.period_verified) ? 'verified' : 'limited';
  const key = row => JSON.stringify([row.currency, row.label ?? null]);
  const expected = new Map(truth.map(row => [key(row), row.figure]));
  let difference = 0;
  for (const row of result.rows) {
    const value = expected.get(key(row));
    if (value === undefined) return { ...unavailable, coverage, reason_code: 'RESULT_KEYS_MISMATCH' };
    difference = Math.max(difference, Math.abs(row.figure - value));
    expected.delete(key(row));
  }
  if (expected.size) return { ...unavailable, coverage, reason_code: 'RESULT_KEYS_MISMATCH' };
  return { pass: difference === 0 && (coverage !== 'no_records' || question === 9),
    difference: difference === 0 ? 'none' : difference < 100 ? 'small' : 'large',
    confidence, coverage, ...(coverage === 'no_records' && question !== 9 ? { reason: 'no_records' } : {}),
    reason_code: difference ? 'FIGURE_MISMATCH' : coverage === 'no_records' && question !== 9 ? 'NO_RECORDS' : 'CHECK_OK' };
}

// Whole unsettled postings must account for the entire gap. A range alone
// would let a dropped or doubled posting hide behind a larger transfer.
function explains(gap, parts) {
  if (!Array.isArray(parts) || parts.length > 40 || parts.some(part => !Number.isSafeInteger(part) || part <= 0)) return false;
  let sums = new Set([0]);
  for (const part of parts) {
    const next = new Set(sums);
    for (const sum of sums) if (sum + part <= gap) next.add(sum + part);
    if (next.size > 50000) return false;
    sums = next;
  }
  return sums.has(gap);
}

// True only when the bank records alone account for the disagreement as
// movement the first reading could not pair. The caller then reports the
// question as not settled: never as passed, and no longer as a wrong figure.
function unsettledMovement(result, truth, open, question) {
  const key = row => JSON.stringify([row.currency, row.label ?? null]);
  const keyed = rows => new Map(rows.map(row => [key(row), row]));
  const engine = keyed(result.rows), first = keyed(truth), second = keyed(open);
  if (engine.size !== result.rows.length || second.size !== open.length || first.size !== truth.length ||
      open.some(row => !Number.isSafeInteger(row.figure))) return false;
  if ([5, 8].includes(question))
    return engine.size === second.size && [...engine].every(([name, row]) => second.get(name)?.figure === row.figure);
  if (engine.size !== first.size || engine.size !== second.size) return false;
  for (const [name, row] of engine) {
    const near = first.get(name), far = second.get(name);
    if (!near || !far) return false;
    const gap = row.figure - near.figure;
    // Agreement with either whole reading needs no search.
    if (gap === 0 || row.figure === far.figure) continue;
    let parts;
    try { parts = JSON.parse(far.parts); } catch { return false; }
    if (Math.sign(gap) !== Math.sign(far.figure - near.figure) || !explains(Math.abs(gap), parts)) return false;
  }
  return true;
}

// The figure stays as it is. Only the word "pass" is withheld, and only while a
// deposit inside this answer may still be the owner's own transfer.
async function ownMoveVerdict(env, { decided, result, question, tenant, statement: [sql, binds] }) {
  const unsettled = (reason, reason_code) => ({ pass: false, difference: 'unknown', confidence: decided.confidence,
    coverage: 'incomplete', reason, reason_code });
  try {
    const rows = (await boundedRead(() => read(env, sql, tenant, ...binds))).filter(row => row.evidence !== null || row.overflow);
    if (rows.some(row => row.overflow)) return unsettled('oracle_limit', 'ORACLE_LIMIT_EXCEEDED');
    const answered = new Set(result.rows.map(row => JSON.stringify([row.currency, row.label])));
    const counted = [5, 8].includes(question) ? rows.filter(row => answered.has(JSON.stringify([row.currency, row.label]))) : rows;
    if (!counted.length) return decided;
    const ownNames = (await boundedRead(() => read(env, ownNamesSql, tenant)))
      .map(row => normalizeLedgerText(row.name).split(' ').filter(word => word.length > 1 && !/\d|^(?:llc|inc|corp|ltd|co|lp|pllc)$/.test(word)))
      .filter(words => words.length);
    if (counted.some(row => possibleOwnMove(row, ownNames))) return unsettled('own_transfer_unproved', 'FIGURE_UNAVAILABLE');
    return rows.length > nominationLimit ? unsettled('oracle_limit', 'ORACLE_LIMIT_EXCEEDED') : decided;
  } catch (error) {
    return unsettled(error?.name === 'TimeoutError' ? 'query_timeout' : 'oracle_unavailable', 'SELFCHECK_QUERY_FAILED');
  }
}

// Only the admin's explicit detail request can collect these lines. A second
// read can explain a verdict, never change it. Check both totals and the row
// identities before naming a posting. Never export a payer, memo or feed ID.
const groupKey = row => JSON.stringify([row.currency,row.label ?? null]);
function contributions(row, original, question) {
  if (!original && !row) return new Map();
  if (!row || !original || row.figure !== original.figure || row.evidence !== original.evidence) throw new Error();
  const entries = Array.isArray(row.entries) ? row.entries : JSON.parse(row.entries);
  if (entries.length !== (question===8 ? 1 : row.evidence)) throw new Error();
  const byId = new Map();
  let total = 0n;
  for (const [id,account,date,amount,kind] of entries) {
    if (!Number.isSafeInteger(id) || byId.has(id) || !Number.isSafeInteger(amount) ||
        !/^[a-z0-9_-]{1,64}$/i.test(account) || !/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error();
    total += BigInt(amount);
    byId.set(id,{account,date,amount,kind:/^[a-z_]{1,40}$/.test(kind) ? kind : 'unknown'});
  }
  if (total !== BigInt(original.figure)) throw new Error();
  return byId;
}

async function ownerComparison({question, result, truth, stored, period, replay}) {
  const keyed = rows => new Map(rows.map(r=>[groupKey(r),r]));
  const answer = keyed(result.rows), check = keyed(truth);
  const lines = [];
  const balance = [3,4,10].includes(question);
  let left, right;
  try {
    // Keep the extra reads inside the CLI's per-question deadline, even
    // following the two independent readings and the engine's full budgets.
    const [rawRows,engine] = await boundedRead(replay);
    if (engine.complete && !engine.truncated && !rawRows.some(r=>r.overflow)) {
      left = keyed(engine.rows);
      right = keyed(rawRows);
    }
  } catch { /* Show the original figures even if the detail read fails. */ }
  for (const key of new Set([...answer.keys(),...check.keys()])) {
    const a = answer.get(key), b = check.get(key);
    if (a?.figure === b?.figure) continue;
    const currency = (a || b).currency;
    if (!/^[A-Z]{3}$/.test(currency)) continue;
    const value = n => n == null ? 'absent' : moneyMinorText(n,currency);
    const direction = (x,y) => {
      const gap = BigInt(x)-BigInt(y);
      return `${value(gap < 0n ? -gap : gap)} ${gap < 0n ? 'lower' : 'higher'}`;
    };
    lines.push(`Money ${question} ${period}, ${currency} answer ${value(a?.figure)}, ${stored?'before account type reviews':'independent check'} ${value(b?.figure)}` +
      (a && b ? `, answer ${direction(a.figure,b.figure)}.` : '. Groups differ.'));
    try {
      const x = contributions(left.get(key),a,question), y = contributions(right.get(key),b,question);
      let count = 0;
      for (const id of new Set([...x.keys(),...y.keys()])) {
        const m = x.get(id), n = y.get(id), row = m || n;
        if (m?.amount === n?.amount || !(m?.amount || n?.amount)) continue;
        if (++count > 50) continue;
        const source = `${row.date} ${row.account} ${balance?'balance':'posting'} #${id}`;
        const reading = r => r ? `${r.kind.replaceAll('_',' ')} ${value(r.amount)}` : 'excluded';
        lines.push(`  ${source}. Answer ${reading(m)}, ${stored?'stored type':'check'} ${reading(n)}. Answer ${direction(m?.amount ?? 0,n?.amount ?? 0)}.`);
      }
      if (count>50) lines.push(`  ${count-50} more differing rows not shown.`);
    } catch { lines.push('  Could not verify the individual rows against both totals.'); }
  }
  return lines;
}

async function newestCitation(env, retrieve) {
  const candidates = index => read(env, `SELECT doc_uid,source,title FROM documents${index}
    WHERE deleted_at IS NULL AND source IN ('gmail','drive')
    ORDER BY coalesce(document_date,ingested_at) DESC, ingested_at DESC, doc_uid LIMIT 1`);
  let records;
  try {
    // SQLite can otherwise choose the source index and sort every live match.
    records = await candidates(' INDEXED BY idx_documents_answer_selfcheck_newest');
  } catch (error) {
    // Schema 95 only requires a marker. Older ACCJOIN builds may have the index.
    if (!/no such index:\s*idx_documents_answer_selfcheck_newest\b/i.test(String(error?.message))) throw error;
    records = await candidates('');
  }
  const [newest] = records;
  if (!newest?.title) return null;
  return await retrieve(newest) === true;
}

export async function answerSelfcheck(env, { now = Date.now, query = queryMoney, retrieve, question: selected, ownerDetails = false } = {}) {
  if (selected !== undefined && (!Number.isInteger(selected) || selected < 1 || selected > 10))
    throw new TypeError('The answer check needs a question number from 1 to 10.');
  const started = now();
  const today = localDateFor({ timeZone: env.BRAIN_TIMEZONE, now: started }).date;
  const tenant = env.BANK_FEED_TENANT || DEFAULT_TENANT;
  const money = [];
  let documentRetryable = false;
  const checkDocument = selected === undefined || selected === 1;
  const document = checkDocument
    ? boundedRead(() => newestCitation(env, retrieve)).catch(error => {
      documentRetryable = error?.name === 'TimeoutError' ||
        ['d1_timeout', 'd1_overloaded'].includes(searchFailureCategory(error).category);
      return null;
    }) : null;
  // A diagnostic timeout must not put ordinary owner queries on cooldown.
  const queryOptions = { now: () => started, timeoutMs: 10000,
    cooldown: { get: async () => 0, set: async () => {} } };
  const tenantLiteral = "'" + tenant.replaceAll("'", "''") + "'";
  const environment = moneyPlaidEnvironment(env);
  for (let [index, [sql, first, window, second, ownMoves]] of questions(today, tenantLiteral, environment, env.BRAIN_TIMEZONE).entries()) {
    const question = index + 1;
    let copies = '[]';
    if (selected !== undefined && selected !== question) continue;
    const oracle = async ([statement, binds = []]) => {
      const rows = await boundedRead(() => read(env, statement, tenant, ...binds));
      return question === 5 ? rawWinners(rows) : rows.filter(row => row.evidence !== null || row.overflow);
    };
    let truth;
    try {
      truth = await oracle(first);
    } catch (error) {
      money.push({ question, ...verdict(null, [], question),
        reason: error?.name === 'TimeoutError' ? 'query_timeout' : 'oracle_unavailable', reason_code: 'SELFCHECK_QUERY_FAILED' });
      continue;
    }
    try {
      // Literal SQL dates alone do not bound the frozen clean-money snapshot
      // below its overflow threshold. Use the supported explicit period too.
      const result = await query(env, { sql, max_rows: 100, ...window }, queryOptions);
      let decided = verdict(result, truth, question);
      const differs = () => ['FIGURE_MISMATCH', 'RESULT_KEYS_MISMATCH'].includes(decided.reason_code);
      if (window && differs()) {
        try {
          copies = (await boundedRead(() => read(env, setAsideSql(environment, started), tenant, window.from, window.through)))[0].ids;
          if (copies !== '[]') {
            [, first, , second] = questions(today, tenantLiteral, environment, env.BRAIN_TIMEZONE, false, reviewedKind, copies)[index];
            truth = await oracle(first);
            decided = verdict(result, truth, question);
          }
        } catch { /* The first reading's disagreement stands. */ }
      }
      const disputed = differs();
      if (second && disputed) {
        try {
          const open = await oracle(second);
          if (!open.some(row => row.overflow) && unsettledMovement(result, truth, open, question))
            decided = { pass: false, difference: 'unknown', confidence: decided.confidence, coverage: 'incomplete',
              reason: 'movement_unsettled', reason_code: 'FIGURE_UNAVAILABLE' };
        } catch { /* The first reading's disagreement stands. */ }
      }
      const agreed = decided.pass;
      if (ownMoves && agreed) decided = await ownMoveVerdict(env, { decided, result, question, tenant, statement: ownMoves });
      const receipt = { question, ...decided };
      money.push(receipt);
      if (ownerDetails && selected && (disputed || agreed && [1,3,9,10].includes(question))) {
        try {
          // Also explain an old warning that disappears with the reviewed type.
          const stored = !disputed;
          if (stored && !(await boundedRead(()=>read(env,`SELECT 1 FROM fin_accounts a
            WHERE a.tenant_id=? AND a.superseded_by_id IS NULL AND ${reviewedKind}<>a.account_kind LIMIT 1`,tenant))).length) continue;
          const [detailSql, detailRaw] = questions(today,tenantLiteral,environment,env.BRAIN_TIMEZONE,true,stored?'a.account_kind':reviewedKind,copies)[index];
          const baseline = stored ? await oracle(detailRaw) : truth;
          if (stored && !['FIGURE_MISMATCH','RESULT_KEYS_MISMATCH'].includes(verdict(result,baseline,question).reason_code)) continue;
          const period = window ? window.from+' to '+window.through : 'through '+(question===4?month(today,-1)[1]:today);
          receipt.owner_lines = await ownerComparison({question,result,truth:baseline,stored,period,
            replay:async()=>[stored ? baseline : await oracle(detailRaw),
              await query(env,{sql:detailSql,max_rows:100,...window},queryOptions)]});
        } catch { /* Optional diagnostics must never replace the verdict. */ }
      }
    } catch (error) {
      money.push({ question, ...verdict(null, [], question), reason: answerSelfcheckErrorReason(error), reason_code: 'SELFCHECK_QUERY_FAILED' });
    }
  }
  const citation = await document;
  return { money, document: checkDocument ? citation === true : null,
    ...(selected === undefined ? {} : { protocol: 2, checked_at: new Date(started).toISOString(),
      ...(checkDocument && citation === null ? { document_not_finished: true } : {}),
      ...(documentRetryable ? { document_retryable: true } : {}) }) };
}
