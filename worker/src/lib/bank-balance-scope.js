// Disconnection is a boundary on a position, never on transaction history.
// Compare the instant with the end of the requested owner day, not the date
// on the last observation. An undated request always uses current membership.
import { calendarDay, localMidnight, retrievalTimeZone } from './query-intent.js';
import { MONEY_TABLE_COLUMNS } from './money-query-columns.js';

export function removedBankSql(row, day, zone) {
  let cutoff = '';
  if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day))) {
    const [y, m, d] = day.split('-').map(Number);
    const end = localMidnight(calendarDay(y, m, d + 1), retrievalTimeZone(zone));
    cutoff = ` AND julianday(i.removed_at)<julianday('${new Date(end).toISOString()}')`;
  }
  return `(${row}.source_feed GLOB 'bank-feed:*' AND EXISTS (
    SELECT 1 FROM main.bank_feed_items i WHERE i.tenant_id=${row}.tenant_id
      AND i.item_ref=substr(${row}.source_feed,11) AND i.status='removed'${cutoff}))`;
}

// Input relations have already been restricted to the caller's environment.
// Only a bank-bound deposit can leave current cash. Choose independent
// observations before ranking, including older balances from another Item.
// A parsed statement with no companion snapshot has its own source and ID.
// Never project its closing over a stored (possibly recomputed) observation.
export function positionCtes({ accounts, balances, statements, day, zone, through = day }) {
  if (!/^\d{4}-\d\d-\d\d$/.test(through)) throw new Error('Balance cutoff unavailable');
  const statement = { id: '-s.id', as_of_date: 's.period_end', current_minor: 's.closing_balance_minor',
    available_minor: 'NULL', provider_position_minor: 'NULL' };
  const columns = MONEY_TABLE_COLUMNS.fin_balance_snapshots;
  return `mq_retired AS MATERIALIZED (
    SELECT a.tenant_id,a.account_slug FROM ${accounts} a
    WHERE a.superseded_by_id IS NULL AND a.account_kind IN ('checking','savings')
      AND a.balance_role='asset' AND ${removedBankSql('a',day,zone)}),
  mq_position AS (
    SELECT ${columns.map(c=>'b.'+c).join(',')} FROM ${balances} b
    WHERE ((b.basis_state='confirmed' AND b.current_minor IS NOT NULL) OR NOT EXISTS (
      SELECT 1 FROM mq_retired r WHERE r.tenant_id=b.tenant_id AND r.account_slug=b.account_slug))
      AND NOT (b.provenance='feed' AND ${removedBankSql('b',day,zone)}
      AND EXISTS (SELECT 1 FROM ${accounts} a WHERE a.tenant_id=b.tenant_id AND a.account_slug=b.account_slug
        AND a.superseded_by_id IS NULL AND a.account_kind IN ('checking','savings') AND a.balance_role='asset'
        AND a.source_feed GLOB 'bank-feed:*'))
    UNION ALL
    SELECT ${columns.map(c=>statement[c] || 's.'+c).join(',')} FROM ${statements} s
      JOIN mq_retired r ON r.tenant_id=s.tenant_id AND r.account_slug=s.account_slug
    WHERE s.parse_state='parsed' AND s.basis_state='confirmed' AND s.closing_balance_minor IS NOT NULL
      AND s.superseded_by_id IS NULL AND s.provenance<>'feed'
      AND NOT EXISTS (SELECT 1 FROM ${balances} b WHERE b.tenant_id=s.tenant_id AND b.account_slug=s.account_slug
        AND b.as_of_date=s.period_end AND b.basis_state='confirmed' AND b.current_minor IS NOT NULL
        AND b.source_doc_uid IS s.source_doc_uid AND b.provenance=s.provenance)),
  mq_removed AS (
    SELECT r.*,(SELECT MAX(b.as_of_date) FROM ${balances} b WHERE b.tenant_id=r.tenant_id
      AND b.account_slug=r.account_slug AND b.basis_state='confirmed' AND b.current_minor IS NOT NULL
      AND b.as_of_date<='${through}') AS last_confirmed_as_of
    FROM mq_retired r WHERE NOT EXISTS (SELECT 1 FROM mq_position p
      WHERE p.tenant_id=r.tenant_id AND p.account_slug=r.account_slug AND p.as_of_date<='${through}'
        AND p.basis_state='confirmed' AND p.current_minor IS NOT NULL))`;
}

