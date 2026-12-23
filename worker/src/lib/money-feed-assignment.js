// Both providers use the same ledger feed prefix. SimpleFIN records its
// provider binding in simplefin_connections. Plaid accepts both its ordinary
// raw account ID and the public reference used by replacement.
function simplefinItem(assignment) {
  return `EXISTS(SELECT 1 FROM main.simplefin_connections sf
    WHERE sf.tenant_id=${assignment}.tenant_id AND sf.item_ref=${assignment}.item_ref)`;
}

function ledgerReference(assignment, simplefin) {
  // Legacy ledger accounts can lack a saved feed. Only the tenant-scoped public
  // reference can identify those accounts. A saved feed always binds the Item.
  return `(${simplefin ? '' : 'NOT '}${simplefinItem(assignment)}
    AND ((a.source_feed='bank-feed:'||${assignment}.item_ref
      AND (${assignment}.account_ref=a.external_ref${simplefin ? '' : ` OR ${assignment}.provider_account_id=a.external_ref`}))
      OR (a.source_feed IS NULL AND ${assignment}.account_ref=a.external_ref)))`;
}

export const PLAID_LEDGER_REFERENCE_SQL = ledgerReference('p', false);
export const SIMPLEFIN_LEDGER_REFERENCE_SQL = ledgerReference('s', true);
export const DISCOVERED_LEDGER_REFERENCE_SQL = `CASE WHEN p.is_plaid=1
  THEN ${PLAID_LEDGER_REFERENCE_SQL} ELSE ${ledgerReference('p', true)} END`;
export const DISCOVERED_PROVIDER_CONFLICT_SQL = `p.is_plaid = ${simplefinItem('p')}`;
export const MONEY_FEED_ASSIGNMENTS_SQL = `SELECT tenant_id,account_ref,item_ref,provider_account_id,1 AS is_plaid
  FROM plaid_account_entity_assignments
  UNION ALL SELECT tenant_id,account_ref,item_ref,NULL,0 FROM simplefin_account_assignments`;

export function moneyPlaidEnvironment(env) {
  return String(env.BANK_FEED_PROVIDER || '').toLowerCase() === 'plaid' && env.BANK_FEED_ENV === 'sandbox'
    ? 'sandbox' : 'production';
}

export function moneyDataLabel(environment) {
  return environment === 'sandbox' ? { data_label: 'test data (Plaid Sandbox)' } : {};
}

export const MATERIALIZED_SANDBOX_SCOPE = Symbol('materialized sandbox scope');

export function moneyItemEnvironmentSql(item, environment) {
  if (environment === MATERIALIZED_SANDBOX_SCOPE) {
    return `(${item}.tenant_id,${item}.item_ref) IN (SELECT tenant_id,item_ref FROM mq_sandbox_items)`;
  }
  return environment === 'sandbox'
    ? `${item}.environment=CASE WHEN ${simplefinItem(item)} THEN 'production' ELSE 'sandbox' END`
    : `${item}.environment='production'`;
}

// Follow the saved Item even after disconnection or replacement. The prefix
// locates a record. Only that tenant's Item supplies the environment.
export function feedScope(row, environment, ownerInventory = false) {
  const item = `SELECT 1 FROM main.bank_feed_items mq_item
    WHERE mq_item.tenant_id=${row}.tenant_id AND mq_item.item_ref=substr(${row}.source_feed,11)`;
  return `(COALESCE(${row}.source_feed,'') NOT GLOB 'bank-feed:*'
    OR EXISTS(${item} AND ${moneyItemEnvironmentSql('mq_item', environment)})${ownerInventory
      ? ` OR (${row}.provenance='owner_stated' AND NOT EXISTS(${item}))` : ''})`;
}

function accountScope(account, environment) {
  // An owner-stated account can outlast a dangling connection reference.
  // Keep its independent evidence and report the unresolved connection.
  return `(${feedScope(account, environment, true)} AND (${account}.source_feed IS NOT NULL OR
    NOT EXISTS(SELECT 1 FROM main.plaid_account_entity_assignments mq_assignment
      JOIN main.bank_feed_items mq_legacy_item
        ON mq_legacy_item.tenant_id=mq_assignment.tenant_id AND mq_legacy_item.item_ref=mq_assignment.item_ref
      WHERE mq_assignment.tenant_id=${account}.tenant_id AND mq_assignment.account_ref=${account}.external_ref
        AND NOT (${moneyItemEnvironmentSql('mq_legacy_item', environment)}))))`;
}

