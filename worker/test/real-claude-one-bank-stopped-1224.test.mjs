// One SimpleFIN link carries two banks and one of them no longer answers. A real
// Claude read "last sync" of the whole link and told the owner that both banks
// are behind and that nothing after that day is in the figures. Every name,
// bank and payment here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { ask, emptyBrain, phone } from './owner-status-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinFeedStatus } from '../src/lib/simplefin-bank-feed.js';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { bankWords } from '../src/lib/bank-words.js';

const ZONE = 'America/Phoenix';
const at = (day, clock = '09:01:17') => Date.parse(`${day}T${clock}-07:00`), iso = time => new Date(time).toISOString();
const NOW = at('2026-12-22', '12:05:00'), STOPPED = '2026-12-17';
const DAYS = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'];
const signIn = { code: 'con.auth', conn_id: 'saguaro', msg: 'Connection to Saguaro Credit Union may need attention' };

/** Two banks behind one link, or Saguaro `alone`, or a `third` bank that the answer leaves out from the 18th on, without a word. From the 18th on SimpleFIN answers with `trouble` (and `old`, its older list) and the old rows of Saguaro. */
async function twoBanks(t, trouble = [signIn], { alone = false, third = false, old = [] } = {}) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BRAIN_TIMEZONE: ZONE, BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  const access = new URL('https://bridge.invalid/access');
  access.username = 'synthetic'; access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'two-banks-claim-0001', now: iso(at('2026-12-15', '08:00:00')), setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-10',backfill_next='2026-12-10',backfill_end='2026-12-14'");
  const account = (id, conn_id, name, cents, last) => ({ id, conn_id, name, currency: 'USD', balance: '900.00', 'balance-date': at(last, '06:00:00') / 1000, cents, last });
  const answer = now => request => {
    const query = new URL(request.url).searchParams, from = Number(query.get('start-date')) * 1000, to = Number(query.get('end-date')) * 1000;
    const today = iso(now - 7 * 3600_000).slice(0, 10), stopped = today > STOPPED;
    const accounts = [account('main', 'juniper', 'Checking (1234)', 1100, today), account('card', 'saguaro', 'Savings (9012)', 700, stopped ? STOPPED : today),
      ...(third && !stopped ? [account('spare', 'ocotillo', 'Checking (5678)', 300, today)] : [])].slice(alone ? 1 : 0);
    return Response.json({ errlist: stopped ? trouble : [], errors: stopped ? old : [], connections: [{ conn_id: 'juniper', name: 'Juniper Bank' }, { conn_id: 'saguaro', name: 'Saguaro Credit Union' }, ...(third ? [{ conn_id: 'ocotillo', name: 'Ocotillo Bank' }] : [])],
      accounts: accounts.map(({ cents, last, ...row }) => ({ ...row, transactions: DAYS.filter(day => day <= last).map((day, n) => ({ day, n, noon: Date.parse(`${day}T12:00:00Z`) }))
        .filter(({ noon }) => noon >= from && noon < to).map(({ day, n, noon }) => ({ id: `${row.id}-${day}`, posted: noon / 1000, amount: `-${((cents + n) / 100).toFixed(2)}`, description: `MADE UP SHOP ${n} ${row.id}` })) })) });
  };
  const pull = async day => runSimpleFinMaintenance(f.env, { now: iso(at(day)), daily: true, scheduled: true, fetchImpl: async request => answer(at(day))(request) });
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  await pull(DAYS[0]);
  for (const [n, row] of f.rows('SELECT account_ref FROM simplefin_account_assignments ORDER BY account_ref').entries()) {
    await assignSimpleFinAccountEntity(f.env, { request_id: `two-banks-assign-000${n}`, entity_slug: 'owner-business', account_ref: row.account_ref }, { now: iso(at(DAYS[0], '09:30:00')) });
  }
  for (const day of DAYS.slice(1)) await pull(day);
  return f;
}
const line = (text, bank) => text.split('\n').find(row => row.startsWith(`- ${bank}:`)) ?? '';

