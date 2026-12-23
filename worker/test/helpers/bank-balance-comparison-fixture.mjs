import assert from 'node:assert/strict';
import { readBankBalanceChecks, recordBankBalanceCheck } from '../../src/lib/bank-balance-tie-out.js';

// Supply independently observed synthetic bank positions at two exact cuts.
// Fixtures with no new posted movement between the cuts use the same position.
export async function compareFixtureBankBalances(db, env, now, comparisons) {
  const writable = { ...env, DB: { prepare: sql => ({ bind: (...values) => ({
    all: async () => ({ results: db.prepare(sql).all(...values) }),
    run: async () => db.prepare(sql).run(...values),
  }) }) } };
  const items = new Map();
  for (const { itemRef, accountSlug = itemRef, positionMinor = 100_000 } of comparisons) {
    const account = db.prepare(`SELECT a.currency, sf.connection_id AS connectionId,
      COALESCE(sf.source_account_id, p.provider_account_id) AS providerAccountId,
      CASE WHEN sf.account_ref IS NULL THEN 'plaid' ELSE 'simplefin' END AS provider
      FROM fin_accounts a
      LEFT JOIN plaid_account_entity_assignments p ON p.tenant_id=a.tenant_id AND p.item_ref=?
        AND p.entity_slug=a.entity_slug AND a.external_ref IN (p.account_ref,p.provider_account_id)
      LEFT JOIN simplefin_account_assignments sf ON sf.tenant_id=a.tenant_id AND sf.item_ref=?
        AND sf.entity_slug=a.entity_slug AND a.external_ref=sf.account_ref
      WHERE a.account_slug=? AND a.source_feed='bank-feed:'||?`).get(itemRef, itemRef, accountSlug, itemRef);
    assert.ok(account?.providerAccountId, `synthetic bank identity for ${accountSlug}`);
    if (!items.has(itemRef)) items.set(itemRef, { provider: account.provider, positions: [] });
    items.get(itemRef).positions.push({ connectionId: account.connectionId, providerAccountId: account.providerAccountId, positionMinor, currency: account.currency });
  }
  // Keep both observations on the same UTC day so the posted cut is fixed.
  const startOfDay = Date.parse(new Date(now).toISOString().slice(0, 10));
  const opening = Math.max(startOfDay, now - 3_600_000);
  assert.ok(opening < now);
  for (const [itemRef, { provider, positions }] of items) {
    for (const instant of [opening, now]) {
      const asOf = new Date(instant).toISOString();
      await recordBankBalanceCheck(writable, { itemRef, provider, now: asOf,
        balances: positions.map(position => ({ ...position, asOf })) });
    }
  }
  const accountSlugs = comparisons.map(({ itemRef, accountSlug = itemRef }) => accountSlug);
  const { checks } = await readBankBalanceChecks(writable, { now, accountSlugs });
  for (const slug of accountSlugs) {
    // Without any posting there is nothing to compare. Such an account is called empty, never a match.
    const posted = db.prepare('SELECT 1 FROM fin_transactions WHERE account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL').get(slug);
    assert.deepEqual(checks.filter(check => check.account_slug === slug).map(check => check.state), [posted ? 'net_only' : 'empty'],
      `unreviewed positions or no postings for ${slug}`);
  }
}
