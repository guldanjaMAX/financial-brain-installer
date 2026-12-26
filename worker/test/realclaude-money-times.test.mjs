// "The last successful sync was December 2 at 1:10 PM UTC." The owner lives in Phoenix, where it was
// 6:10 AM. Money replies kept world time, so the assistant read that out. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';
import { seedOwnedEntity } from './product-contract-fixture.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z'), SYNC = '2026-12-02T13:10:00.000Z';

async function bank(t, env) {
  const f = await ownerApp(t, { now: NOW, env });
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,institution_ref,institution_label,access_ciphertext,access_iv,key_version,environment,status,connected_at,last_synced_at,refresh_owner)
    VALUES ('primary','one','simplefin','SimpleFIN Bridge','AAAAAAAAAAAAAAAAAAAAAAAA','AAAAAAAAAAAAAAAA',2,'production','connected','2026-11-01T13:00:00.000Z',?,'cloud')`, SYNC);
  f.raw(`INSERT INTO fin_accounts (tenant_id,account_slug,entity_slug,institution,label,account_kind,balance_role,currency,mask,feed_mode,status,provenance,source_locator,source_feed,basis_state,recorded_at)
    VALUES ('primary','shop','owner-business','Juniper Bank','Shop Checking','checking','asset','USD','1201','live','open','feed','bank-feed:one#account','bank-feed:one','confirmed',?)`, SYNC);
  return f;
}

test('the last check of a bank is given on the owner\'s own clock, and it is the same moment', async t => {
  const f = await bank(t);
  const overview = await f.tool('brain_money_overview');
  const account = { ...JSON.parse(overview).account_defaults, ...JSON.parse(overview).accounts[0] };
  assert.equal(account.last_sync, '2026-12-02T06:10:00.000-07:00');
  assert.equal(Date.parse(account.last_sync), Date.parse(SYNC));
  assert.doesNotMatch(overview, /T\d\d:\d\d:\d\d(?:\.\d+)?Z/);
  const query = await f.tool('brain_money_query', { sql: 'SELECT account,last_sync FROM coverage', period_from: '2026-12-01', period_to: '2026-12-22' });
  assert.equal(JSON.parse(query).rows[0].last_sync, '2026-12-02T06:10:00.000-07:00');
  assert.doesNotMatch(query, /T\d\d:\d\d:\d\d(?:\.\d+)?Z/);
});

test('without a known time zone nothing changes', async t => {
  const f = await bank(t, { BRAIN_TIMEZONE: undefined });
  assert.match(await f.tool('brain_money_overview'), /"last_sync":"2026-12-02T13:10:00\.000Z"/);
});

test('figures, calendar days and the bank\'s own words stay as they are', async () => {
  const { ownerMoneyTimes } = await import('../src/lib/owner-times.js');
  const reply = { rows: [{ posted_on: '2026-12-02', amount_minor: 1310, description: 'REF 2026-12-02T13:10:00Z SYNTHETIC', last_sync: SYNC }], today: '2026-12-23', cents: 1310,
    confidence: { reasons: ['Last checked at 2026-12-02T13:10:00.000Z, through 2026-12-23.', 'Not a time: 2026-99-99T99:99:99Z.'] }, none: null };
  assert.deepEqual(ownerMoneyTimes(reply, 'America/Phoenix'), { ...reply, rows: [{ ...reply.rows[0], last_sync: '2026-12-02T06:10:00.000-07:00' }],
    confidence: { reasons: ['Last checked at 2026-12-02T06:10:00.000-07:00, through 2026-12-23.', 'Not a time: 2026-99-99T99:99:99Z.'] } });
  for (const world of ['UTC', 'Etc/UTC', 'GMT']) assert.equal(ownerMoneyTimes(reply, world), reply, world);
});
