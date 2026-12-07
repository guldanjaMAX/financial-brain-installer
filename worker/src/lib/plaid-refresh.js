import { bankFeedEnabled } from './bank-feed.js';
import { runPlaidMaintenance } from './plaid-bank-feed.js';

// Bank rows and their cursor already commit under Item custody in the shared
// ledger engine. A document-refresh cursor would create a second authority.
export function plaidRefreshRegistration({fetchImpl} = {}) {
  return Object.freeze({async run(env) {
    if (env.BANK_FEED_PROVIDER !== 'plaid' || !bankFeedEnabled(env)) return null;
    const { sync, revocations } = await runPlaidMaintenance(env, { actor: 'cloud', fetchImpl });
    const activity = sync.bank_activity || {};
    if (sync.ran || revocations.ran || activity.ran) console.log(
      `plaid maintenance: ${sync.ran} synced, ${revocations.ran} revocations, bank activity ` +
      `${Number(activity.created || 0)} created, ${Number(activity.updated || 0)} updated, ` +
      `${Number(activity.unchanged || 0)} unchanged, ${Number(activity.failed || 0)} failed`,
    );
    return sync;
  }});
}

export async function setPlaidRefreshOwner(env, {tenantId,itemRef,mode}) {
  // Replacement publication fences protect bank_feed_items too. Only a settled
  // successor can switch, under that same temporary publication capability.
  const idle=`NOT EXISTS (SELECT 1 FROM plaid_sync_leases l WHERE l.tenant_id=?1 AND l.item_ref=?2
      AND l.expires_at>unixepoch('now'))
    AND NOT EXISTS (SELECT 1 FROM plaid_item_replacements r WHERE r.tenant_id=?1
      AND ((r.old_item_ref=?2 AND r.state NOT IN ('cancelled','rolled_back'))
        OR (r.new_item_ref=?2 AND r.state<>'cancelled' AND
          (r.state<>'active' OR r.revision<>r.published_revision OR r.fetch_owner IS NOT NULL))))`;
  const results=await env.DB.batch([
    env.DB.prepare(`UPDATE plaid_item_replacements SET publishing=1
      WHERE tenant_id=?1 AND new_item_ref=?2 AND state='active' AND ${idle}`).bind(tenantId,itemRef),
    env.DB.prepare(`UPDATE bank_feed_items SET refresh_owner=?3
      WHERE tenant_id=?1 AND item_ref=?2 AND removed_at IS NULL AND ${idle}`).bind(tenantId,itemRef,mode),
    env.DB.prepare(`UPDATE plaid_item_replacements SET publishing=0
      WHERE tenant_id=?1 AND new_item_ref=?2 AND state='active' AND ${idle}`).bind(tenantId,itemRef),
    env.DB.prepare('SELECT refresh_owner FROM bank_feed_items WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL').bind(tenantId,itemRef),
  ]);
  return results[1]?.meta?.changes===1 && results[3]?.results?.[0]?.refresh_owner===mode;
}
