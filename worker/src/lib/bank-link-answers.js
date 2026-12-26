// One SimpleFIN link can carry several banks. When one of them does not answer,
// the whole link keeps its old "last successful sync", although the other banks
// still send their rows. SimpleFIN names the bank that did not answer. That name
// is saved with the warning of the read and given back here, for words only: no
// figure, coverage date or score depends on it.

// SimpleFIN's own words stay out of storage and off every page: they can carry private data.
// Only these sentences take their place, so the owner still learns what to do.
export const BANK_SIGN_IN_ISSUE = 'A bank needs a new sign-in. Open SimpleFIN Bridge to see which one.';
export const UNSHOWN_ISSUE = 'SimpleFIN reported an issue. Open SimpleFIN Bridge to read its message.';

/** The banks this answer names as not reached, also when no other bank is on the link. Null unless every other account on the link answered in full. */
export function banksNotReached({ accounts, errlist, errors }, { advisory, answered }) {
  const told = new Set((errlist ?? []).map(entry => entry?.msg));
  const problems = [...(errlist ?? []), ...(errors ?? []).filter(entry => !told.has(entry))].filter(entry => !advisory(entry));
  if (!problems.length || problems.some(entry => typeof entry?.conn_id !== 'string' || !entry.conn_id)) return null;
  const banks = [...new Set(problems.map(entry => entry.conn_id))];
  const others = accounts.filter(account => !banks.includes(account.conn_id ?? ''));
  if (!others.every(account => answered(account) && !problems.some(entry => entry.account_id === account.id))) return null;
  // The protocol's own code for a bank login that no longer works: https://www.simplefin.org/protocol.html
  return banks.map(id => ({ id, sign_in: problems.some(entry => entry.conn_id === id && entry.code === 'con.auth') }));
}

// For one row `a` of fin_accounts on a link where one bank did not answer: its
// bank's name, and when that bank last did, or that it is the silent one. It is
// a part of an account read, so it costs no read of its own, and no provider
// reference leaves it. Every silent bank must be one the link is known to carry;
// an account the answer left out, or of an unknown bank, keeps the older words.
export const bankAnswerSql = `(SELECT json_object('bank',s.institution_label,'answered_at',CASE WHEN s.own IS NULL THEN s.read_at END,
    'sign_in',json(CASE WHEN s.own=1 THEN 'true' ELSE 'false' END))
  FROM (SELECT l.*,(SELECT max(json_extract(b.value,'$.sign_in')) FROM json_each(l.banks) b WHERE json_extract(b.value,'$.id')=l.connection_id) AS own
    FROM (SELECT p.tenant_id,p.item_ref,p.connection_id,p.institution_label,p.last_seen_at,
        CASE WHEN json_valid(c.last_errlist_json) THEN json_extract(c.last_errlist_json,'$[0].banks') END AS banks,
        (SELECT max(w.fetched_at) FROM simplefin_sync_windows w WHERE w.tenant_id=p.tenant_id AND w.item_ref=p.item_ref
          AND w.revision=w.staging_revision AND w.window_end>=substr(w.fetched_at,1,10)) AS read_at
      FROM simplefin_account_assignments p
      JOIN simplefin_connections c ON c.tenant_id=p.tenant_id AND c.item_ref=p.item_ref AND c.last_pull_partial=1
      JOIN bank_feed_health h ON h.tenant_id=p.tenant_id AND h.item_ref=p.item_ref AND h.last_error_code='BANK_SYNC_PARTIAL'
      WHERE p.tenant_id=a.tenant_id AND p.account_ref=a.external_ref AND a.source_feed='bank-feed:'||p.item_ref) l
    WHERE l.banks IS NOT NULL AND l.read_at IS NOT NULL AND l.connection_id<>'') s
  WHERE (s.own IS NOT NULL OR s.last_seen_at>=s.read_at) AND NOT EXISTS (SELECT 1 FROM json_each(s.banks) b WHERE NOT EXISTS (
    SELECT 1 FROM simplefin_account_assignments o WHERE o.tenant_id=s.tenant_id AND o.item_ref=s.item_ref AND o.connection_id=json_extract(b.value,'$.id')))
  LIMIT 1)`;
export const bankAnswer = value => value ? JSON.parse(value) : null;

/** The same for all accounts, by account_slug, for an answer that reads no accounts itself. */
export async function bankLinkAnswers(read, tenantId) {
  const rows = await read(`SELECT a.account_slug,substr(a.source_feed,11) AS item_ref,${bankAnswerSql} AS answer FROM fin_accounts a
    WHERE a.tenant_id=? AND a.superseded_by_id IS NULL AND a.source_feed GLOB 'bank-feed:*'`, [tenantId]);
  return new Map(rows.filter(row => row.answer).map(row => [row.account_slug, { item_ref: row.item_ref, ...bankAnswer(row.answer) }]));
}
