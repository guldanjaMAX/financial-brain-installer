// Listing receipts prove publication, not bank-history completeness. Keep islands
// separate: MIN/MAX of unrelated pulls would certify gaps in the history.
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from './bank-feed-profiles.js';

// Exact occurrence proposals retain both raw IDs for owner review. Do not
// count the proposed successor on top of a still-active predecessor.
// Materialize candidate identities once. A correlated lookup can scan
// every same-day posting per row even when no proposal exists.
export const proposedSimpleFinRepeat = `CASE WHEN t.source_provider='simplefin' THEN coalesce(
  (t.tenant_id,t.id,t.account_slug,t.currency,t.direction,t.amount_minor,t.posted_on) IN (
    SELECT l.tenant_id,l.successor_id,prior.account_slug,prior.currency,prior.direction,prior.amount_minor,prior.posted_on
    FROM main.simplefin_transaction_lineage l CROSS JOIN main.fin_transactions prior
      ON prior.tenant_id=l.tenant_id AND prior.id=l.predecessor_id
    WHERE l.revoked_at IS NULL AND l.reviewed_at IS NULL AND prior.removed_at IS NULL
      AND prior.superseded_by_id IS NULL AND prior.pending=0),0) ELSE 0 END`;

export const simpleFinReviewTransactionsSql = (from, to) => `SELECT json_group_array(json_array(id,txn_uid,posted_on,amount_minor,direction,
  raw_amount_minor,currency,description,payee,pending,basis_state,removed_at,superseded_by_id))
  FROM (SELECT * FROM fin_transactions t WHERE t.tenant_id=a.tenant_id AND t.account_slug=a.account_slug
    AND (t.posted_on BETWEEN ${from} AND ${to} OR t.posted_on IS NULL) ORDER BY id LIMIT 10001)`;

// Shared by promotion and read qualification. A stored complete row is only
// as current as the exact source revisions and independent comparison behind it.
const verifiedIslandsSql = (tenant, item, account) => `verified AS (
      SELECT r.window_start,r.window_end FROM simplefin_account_windows r
      JOIN simplefin_sync_windows w ON w.tenant_id=r.tenant_id AND w.item_ref=r.item_ref
        AND w.window_start=r.window_start AND w.window_end=r.window_end
        AND w.revision=r.revision AND w.staging_revision=w.revision AND w.state='promoted'
      WHERE r.tenant_id=${tenant} AND r.item_ref=${item} AND r.account_ref=${account} AND r.complete=1
        AND w.errlist_json='[]'
        AND substr(w.revision,1,${SIMPLEFIN_POSTED_HISTORY_REVISION.length})='${SIMPLEFIN_POSTED_HISTORY_REVISION}'
        AND NOT EXISTS (SELECT 1 FROM simplefin_account_windows bad
          WHERE bad.tenant_id=r.tenant_id AND bad.item_ref=r.item_ref AND bad.account_ref=r.account_ref
            AND bad.complete=0 AND bad.recorded_at>=r.recorded_at
            AND bad.window_start<=r.window_end AND bad.window_end>=r.window_start)
    ), prior AS (
      SELECT *,MAX(window_end) OVER (ORDER BY window_start,window_end
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end FROM verified
    ), islands AS (
      SELECT *,SUM(CASE WHEN prior_end IS NULL OR window_start>date(prior_end,'+1 day') THEN 1 ELSE 0 END)
        OVER (ORDER BY window_start,window_end) AS island FROM prior
    ), latest AS (
      SELECT MIN(window_start) AS start,MAX(window_end) AS end FROM islands GROUP BY island
      ORDER BY end DESC LIMIT 1
    )`;