test('the bank that still answers is up to date, and only the other one needs the owner', async t => {
  const f = await twoBanks(t);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE posted_on>?', STOPPED).n, 5, 'the working bank keeps saving its payments');
  const text = (await ask(f, 'is all my bank stuff up to date')).answer;
  assert.match(line(text, 'Juniper Bank'), /^- Juniper Bank: last good check today at 9:01 AM\. Checking \(1234\) \(newest row December 22\)\./);
  assert.match(line(text, 'Saguaro Credit Union'), /last good check Thursday, December 17 at 9:01 AM \(5 days ago\)\. This bank wants you to sign in again at SimpleFIN\./);
  assert.match(text, /^One thing needs you: sign in to Saguaro Credit Union again at SimpleFIN\./m);
  assert.doesNotMatch(text, /Juniper Bank[^.\n]*(?:no good check|is late|not in yet)/);
  const phoned = (await phone(f)('tools/call', { name: 'brain_status', arguments: { about: 'status', name: 'bank' } })).content[0].text;
  assert.match(phoned, /Juniper Bank is up to date\. Last bank update Tuesday, December 22 at 9:01 AM\./);
  assert.match(phoned, /Saguaro Credit Union needs you to sign in again at SimpleFIN\. Last bank update Thursday, December 17 at 9:01 AM\./);
  assert.doesNotMatch(phoned, /SimpleFIN Bridge has sent nothing new/);
  assert.equal((await simpleFinFeedStatus(f.env, { now: iso(NOW) })).connections[0].all_silent, undefined, 'the other bank did answer');
});

test('the Banks page says that the other banks answered only when all of them did', async t => {
  for (const [third, words] of [[false, 'Saguaro Credit Union asks you to sign in again at SimpleFIN. The other banks on this link answered.'],
    [true, 'Saguaro Credit Union asks you to sign in again at SimpleFIN. New records wait until you do.']]) {
    await t.test(third ? 'one more bank was left out' : 'the other bank answered', async sub => {
      const f = await twoBanks(sub, [signIn], { third }), [row] = (await simpleFinFeedStatus(f.env, { now: iso(NOW) })).connections;
      assert.equal(bankWords(row, { now: NOW, timeZone: ZONE, provider: 'simplefin' }).line2, words);
      assert.match((await ask(f, 'is all my bank stuff up to date')).answer, /needs? you[.:].*sign in to Saguaro Credit Union again at SimpleFIN\./m);
    });
  }
});

test('a money answer says how far each bank is in, and the days since the last complete check stay unproved', async t => {
  const f = await twoBanks(t);
  const spent = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period: 'this_month', time_zone: ZONE }, { now: () => NOW });
  const reasons = spent.confidence.reasons.join('\n');
  assert.match(reasons, /No bank data after 2026-12-17 for the account ending 9012\./);
  assert.doesNotMatch(reasons, /No bank data after 2026-12-17 for (?:the account ending 1234|a selected)/, reasons);
  assert.match(reasons, /The account ending 1234 has its rows through 2026-12-22\. The last complete check of its whole bank link was on 2026-12-17/);
  assert.match(spent.confidence.missing.join('\n'), /Sign in to Saguaro Credit Union again at SimpleFIN/);
  assert.ok(spent.confidence.percent < 90, 'an unproved period is not certified');
  const overview = await overviewMoney(f.env, { now: () => NOW });
  assert.deepEqual(Object.fromEntries(overview.accounts.map(a => [a.last4, a.last_sync?.slice(0, 10)])), { 1234: '2026-12-22', 9012: '2026-12-17' });
  const year = await queryMoney(f.env, { preset: 'year_coverage', year: 2026, time_zone: ZONE }, { now: () => NOW });
  assert.deepEqual(year.rows.map(a => a.last_sync?.slice(0, 10)).sort(), ['2026-12-17', '2026-12-22']);
  const paid = await queryMoney(f.env, { preset: 'find_payment', amount: '11.07', time_zone: ZONE }, { now: () => NOW });
  assert.deepEqual(paid.bank_rows_reach.map(a => /1234/.test(a.account) === /December 22/.test(a.bank_update)), [true, true], JSON.stringify(paid.bank_rows_reach));
  // Words only: without the name of the silent bank every figure and the score are the same.
  const saved = f.first('SELECT last_errlist_json AS text FROM simplefin_connections').text;
  assert.deepEqual(JSON.parse(saved)[0].banks, [{ id: 'saguaro', sign_in: true }]);
  f.raw("UPDATE simplefin_connections SET last_errlist_json='[{\"kind\":\"blocking\",\"text\":\"older warning\"}]'");
  const older = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period: 'this_month', time_zone: ZONE }, { now: () => NOW });
  assert.deepEqual([older.confidence.percent, older.rows], [spent.confidence.percent, spent.rows]);
  assert.match(older.confidence.reasons.join('\n'), /No bank data after 2026-12-17 for the account ending 1234/);
});