function accountReferenceScope(row, column, environment) {
  return `NOT EXISTS(SELECT 1 FROM main.fin_accounts mq_account
    WHERE mq_account.tenant_id=${row}.tenant_id AND mq_account.account_slug=${row}.${column}
      AND NOT ${accountScope('mq_account', environment)}
      AND (mq_account.superseded_by_id IS NULL OR NOT EXISTS(SELECT 1 FROM main.fin_accounts mq_current
        WHERE mq_current.tenant_id=mq_account.tenant_id AND mq_current.account_slug=mq_account.account_slug
          AND mq_current.superseded_by_id IS NULL)))`;
}

// Stored postings, balances and coverage can carry their own Item even after
// the account is rebound. Source-less rows also inherit the account boundary.
export function moneyLedgerScopeSql(table, row, environment = 'production') {
  const account = (column = 'account_slug') => accountReferenceScope(row, column, environment);
  const feed = () => feedScope(row, environment);
  switch (table) {
    case 'fin_accounts': return accountScope(row, environment);
    case 'fin_transactions':
    case 'fin_balance_snapshots':
    case 'fin_obligations':
    case 'fin_documents':
    case 'fin_statements': return `(${feed()} AND ${account()})`;
    case 'fin_account_coverage': return `(${feed()} AND ${account()} AND ${account('covered_via_account_slug')})`;
    case 'fin_exceptions': return `(${feed()} AND ${account('txn_account_slug')})`;
    case 'fin_account_links': return `(${account('manual_account_slug')} AND ${account('live_account_slug')})`;
    case 'fin_reconciliations': return account();
    case 'fin_entities':
    case 'fin_deadlines':
    case 'fin_open_items': return feed();
    case 'plaid_account_entity_assignments':
    case 'simplefin_account_assignments':
      return `EXISTS(SELECT 1 FROM main.bank_feed_items mq_item
        WHERE mq_item.tenant_id=${row}.tenant_id AND mq_item.item_ref=${row}.item_ref
          AND ${moneyItemEnvironmentSql('mq_item', environment)})`;
    default: return '';
  }
}

export const assignedMoneyFeedSql = environment => `b.tenant_id=a.tenant_id AND b.removed_at IS NULL
  AND ${moneyItemEnvironmentSql('b', environment)}
  AND b.status='connected' AND a.feed_mode='live' AND a.status='open'
  AND (EXISTS(SELECT 1 FROM plaid_account_entity_assignments p WHERE p.tenant_id=a.tenant_id
    AND p.item_ref=b.item_ref AND p.entity_slug IS NOT NULL AND ${PLAID_LEDGER_REFERENCE_SQL})
  OR EXISTS(SELECT 1 FROM simplefin_account_assignments s WHERE s.tenant_id=a.tenant_id
    AND s.item_ref=b.item_ref AND s.entity_slug IS NOT NULL AND ${SIMPLEFIN_LEDGER_REFERENCE_SQL}))`;

export function assignedMoneyFeedSyncSql(environment, instant) {
  const stamp = 'b.last_synced_at';
  const cutoff = instant === undefined ? "'now'" : `'${new Date(instant).toISOString()}'`;
  // A successful ledger sync belongs to the bound Item, never to an account
  // observation or saved balance. Older feed-created rows can lack a provider
  // account reference; their explicit source still identifies the Item.
  // D1 limits each LIKE/GLOB pattern to 50 bytes. Split the same timestamp
  // grammar at the date boundary so a readable sync cannot abort every query.
  return `(SELECT ${stamp} FROM main.bank_feed_items b WHERE (${assignedMoneyFeedSql(environment)} OR
    (a.feed_mode='live' AND a.status='open' AND a.provenance='feed' AND a.external_ref IS NULL
      AND b.tenant_id=a.tenant_id AND a.source_feed='bank-feed:'||b.item_ref
      AND b.status='connected' AND b.removed_at IS NULL AND ${moneyItemEnvironmentSql('b', environment)}))
    AND (substr(${stamp},1,10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(${stamp},11) GLOB 'T[0-2][0-9]:[0-5][0-9]*')
    AND (substr(${stamp},-1)='Z' OR substr(${stamp},-6) GLOB '[+-][0-2][0-9]:[0-5][0-9]')
    AND date(substr(${stamp},1,10),'+0 days')=substr(${stamp},1,10)
    AND substr(${stamp},12,2)<'24' AND julianday(${stamp})<=julianday(${cutoff})
    ORDER BY julianday(${stamp}) DESC,${stamp} DESC LIMIT 1)`;
}
