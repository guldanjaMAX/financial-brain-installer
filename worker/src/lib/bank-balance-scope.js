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

export function removedAccount(row) {
  return { tenant_id: row.tenant_id, account_slug: row.account_slug, label: row.label || row.account_slug,
    reason: 'bank_removed', last_confirmed_as_of: row.last_confirmed_as_of };
}

export const removedBalanceText = (row, date) => `${row.label} left out of cash (bank removed).` +
  (row.last_confirmed_as_of ? ` Last balance on ${date(row.last_confirmed_as_of)}.` : '');
