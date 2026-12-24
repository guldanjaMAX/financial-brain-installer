// Disconnection is a boundary on a position, never on transaction history.
// Compare the instant with the end of the requested owner day, not the date
// on the last observation. An undated request always uses current membership.
import { calendarDay, localMidnight, retrievalTimeZone } from './query-intent.js';
import { MONEY_TABLE_COLUMNS } from './money-query-columns.js';

// A legacy account can have the public assignment reference but no saved
// feed. Never infer that binding from the bank name, mask or a raw ID.
export function boundSourceSql(a) {
  return `COALESCE(${a}.source_feed,(SELECT 'bank-feed:'||min(p.item_ref) FROM (
    SELECT tenant_id,item_ref,account_ref FROM main.plaid_account_entity_assignments
    UNION ALL SELECT tenant_id,item_ref,account_ref FROM main.simplefin_account_assignments
  ) p WHERE p.tenant_id=${a}.tenant_id AND p.account_ref=${a}.external_ref
  HAVING count(DISTINCT p.item_ref)=1))`;
}

function dayEnd(day, zone) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(localMidnight(calendarDay(y, m, d + 1), retrievalTimeZone(zone))).toISOString();
}

export function removedBankSql(row, day, zone) {
  let cutoff = '';
  if (/^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day))) {
    cutoff = ` AND julianday(COALESCE(q.requested_at,i.removed_at))<julianday('${dayEnd(day, zone)}')`;
  }
  // The owner's own disconnect counts from the moment it was asked, also while
  // the provider has not confirmed it. A permission the bank withdrew does not.
  return `(${row}.source_feed GLOB 'bank-feed:*' AND EXISTS (
    SELECT 1 FROM main.bank_feed_items i LEFT JOIN main.plaid_revocation_outbox q ON q.tenant_id=i.tenant_id AND q.item_ref=i.item_ref
    WHERE i.tenant_id=${row}.tenant_id AND i.item_ref=substr(${row}.source_feed,11)
      AND (i.status='removed' OR i.status='permission_revoked' AND q.state IN ('pending','retryable'))${cutoff}))`;
}

// Home reads one account at a time. As in mq_retired, a connection made
// after the requested day cannot fill a gap left by a removed source.
export function removedDepositSql(account, readings, day, zone) {
  const gone = removedBankSql(account, day, zone);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))) return gone;
  return `(${gone} OR (${account}.source_feed GLOB 'bank-feed:*' AND EXISTS (
    SELECT 1 FROM main.bank_feed_items j JOIN ${readings} o ON o.tenant_id=j.tenant_id
    WHERE j.tenant_id=${account}.tenant_id AND j.item_ref=substr(${account}.source_feed,11)
      AND julianday(j.connected_at)>=julianday('${dayEnd(day, zone)}')
      AND o.provenance='feed' AND ${removedBankSql('o', day, zone)})))`;
}

// An account that moved to another link is not removed. Its newest reading
// stays until the connected link has one of its own: an undone replacement and
// a new link that sent no balance both leave the owner's money where it was.
// (The confirmed readings of that one account; mq_moved below is the same rule.)
export function replacedReadingSql(account, readings) {
  return `(EXISTS (SELECT 1 FROM main.bank_feed_items j WHERE j.tenant_id=${account}.tenant_id
      AND j.item_ref=substr(${account}.source_feed,11) AND j.status='connected')
    AND EXISTS (SELECT 1 FROM ${readings} o WHERE o.source_feed=${account}.source_feed AND o.provenance='feed'))`;
}