test('an account the last answer left out, or one of an unknown bank, is not called up to date', async t => {
  const f = await twoBanks(t);
  const dates = async () => Object.fromEntries((await overviewMoney(f.env, { now: () => NOW })).accounts.map(a => [a.last4, a.last_sync?.slice(0, 10)]));
  f.raw("UPDATE simplefin_account_assignments SET last_seen_at='2026-12-20T16:01:17.000Z' WHERE connection_id='juniper'");
  assert.deepEqual(await dates(), { 1234: '2026-12-17', 9012: '2026-12-17' });
  f.raw("UPDATE simplefin_account_assignments SET last_seen_at='2026-12-22T16:01:17.000Z',connection_id=NULL WHERE connection_id='saguaro'");
  assert.deepEqual(await dates(), { 1234: '2026-12-17', 9012: '2026-12-17' });
});

const phoneSays = async f => (await phone(f)('tools/call', { name: 'brain_status', arguments: { about: 'status', name: 'bank' } })).content[0].text;
const pageSays = async f => (await simpleFinFeedStatus(f.env, { now: iso(NOW) })).connections[0].provider_issues;
const savedWords = f => f.first('SELECT last_errlist_json AS text FROM simplefin_connections').text;

test('an owner with one bank also reads which bank to sign in to, on the page, in the answer and on the phone', async t => {
  for (const [name, trouble, old] of [['with words', { ...signIn, msg: 'private-marker' }, ['private-marker']], ['without words', { code: 'con.auth', conn_id: 'saguaro' }, []]]) {
    await t.test(name, async sub => {
      const f = await twoBanks(sub, [trouble], { alone: true, old });
      const page = await pageSays(f), text = (await ask(f, 'is all my bank stuff up to date')).answer, phoned = await phoneSays(f);
      assert.deepEqual(page, [{ kind: 'blocking', text: 'Sign in again at SimpleFIN for: Saguaro Credit Union.' }]);
      const [row] = (await simpleFinFeedStatus(f.env, { now: iso(NOW) })).connections;
      assert.deepEqual([row.all_silent, row.silent_banks, row.sign_in_asked], [true, [{ bank: 'Saguaro Credit Union', sign_in: true }], undefined]);
      assert.match(text, /^One thing needs you: sign in to Saguaro Credit Union again at SimpleFIN\./m);
      assert.match(line(text, 'Saguaro Credit Union'), /last good check Thursday, December 17 at 9:01 AM \(5 days ago\)\. This bank wants you to sign in again at SimpleFIN\./);
      assert.match(phoned, /Saguaro Credit Union needs you to sign in again at SimpleFIN\. Last bank update Thursday, December 17 at 9:01 AM\./);
      assert.doesNotMatch([JSON.stringify(page), text, phoned, savedWords(f)].join('\n'), /private-marker|without readable details/);
    });
  }
});

test('a message without a code sends the owner to SimpleFIN Bridge, and its words are not saved or shown', async t => {
  for (const trouble of [[], null]) {
    await t.test(JSON.stringify(trouble), async sub => {
      const f = await twoBanks(sub, trouble, { alone: true, old: ['private-marker'] });
      const page = await pageSays(f), text = (await ask(f, 'is all my bank stuff up to date')).answer;
      assert.deepEqual(page, [{ kind: 'blocking', text: 'SimpleFIN reported an issue. Open SimpleFIN Bridge to read its message.' }]);
      assert.match(line(text, 'Saguaro Credit Union'), /It is behind: it should check every day\. SimpleFIN reported an issue\. Open SimpleFIN Bridge to read its message\./);
      assert.doesNotMatch([JSON.stringify(page), text, await phoneSays(f), savedWords(f)].join('\n'), /private-marker/);
    });
  }
});

