import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { NOW } from './helpers/balances-high-fixture.mjs';

test('a later reconnection must not fill in the gap after a removal', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at)
    SELECT 'new',access_ciphertext,access_iv,environment,'2026-11-07T16:00:00Z' FROM bank_feed_items WHERE item_ref='oak'`);
  f.run("UPDATE fin_accounts SET source_feed='bank-feed:new' WHERE account_slug='ash'");
  f.snapshot('ash','2026-11-10',5000,{sourceFeed:'bank-feed:new'});
  const read = async period_to => (await queryMoney(f.env, { preset:'balances', period_to }, { now:()=>NOW })).cash[0].total_minor;
  assert.equal(await read('2026-10-30'), 14000);
  assert.equal(await read('2026-10-31'), 13000);
  assert.equal(await read('2026-11-14'), 18000);
});

test('Home and balances agree before, during and after a reconnection gap', async t => {
  const { ledgerCashPosition } = await import('../src/lib/fin-d1.js');
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at)
    SELECT 'new',access_ciphertext,access_iv,environment,'2026-11-07T16:00:00Z' FROM bank_feed_items WHERE item_ref='oak'`);
  f.run("UPDATE fin_accounts SET source_feed='bank-feed:new' WHERE account_slug='ash'");
  const check = async (asOf, expected) => {
    const tool = await queryMoney(f.env, { preset:'balances', period_to:asOf }, { now:()=>NOW });
    assert.equal(tool.cash[0].total_minor, expected);
    const home = await ledgerCashPosition(f.env, { asOf });
    assert.equal(home.unavailable, false);
    assert.equal(home.total_minor, expected, asOf);
    assert.deepEqual(home.removed.map(a => a.account_slug), asOf === '2026-10-31' ? ['ash'] : []);
    assert.equal(home.complete, true);
  };
  await check('2026-10-31', 13000);
  f.snapshot('oak','2026-11-10',16000);
  f.snapshot('ash','2026-11-10',5000,{sourceFeed:'bank-feed:new'});
  await check('2026-10-30', 14000);
  await check('2026-10-31', 13000);
  await check('2026-11-10', 21000);
});

test('both date spellings respect the reconnection gap and reject conflicting cutoffs before reading', async t => {
  const f = book(t);
  f.account('oak');
  f.connection('oak');
  f.coverage('oak');
  f.snapshot('oak', '2026-10-30', 11000);
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='oak'");
  f.run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at)
    SELECT 'new',access_ciphertext,access_iv,environment,'2026-11-07T16:00:00Z' FROM bank_feed_items WHERE item_ref='oak'`);
  f.run("UPDATE fin_accounts SET source_feed='bank-feed:new' WHERE account_slug='oak'");
  f.snapshot('oak', '2026-11-10', 16000, { sourceFeed:'bank-feed:new' });
  const spy = t.mock.method(f.env.DB, 'prepare');
  const read = dates => queryMoney(f.env, { preset:'balances', ...dates }, { now:()=>NOW });
  const conflict = await read({ through:'2026-10-31', period_to:'2026-11-10' });
  assert.equal(conflict.reason, 'date_conflict');
  assert.equal(conflict.answer.split('\n').length, 5);
  assert.equal(spy.mock.callCount(), 0);
  for (const [day, expected] of [['2026-10-30', 11000], ['2026-10-31', 0], ['2026-11-10', 16000]]) {
    const short = await read({ from:'2026-10-01', through:day });
    const long = await read({ period_from:'2026-10-01', period_to:day });
    assert.deepEqual(short.cash, long.cash);
    if (expected === 0) assert.deepEqual(short.cash, [], 'the only bank was removed');
    else assert.equal(short.cash[0].total_minor, expected, day);
  }
  assert.ok(spy.mock.callCount() > 0);
});