// Input relations have already been restricted to the caller's environment.
// Only a bank-bound deposit can leave current cash. Choose independent
// observations before ranking, including older balances from another Item.
// A parsed statement with no companion snapshot has its own source and ID.
// Never project its closing over a stored (possibly recomputed) observation.
export function positionCtes({ accounts, balances, statements, day, zone, through = day }) {
  if (!/^\d{4}-\d\d-\d\d$/.test(through)) throw new Error('Balance cutoff unavailable');
  // A later connection cannot carry a removed balance across the intervening gap.
  const end = day && dayEnd(day, zone);
  const statement = { id: '-s.id', as_of_date: 's.period_end', current_minor: 's.closing_balance_minor',
    available_minor: 'NULL', provider_position_minor: 'NULL' };
  const columns = MONEY_TABLE_COLUMNS.fin_balance_snapshots;
  // Joined, never nested: Cloudflare refuses a statement whose conditions sit
  // more than 100 deep, and a limited connection already uses most of that.
  return `mq_gone AS MATERIALIZED (
    SELECT g.tenant_id,g.source_feed FROM (SELECT tenant_id,'bank-feed:'||item_ref AS source_feed FROM main.bank_feed_items) g
    WHERE ${removedBankSql('g',day,zone)}),
  mq_deposits AS MATERIALIZED (
    SELECT a.tenant_id,a.account_slug,${boundSourceSql('a')} AS source_feed FROM ${accounts} a WHERE a.superseded_by_id IS NULL
      AND a.account_kind IN ('checking','savings') AND a.balance_role='asset'),
  mq_retired AS MATERIALIZED (
    SELECT a.tenant_id,a.account_slug FROM mq_deposits a JOIN mq_gone g USING (tenant_id,source_feed)
    ${end ? `UNION SELECT a.tenant_id,a.account_slug FROM mq_deposits a
      JOIN main.bank_feed_items i ON i.tenant_id=a.tenant_id AND i.item_ref=substr(a.source_feed,11)
      JOIN ${balances} b ON b.tenant_id=a.tenant_id AND b.account_slug=a.account_slug
      JOIN mq_gone g ON g.tenant_id=b.tenant_id AND g.source_feed=b.source_feed
      WHERE julianday(i.connected_at)>=julianday('${end}') AND b.as_of_date<='${through}' AND b.provenance='feed'` : ''}),
  mq_moved AS MATERIALIZED (
    SELECT DISTINCT a.tenant_id,a.account_slug FROM mq_deposits a JOIN ${balances} o USING (tenant_id,account_slug,source_feed)
      JOIN main.bank_feed_items j ON j.tenant_id=a.tenant_id AND j.item_ref=substr(a.source_feed,11) AND j.status='connected'
    WHERE o.provenance='feed' AND o.basis_state='confirmed' AND o.current_minor IS NOT NULL AND o.as_of_date<='${through}'),
  mq_position AS (
    SELECT ${columns.map(c=>'b.'+c).join(',')} FROM ${balances} b
      LEFT JOIN mq_gone g ON g.tenant_id=b.tenant_id AND g.source_feed=b.source_feed
      LEFT JOIN mq_retired r ON r.tenant_id=b.tenant_id AND r.account_slug=b.account_slug
      LEFT JOIN mq_moved m ON m.tenant_id=b.tenant_id AND m.account_slug=b.account_slug
    WHERE (r.account_slug IS NULL OR b.basis_state='confirmed' AND b.current_minor IS NOT NULL)
      AND (b.provenance<>'feed' OR g.source_feed IS NULL OR COALESCE(r.account_slug,m.account_slug) IS NULL)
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
    FROM mq_retired r LEFT JOIN (SELECT DISTINCT tenant_id,account_slug FROM mq_position WHERE as_of_date<='${through}'
      AND basis_state='confirmed' AND current_minor IS NOT NULL) p ON p.tenant_id=r.tenant_id AND p.account_slug=r.account_slug
    WHERE p.account_slug IS NULL)`;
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
      // A strict upper bound ends at the close of the preceding owner day.
      const wrapped = at(i - 2,'date') && at(i - 1,'(') && at(i + 1,')');
      const left = i - (wrapped ? 3 : 1), right = i + (wrapped ? 2 : 1);
      const strict = at(left,'<') || at(right,'>') && !at(right + 1,'=');
      const through = strict && isDay(t.v)
        ? new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10) : day;
      days.add(through);
      if (!at(left, 'between', '>') && !(at(left, '=') && at(left - 1, '>')) && !at(right,'<')) closing.add(through);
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
    // Only a grouping key can refer to a select-list ordinal. The 1 in
    // substr(posted_on,1,7) is a function argument, not the balance date.
    if (at(i - 1, 'group', 'partition')) {
      table ||= savedDay(i + 1, end);
      for (let j = i + 1; j < end && !table; j = until(j, ',') + 1)
        { const k = at(j + 1, '.') ? j + 2 : j; // s.month names the same shown column
        table = shown.has(tokens[k]?.v) && (k + 1 === end || at(k + 1, ',', 'asc', 'desc')); }
    }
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