export function simpleFinHistoryCoverageSql(a = 'a', c = 'c') {
  const simpleFin = `(${a}.external_ref GLOB 'sfa_*' OR EXISTS (
    SELECT 1 FROM simplefin_connections sc WHERE sc.tenant_id=${a}.tenant_id
      AND ('bank-feed:'||sc.item_ref) IN (${a}.source_feed,${c}.source_feed)) OR EXISTS (
    SELECT 1 FROM simplefin_account_assignments sa WHERE sa.tenant_id=${a}.tenant_id
      AND (sa.account_ref=${a}.external_ref OR ('bank-feed:'||sa.item_ref) IN (${a}.source_feed,${c}.source_feed))))`;
  return `(NOT COALESCE(${simpleFin},0) OR (${c}.source_feed=${a}.source_feed AND EXISTS (
    SELECT 1 FROM simplefin_account_assignments s
    WHERE s.tenant_id=${a}.tenant_id AND s.account_ref=${a}.external_ref
      AND ${a}.source_feed=('bank-feed:'||s.item_ref) AND s.connection_id IS NOT NULL
      AND EXISTS (WITH ${verifiedIslandsSql(`${a}.tenant_id`, 's.item_ref', `${a}.external_ref`)}
        SELECT 1 FROM simplefin_coverage_reviews r JOIN latest l
          ON r.covered_from>=l.start AND r.covered_to<=l.end
        WHERE r.tenant_id=${a}.tenant_id AND r.account_ref=${a}.external_ref AND r.revoked_at IS NULL
          AND r.covered_from<=${c}.covered_from AND r.covered_to>=${c}.covered_to
          AND r.identity_json=json_array(${a}.id,${a}.account_slug,${a}.entity_slug,${a}.currency,${a}.external_ref,${a}.source_feed,${a}.institution)
          AND r.transactions_json=(${simpleFinReviewTransactionsSql('r.covered_from','r.covered_to').replaceAll('a.', `${a}.`)})
          AND json_array_length(r.transactions_json)<=10000
          AND NOT EXISTS (SELECT 1 FROM simplefin_transaction_lineage pending
            WHERE pending.tenant_id=${a}.tenant_id AND pending.account_ref=${a}.external_ref
              AND pending.revoked_at IS NULL AND pending.reviewed_at IS NULL)))))`;
}

export function simpleFinCoverageStatements(env, { tenantId, itemRef, window, accounts, stamp }) {
  return accounts.map(account =>
    env.DB.prepare(`INSERT INTO simplefin_account_windows
      (tenant_id,item_ref,account_ref,window_start,window_end,revision,complete,recorded_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,item_ref,account_ref,window_start,window_end) DO UPDATE SET
        revision=excluded.revision,complete=excluded.complete,recorded_at=excluded.recorded_at`)
      .bind(tenantId,itemRef,account.account_ref,window.window_start,window.window_end,window.revision,
        account.complete ? 1 : 0,stamp));
}

