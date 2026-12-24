import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { ledgerCashPosition } from '../src/lib/fin-d1.js';

test('a removed deposit uses the newer independent reading even beside a statement', async t => {
  const f = book(t);
  f.account('ash');
  f.connection('ash');
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-10-31T19:00:00Z'");
  f.snapshot('ash', '2026-10-31', 3900, { provenance: 'owner_stated', recordedAt: '2026-10-31T21:00:00Z' });
  f.run(`INSERT INTO fin_statements(statement_uid,account_slug,period_start,period_end,closing_balance_minor,
    parse_state,provenance,source_doc_uid,basis_state,recorded_at)
    VALUES ('file','ash','2026-10-01','2026-10-31',3600,'parsed','extracted','file','confirmed','2026-10-31T18:00:00Z')`);
  assert.equal((await ledgerCashPosition(f.env)).total_minor, 3900);
});
