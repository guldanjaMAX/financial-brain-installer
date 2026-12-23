import test from 'node:test';
import assert from 'node:assert/strict';
import { bank, at, known, TODAY } from './helpers/simplefin-morning-fixture.mjs';
import { simpleFinTransactionInventory, simpleFinInventoryGuard } from '../src/lib/simplefin-reconciliation.js';

test('a busy account saves today without binding its whole history and keeps the revision guard', async t => {
  const { f, watch, saved } = await bank(t);
  const { account_slug: accountSlug, source_feed: sourceFeed } = f.first('SELECT * FROM fin_transactions LIMIT 1');
  f.raw(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO fin_transactions(txn_uid,account_slug,external_id,posted_on,amount_minor,direction,currency,
      description,category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at)
    SELECT 'older-'||i,?,'old-'||i,'2025-10-12',100,'inflow','USD',printf('%0100d',i),'proposed',0,
      'feed',?,'simplefin','confirmed','2025-10-12' FROM n`, accountSlug, sourceFeed);
  const scope = { tenantId:'primary', accountSlug, sourceFeed };
  const all = await simpleFinTransactionInventory(f.env, scope);
  assert.ok(Buffer.byteLength(all.json) > 2_000_000);
  f.seen.binds.length = 0;
  const now = at('09:01:17');
  await watch(now, now);
  assert.deepEqual(saved(), known(TODAY));
  const peak = Math.max(...f.seen.binds.flat().map(v => typeof v === 'string' ? Buffer.byteLength(v) : 0));
  assert.ok(peak < 2_000_000, 'daily read bound ' + peak + ' bytes');
  const current = await simpleFinTransactionInventory(f.env, { ...scope, from:TODAY, to:TODAY, ids:'["old-123"]' });
  assert.deepEqual(current.rows.map(r => r.external_id).sort(), ['fee-6', 'old-123']);
  await simpleFinInventoryGuard(f.env, current).first();
  f.raw("UPDATE fin_transactions SET description='correction' WHERE external_id='old-123'");
  await assert.rejects(simpleFinInventoryGuard(f.env, current).first(), /JSON/i);
});