export function simpleFinCoverageSummaryStatement(env,{tenantId,itemRef,account,stamp}) {
  // Only an exact independent source comparison certifies gross history.
  // Daily net reconciliation remains a diagnostic: omitted opposite postings
  // can cancel at every balance while changing gross receipts and payments.
  return env.DB.prepare(`WITH ${verifiedIslandsSql('?1','?2','?3')}, owner_review AS (
      SELECT r.covered_from AS start,r.covered_to AS end FROM simplefin_coverage_reviews r
      JOIN fin_accounts a ON a.tenant_id=r.tenant_id AND a.external_ref=r.account_ref AND a.superseded_by_id IS NULL
      JOIN latest l ON r.covered_from>=l.start AND r.covered_to<=l.end
      WHERE r.tenant_id=?1 AND r.account_ref=?3 AND r.revoked_at IS NULL
        AND r.identity_json=json_array(a.id,a.account_slug,a.entity_slug,a.currency,a.external_ref,a.source_feed,a.institution)
        AND r.transactions_json=(${simpleFinReviewTransactionsSql('r.covered_from','r.covered_to')})
        AND NOT EXISTS(SELECT 1 FROM simplefin_transaction_lineage pending
          WHERE pending.tenant_id=r.tenant_id AND pending.account_ref=r.account_ref
            AND pending.revoked_at IS NULL AND pending.reviewed_at IS NULL)
      ORDER BY r.covered_to DESC,r.reviewed_at DESC LIMIT 1
    ), snapshots AS (
      SELECT b.as_of_date,b.provider_position_minor FROM fin_balance_snapshots b
      JOIN fin_accounts a ON a.tenant_id=b.tenant_id AND a.account_slug=b.account_slug
        AND a.external_ref=?3 AND a.source_feed=b.source_feed AND a.currency=b.currency
        AND a.superseded_by_id IS NULL
      WHERE b.tenant_id=?1 AND b.account_slug=?4 AND b.source_feed=('bank-feed:'||?2)
        AND b.provenance='feed' AND b.basis_state='confirmed' AND b.provider_position_minor IS NOT NULL
    ), daily_deltas AS (
      SELECT posted_on,SUM(raw_amount_minor) AS delta FROM fin_transactions
      WHERE tenant_id=?1 AND account_slug=?4
        AND posted_on<=(SELECT MAX(as_of_date) FROM snapshots)
        AND pending=0 AND basis_state='confirmed' AND removed_at IS NULL AND superseded_by_id IS NULL
      GROUP BY posted_on
    ), timeline AS (
      SELECT posted_on AS day,delta,NULL AS position,0 AS observation FROM daily_deltas
      UNION ALL
      SELECT as_of_date,0,provider_position_minor,1 FROM snapshots
    ), running AS (
      SELECT day,observation,position-SUM(delta) OVER (ORDER BY day,observation) AS residual
      FROM timeline
    ), residuals AS (
      SELECT day,residual FROM running WHERE observation=1
    ), newest AS (
      SELECT day,residual FROM residuals ORDER BY day DESC LIMIT 1
    ), disagreeing_days AS (
      SELECT r.day FROM residuals r CROSS JOIN newest n WHERE r.residual<>n.residual
    ), matching_days AS (
      -- The first agreeing balance anchors the interval. Its own postings are outside the proof.
      SELECT date(MIN(day),'+1 day') AS start,MAX(day) AS end FROM residuals
      WHERE day>COALESCE((SELECT MAX(day) FROM disagreeing_days),'0000-00-00')
      HAVING COUNT(*)>=3
    ), balance_proof AS (
      SELECT m.start,m.end FROM matching_days m
      JOIN latest l ON m.start>=l.start AND m.end<=l.end
      WHERE m.start<=m.end
      AND NOT EXISTS(SELECT 1 FROM simplefin_transaction_lineage pending
        WHERE pending.tenant_id=?1 AND pending.account_ref=?3
          AND pending.revoked_at IS NULL AND pending.reviewed_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM fin_transactions t
        WHERE t.tenant_id=?1 AND t.account_slug=?4 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
          AND (t.posted_on IS NULL OR (t.posted_on<=m.end
            AND (t.basis_state<>'confirmed' OR t.pending<>0 OR t.raw_amount_minor IS NULL))))
      ORDER BY m.end DESC LIMIT 1
    ), disagreement AS (
      SELECT GROUP_CONCAT(day,', ') AS days,(SELECT COUNT(*) FROM disagreeing_days)-COUNT(*) AS earlier_days
      FROM (SELECT day FROM (SELECT day FROM disagreeing_days ORDER BY day DESC LIMIT 3) ORDER BY day)
    ), certified AS (
      SELECT start,end,'Owner compared the bank history with these exact ledger rows for this bounded interval; SimpleFIN listings alone do not establish completeness.' AS note
      FROM owner_review
    ) UPDATE fin_account_coverage SET
      coverage_status=CASE WHEN EXISTS(SELECT 1 FROM certified) THEN 'complete' ELSE 'partial' END,
      -- Diagnostic bounds retain the established source precedence only.
      -- coverage_status remains partial without the independent comparison.
      covered_from=COALESCE((SELECT start FROM certified),(SELECT start FROM balance_proof)),
      covered_to=COALESCE((SELECT end FROM certified),(SELECT end FROM balance_proof),covered_to),
      basis_note=COALESCE((SELECT note FROM certified),
        (SELECT 'Saved bank balances on '||d.days||
          CASE WHEN d.earlier_days=1 THEN ' and 1 earlier day'
            WHEN d.earlier_days>1 THEN ' and '||d.earlier_days||' earlier days' ELSE '' END||
          ' disagree with the signed posted history as of '||n.day||
          '. Compare the bank history and approve a bounded coverage review.' FROM disagreement d CROSS JOIN newest n),
        (SELECT 'Saved daily bank balances reconcile with signed posted transactions, but offsetting omissions and missing gross history remain unverified; the missing dollar impact is unknown. Compare original bank history for a bounded coverage review.' FROM balance_proof),
        'SimpleFIN supplies a subset. Missing gross history and its dollar impact are unknown; compare original bank history for a bounded coverage review.'),
      computed_at=?5,recorded_at=?5
      WHERE tenant_id=?1 AND account_slug=?4 AND source_feed=('bank-feed:'||?2)
        AND superseded_by_id IS NULL`)
      .bind(tenantId,itemRef,account.account_ref,account.account_slug,stamp);
}