// One cutoff, or the latest balances, ask for a position. Several days, or a
// table by day or month, ask for history: a bank removed later still belonged
// to those days, so history keeps every saved row. Returns undefined for
// history, null for the current position, or the one day that was asked.
export function balanceQuestionDay(tokens, declared = null, isDay = value => /^\d{4}-\d\d-\d\d$/.test(value)) {
  const at = (i, ...values) => tokens[i]?.kind !== 'string' && values.includes(tokens[i]?.v);
  const opener = i => { for (let j = i - 1, n = 0; j >= 0; j--) if (at(j, ')')) n++; else if (at(j, '(') && n-- === 0) return j; return -1; };
  const within = (i, ...names) => at(opener(i) - 1, ...names);
  const until = (i, ...stops) => { for (let n = 0; i < tokens.length; i++) if (at(i, '(')) n++; else if (at(i, ')') && n-- === 0 || !n && at(i, ...stops)) break; return i; };
  const savedDay = (from, to) => tokens.slice(from, to).some((_, k) => at(from + k, 'as_of_date') && !within(from + k, 'max', 'min'));
  // A date that limits payments or coverage says nothing about the balance day.
  const elsewhere = i => { while (--i >= 0 && !at(i, 'where', 'select', 'on', 'when', 'having', 'as_of_date'))
    if (tokens[i].kind !== 'string' && /^(?:posted|authorized|opened|closed)_on$|^(?:period|covered)_|_at$/.test(tokens[i].v)) return true; return false; };
  const days = new Set(), closing = new Set(), shown = new Set();
  let latest = false, exact = false, table = false;
  tokens.forEach((t, i) => {
    if (t.kind === 'string') {
      const month = /^(\d{4})-(0[1-9]|1[0-2])-?%?$/.exec(t.v);
      const day = isDay(t.v) ? t.v : month && new Date(Date.UTC(+month[1], +month[2], 0)).toISOString().slice(0, 10);
      if (!day || elsewhere(i)) return;
      days.add(day);
      if (!at(i - 1, 'between', '>') && !(at(i - 1, '=') && at(i - 2, '>'))) closing.add(day);
      exact ||= at(i - 1, 'like') || at(i - 1, '=') && !at(i - 2, '<', '>', '!');
    } else if (at(i, 'as_of_date')) latest ||= within(i, 'max');
    // Select items that show the saved day or its month, by place and by name.
    else if (at(i, 'select')) for (let from = i + 1, place = 1, end = until(from, 'from'); from < end; place++) {
      const to = until(from, ',', 'from');
      if (savedDay(from, to)) shown.add(String(place)).add(tokens[to - 1].v);
      from = to + 1;
    }
  });
  tokens.forEach((t, i) => {
    if (!at(i, 'by')) return;
    const end = until(i + 1, 'order', 'having', 'limit', 'window', 'rows', 'range', 'groups', 'union');
    const first = at(i + 2, '.') ? i + 3 : i + 1;
    if (at(i - 1, 'group', 'partition')) table ||= savedDay(i + 1, end) || tokens.slice(i + 1, end).some(x => shown.has(x.v));
    else if (at(first, 'as_of_date') && at(first + 1, 'desc')) latest ||= within(i, 'over') || at(end, 'limit') && at(end + 1, '1');
  });
  if (table || closing.size > 1 || !latest && days.size > 1) return undefined;
  const summed = tokens.some((_, i) => at(i, 'sum', 'total') && !tokens.slice(i, until(i + 2)).some(t => /^(?:amount|income|expense|credited)_minor$/.test(t.v)));
  if (!latest && !(days.size ? exact || summed && closing.size : summed)) return undefined;
  return [...closing][0] ?? declared;
}

export function removedAccount(row) {
  return { tenant_id: row.tenant_id, account_slug: row.account_slug, label: row.label || row.account_slug,
    reason: 'bank_removed', last_confirmed_as_of: row.last_confirmed_as_of };
}

export const removedBalanceText = (row, date) => `${row.label} left out of cash (bank removed).` +
  (row.last_confirmed_as_of ? ` Last balance on ${date(row.last_confirmed_as_of)}.` : '');