test('nothing changes when the warning names no bank, one account only, or when the working bank left something out', async t => {
  for (const [trouble, old] of [[[{ code: 'gen.', msg: 'Incomplete listing' }]], [[{ code: 'act.missingdata', account_id: 'card', msg: 'Incomplete listing' }]], [[signIn, { code: 'gen.', msg: 'Something else' }]],
    [[signIn], ['Something else']]]) {
    await t.test([...trouble.map(row => row.code), ...(old ?? [])].join(' and '), async sub => {
      const f = await twoBanks(sub, trouble, { old });
      const text = (await ask(f, 'is all my bank stuff up to date')).answer;
      for (const bank of ['Juniper Bank', 'Saguaro Credit Union']) assert.match(line(text, bank), /last good check Thursday, December 17 at 9:01 AM \(5 days ago\)\. It is behind/);
      assert.doesNotMatch(text, /at SimpleFIN/);
      const spent = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period: 'this_month', time_zone: ZONE }, { now: () => NOW });
      assert.match(spent.confidence.reasons.join('\n'), /No bank data after 2026-12-17 for the account ending 1234\./);
    });
  }
});

test('a successful read of older days after a payment refusal ends that request without claiming current coverage', async t => {
  const f = await emptyBrain(t, { BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) });
  const stamp = hours => iso(NOW + hours * 3600000), question = 'Is my bank data current?';
  const access = new URL('https://bridge.invalid/access');
  access.username = 'synthetic'; access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'paid-after-first-0001', now: stamp(-80),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30',next_pull_at=?", stamp(-26));
  const read = (hours, response) => runSimpleFinMaintenance(f.env, { now: stamp(hours), daily: true, scheduled: true, fetchImpl: async () => response.clone() });
  assert.equal((await read(-26, new Response('', { status: 402 }))).items[0].code, 'simplefin_payment_required');
  assert.match((await ask(f, question)).answer, /plan needs payment/);
  assert.equal((await read(-1, Response.json({ errlist: [], accounts: [] }))).items[0].ok, true);
  const row = f.first('SELECT last_synced_at,last_attempt_at,last_successful_sync_at FROM bank_feed_items JOIN bank_feed_health USING (tenant_id,item_ref)');
  assert.equal(row.last_synced_at, stamp(-1));
  assert.equal(row.last_attempt_at, stamp(-1));
  assert.equal(row.last_successful_sync_at, null);
  const reply = await ask(f, question);
  assert.equal(reply.answer_contract.kind, 'status');
  assert.doesNotMatch(reply.answer, /plan needs payment|plan is paid|check did not finish/);
  assert.match(reply.answer, /no full check yet|no good check yet/);
});

test('a payment warning stays when an equal timestamp has no successful read behind it', async t => {
  const f = await emptyBrain(t);
  f.bank('item-one', 'Juniper Bank', '2026-12-22T18:53:45.000Z');
  f.raw("UPDATE bank_feed_health SET last_error_code='simplefin_payment_required',last_successful_sync_at='2026-12-21T15:00:00.000Z'");
  const reply = await ask(f, 'Is my bank data current?');
  assert.equal(reply.answer_contract.kind, 'status');
  assert.match(reply.answer, /Juniper Bank: .*It waits until your SimpleFIN plan is paid/);
  assert.match(reply.answer, /plan needs payment/);
});

test('a question about days before the stop names the last read of each bank itself', async t => {
  const f = await twoBanks(t);
  const spent = async () => queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: '2026-12-15', period_to: '2026-12-16', include_coverage: true, time_zone: ZONE }, { now: () => NOW });
  const reads = answer => Object.fromEntries(answer.bank_history_gaps.map(gap => [gap.account.slice(-5, -1), gap.last_sync]));
  const answer = await spent();
  assert.deepEqual(reads(answer), { 1234: '2026-12-22', 9012: '2026-12-17' });
  // Words only: without the name of the silent bank the figure and the score are the same, and nobody is called read.
  f.raw("UPDATE simplefin_connections SET last_errlist_json='[{\"kind\":\"blocking\",\"text\":\"older warning\"}]'");
  const older = await spent();
  assert.deepEqual([older.confidence.percent, older.rows], [answer.confidence.percent, answer.rows]);
  assert.deepEqual(reads(older), { 1234: '2026-12-17', 9012: '2026-12-17' });
});