// Explicit maintenance for pre-connection identities. No name-based adoption or
// bulk rekey: bind one exact legacy reference before replaying retained stages.
export async function bindLegacySimpleFinAccount(env, { tenantId = env.BANK_FEED_TENANT || 'primary',
  accountRef, connectionId, dryRun = true, approve, now = new Date().toISOString() } = {}) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tenantId) || !/^sfa_[a-f0-9]{32}$/.test(accountRef || '') ||
      typeof connectionId !== 'string' || connectionId.length > 512 || typeof dryRun !== 'boolean' ||
      !Number.isFinite(Date.parse(now))) throw Error('Invalid legacy account binding scope');
  const snapshotSql = `SELECT json_object('item_ref',a.item_ref,'provider_account_id',a.provider_account_id,
    'source_account_id',a.source_account_id,'connection_id',a.connection_id,'entity_slug',a.entity_slug,
    'conflict',EXISTS(SELECT 1 FROM simplefin_account_assignments b WHERE b.tenant_id=a.tenant_id
      AND b.item_ref=a.item_ref AND b.connection_id=?3 AND b.source_account_id=a.source_account_id
      AND b.account_ref<>a.account_ref)) AS snapshot
    FROM simplefin_account_assignments a WHERE a.tenant_id=?1 AND a.account_ref=?2`;
  const record = await env.DB.prepare(snapshotSql).bind(tenantId,accountRef,connectionId).first();
  if (!record?.snapshot) throw Error('Legacy account reference not found');
  const a = JSON.parse(record.snapshot);
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(
    JSON.stringify(['simplefin-legacy-binding-v1',tenantId,accountRef,connectionId,record.snapshot]))))]
    .map(n => n.toString(16).padStart(2,'0')).join('');
  const blocked = Boolean(a.conflict || !a.source_account_id || a.connection_id !== null && a.connection_id !== connectionId);
  const receipt = { dry_run: dryRun, blocked, complete: !blocked && a.connection_id === connectionId,
    plan_hash: hash, account_ref: accountRef, mutation_count: 0 };
  if (dryRun) return receipt;
  const prior = await env.DB.prepare(`SELECT plan_hash FROM simplefin_account_identity_bindings
    WHERE tenant_id=? AND account_ref=? AND connection_id=?`).bind(tenantId,accountRef,connectionId).first();
  if (blocked || !/^[a-f0-9]{64}$/.test(approve || '') || approve !== hash && !(receipt.complete && approve === prior?.plan_hash))
    throw Error('Legacy account binding needs a fresh unblocked preview and exact owner approval');
  if (receipt.complete) return receipt;
  const subquery = snapshotSql.replace(' AS snapshot','');
  const result = await env.DB.batch([
    env.DB.prepare(`SELECT CASE WHEN (${subquery})=?4 THEN 1
      ELSE json_extract('simplefin binding snapshot changed','$') END AS verified`)
      .bind(tenantId,accountRef,connectionId,record.snapshot),
    env.DB.prepare(`UPDATE simplefin_account_assignments SET connection_id=?
      WHERE tenant_id=? AND account_ref=? AND connection_id IS NULL`).bind(connectionId,tenantId,accountRef),
    env.DB.prepare(`INSERT INTO simplefin_account_identity_bindings(tenant_id,account_ref,connection_id,plan_hash,bound_at)
      VALUES (?,?,?,?,?)`).bind(tenantId,accountRef,connectionId,hash,new Date(now).toISOString()),
    env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM simplefin_account_assignments
      WHERE tenant_id=? AND account_ref=? AND connection_id=? AND provider_account_id=? AND source_account_id=?)
      THEN 1 ELSE json_extract('simplefin binding readback failed','$') END AS verified`)
      .bind(tenantId,accountRef,connectionId,a.provider_account_id,a.source_account_id),
  ]);
  if (result.at(-1)?.results?.[0]?.verified !== 1) throw Error('SimpleFIN binding readback unavailable');
  return { ...receipt, complete: true, mutation_count: 1 };
}
