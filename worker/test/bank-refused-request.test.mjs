import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, repairSimpleFinAccess, runSimpleFinMaintenance, simpleFinConnectPageHtml, simpleFinFeedStatus } from '../src/lib/simplefin-bank-feed.js';
import { helpBankConnectionDiagnostics } from '../src/lib/bank-feed-health.js';
import { projectBankStatus } from '../../operations/bank-feed-status.mjs';
import { ownerCloudSyncRows } from '../../operations/owner-checklist.mjs';
import { buildHelpEvidence, helpOwnerReasonLines } from '../../help-evidence.mjs';
import { collectHelpBundle } from '../../help-bundle-data.mjs';
import { validHelpEvidence as validIntakeEvidence } from '../../help-intake-contract.mjs';

// SimpleFIN refused a bank read. The number of the answer was thrown away and
// the next try was tomorrow, also when SimpleFIN was only down for a moment.
const START = Date.parse('2026-12-02T15:02:00.000Z');
const at = hours => new Date(START + hours * 3_600_000).toISOString();
const PLAN = 'SimpleFIN says your plan needs payment. Sign in at SimpleFIN and check your plan.';
const good = () => Response.json({ errlist: [], accounts: [] });
const refused = status => () => new Response(status === 304 ? null : 'private words of the provider', { status });

async function bank(t) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  const access = new URL('https://bridge.invalid/access');
  access.username = 'synthetic'; access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'refused-claim-000001', now: at(-25), setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30',next_pull_at=?", at(-24));
  // One wake of the Worker's timer. Says which request was made, if any.
  let asked = 0;
  const wake = async (hours, answer) => {
    const before = asked;
    const report = await runSimpleFinMaintenance(f.env, { now: at(hours), daily: true, scheduled: true, fetchImpl: async request => { asked++; return answer(request); } });
    return asked > before ? report.items[0].code ?? 'ok' : null;
  };
  assert.equal(await wake(-24, good), 'ok');
  const next = () => (Date.parse(f.first('SELECT next_pull_at FROM simplefin_connections').next_pull_at) - START) / 3_600_000;
  const outputs = async hours => {
    const now = Date.parse(at(hours)), status = await simpleFinFeedStatus(f.env, { now: at(hours) });
    const help = await helpBankConnectionDiagnostics(f.env, now, { sealedHelp: true, cloud: true });
    const checkup = { diagnostics: { bank: help.connections, cloud_connections: help.cloudConnections } };
    return { health: status.connections[0].health, page: status.connections[0], bank: help.connections[0], operator: projectBankStatus(status, now)[0].health_line,
      doctor: ownerCloudSyncRows(help.cloudConnections), owner: helpOwnerReasonLines(checkup, now).at(-1), sealed: collectHelpBundle(checkup, now).banks[0], note: buildHelpEvidence(checkup, now) };
  };
  return { f, wake, next, outputs };
}

for (const status of [307, 400, 401, 403, 404, 429, 500, 503]) test(`HTTP ${status} is saved with the link and stands beside the reason code in health and help`, async t => {
  const s = await bank(t);
  assert.ok(await s.wake(0, refused(status)));
  const said = `HTTP ${status}`, out = await s.outputs(0);
  assert.ok(s.f.first('SELECT last_error_meaning FROM bank_feed_health').last_error_meaning.includes(said));
  assert.deepEqual([out.health.last_http_status, out.bank.http_status, out.sealed.http_status], [status, status, status]);
  assert.ok(out.owner.startsWith('Reason bank 1: ') && out.owner.endsWith(' | ' + said + (status === 307 ? ' (redirect)' : '')));
  // For the owner it has its own line in plain words, outside of the sentences about the bank.
  assert.match(out.health.http_line, new RegExp(`number ${status}\\b`));
  for (const line of [out.health.status_line, out.operator, out.doctor[0], out.health.cloud_sync_line]) assert.ok(!line.includes(status), line);
  // Only the number. And the note itself keeps to the lines agreed with the website.
  const everything = JSON.stringify([out, s.f.rows('SELECT * FROM bank_feed_health'), s.f.rows('SELECT status_detail FROM bank_feed_items'), s.f.rows('SELECT last_errlist_json FROM simplefin_connections')]);
  assert.doesNotMatch(everything, /private words|bridge\.invalid|Basic /);
  assert.ok(validIntakeEvidence(out.note));
  // A read that works again removes it.
  s.f.raw("UPDATE bank_feed_items SET status='error'");
  s.f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(24));
  assert.equal(await s.wake(24, good), 'ok');
  assert.equal((await s.outputs(24)).health.last_http_status, undefined);
});

test('HTTP 402 has its own code and tells the owner to check the plan', async t => {
  const s = await bank(t);
  assert.equal(await s.wake(0, refused(402)), 'simplefin_payment_required');
  assert.equal(s.next(), 24);
  assert.deepEqual({ ...s.f.first('SELECT last_error_code,last_error_meaning,last_cloud_error_code FROM bank_feed_health') },
    { last_error_code: 'simplefin_payment_required', last_error_meaning: PLAN, last_cloud_error_code: 'simplefin_payment_required' });
  const out = await s.outputs(0);
  assert.equal(out.page.status_detail, PLAN);
  const line = 'Synced in the cloud: 2026-12-01 15:02 UTC. ' + PLAN;
  assert.equal(out.health.cloud_sync_line, line);
  assert.deepEqual(out.doctor, ['SimpleFIN bank · ' + line]);
  for (const line of [out.health.status_line, out.operator]) {
    assert.ok(line.startsWith(PLAN), line);
    assert.equal(line.split('check your plan').length, 2);
    assert.doesNotMatch(line, /Wait for the next sync/);
  }
  assert.deepEqual([out.health.last_error_code, out.health.last_http_status], ['simplefin_payment_required', 402]);
  assert.deepEqual([out.bank.reason_code, out.bank.http_status], ['simplefin_payment_required', 402]);
  assert.deepEqual([out.sealed.reason_code, out.sealed.http_status], ['simplefin_payment_required', 402]);
  assert.match(out.owner, /^Reason bank 1: simplefin_payment_required \| .* \| HTTP 402$/);
  assert.ok(validIntakeEvidence(out.note));
  // Still the first words when the last good read is more than two days old.
  const late = await s.outputs(48);
  assert.deepEqual([late.health.overdue, late.health.status_line.startsWith(PLAN), late.operator.startsWith(PLAN)], [true, true, true]);
});

test('the check after a repair names the plan and the number too', async t => {
  const s = await bank(t), itemRef = s.f.first('SELECT item_ref FROM bank_feed_items').item_ref;
  await assert.rejects(repairSimpleFinAccess(s.f.env, { itemRef, now: at(0), fetchImpl: refused(402) }), { code: 'simplefin_payment_required', http: 402 });
  await assert.rejects(repairSimpleFinAccess(s.f.env, { itemRef, now: at(0), fetchImpl: refused(503) }), { code: 'simplefin_pull_refused', http: 503 });
  assert.ok(simpleFinConnectPageHtml({}).html.includes(PLAN));
});

const down = { 'HTTP 500': refused(500), 'HTTP 503': refused(503), 'HTTP 524': refused(524), 'a time-out': () => { throw new DOMException('The operation timed out.', 'TimeoutError'); },
  ...Object.fromEntries([302, 307, 308, 400, 404, 405, 408, 410, 422].map(status => ['HTTP ' + status, refused(status)])), 'a broken connection': () => { throw new TypeError('Network connection lost.'); }, 'an answer that breaks off': () => new Response('{"errlist":[],"acc') };
for (const [name, answer] of Object.entries(down)) test(`${name} is tried again 1, 3 and 6 hours later, then tomorrow at the usual hour`, async t => {
  const s = await bank(t), tries = [];
  // A timer that wakes every ten minutes for two and a half days.
  for (let m = 0; m <= 60 * 60; m += 10) if (await s.wake(m / 60, answer)) tries.push(m / 60);
  assert.deepEqual(tries, [0, 1, 3, 6, 24, 25, 27, 30, 48, 49, 51, 54]);
  assert.ok(s.f.first('SELECT requests_today FROM simplefin_connections').requests_today <= 24);
});

for (const [hours, name] of [[[0], 'second'], [[0, 1], 'third'], [[0, 1, 3], 'last']]) test(`a ${name} try that works ends the retries and the error, and the daily hour stays`, async t => {
  const s = await bank(t), then = [1, 3, 6][hours.length - 1];
  for (const h of hours) assert.equal(await s.wake(h, refused(503)), 'simplefin_pull_refused');
  assert.equal(await s.wake(then - 0.5, good), null);
  assert.equal(await s.wake(then, good), 'ok');
  assert.equal(s.next(), 24);
  assert.equal((await s.outputs(then)).health.last_error_code, null);
  // The next outage starts from the beginning.
  assert.equal(await s.wake(24, refused(503)), 'simplefin_pull_refused');
  assert.equal(s.next(), 25);
});

test('a request limit after an outage waits for the usual hour tomorrow, and a late timer never leads to a time that has passed', async t => {
  const s = await bank(t);
  assert.equal(await s.wake(0, refused(503)), 'simplefin_pull_refused');
  assert.equal(await s.wake(1, refused(429)), 'simplefin_rate_limited');
  assert.equal(s.next(), 24);
  assert.equal(await s.wake(24, refused(503)), 'simplefin_pull_refused');
  // Nothing woke for two days.
  assert.equal(await s.wake(73, good), 'ok');
  assert.equal(s.next(), 96);
});

test('a second try that works does the whole work of the day, also the look for a payment listed late', async t => {
  const s = await bank(t), { f } = s, days = [];
  // 90.00 left the balance on Dec 4. The bank lists it on Dec 8, when the usual days no longer reach back to it.
  const works = (hours, balance = hours < 48 ? 500 : 410) => request => {
    const query = new URL(request.url ?? request).searchParams, from = Number(query.get('start-date')), to = Number(query.get('end-date'));
    const late = { id: 'late', posted: Date.parse('2026-12-04T12:00:00Z') / 1000, amount: '-90.00', description: 'SYNTHETIC' };
    days.push((to - from) / 86400);
    return Response.json({ errlist: [], accounts: [{ id: 'main', name: 'Checking', currency: 'USD', balance: balance.toFixed(2), 'balance-date': Date.parse(at(hours - 3)) / 1000,
      transactions: hours >= 144 && late.posted >= from && late.posted < to ? [late] : [] }] });
  };
  const check = () => f.first('SELECT state,gap_minor FROM bank_balance_checks');
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  assert.equal(await s.wake(0, works(0)), 'ok');
  await assignSimpleFinAccountEntity(f.env, { request_id: 'refused-assign-00001', entity_slug: 'owner-business', account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: at(0) });
  // SimpleFIN is down at the usual hour every day and back an hour later.
  for (const h of [24, 48, 72, 96, 120, 144]) {
    days.length = 0;
    assert.equal(await s.wake(h, refused(503)), 'simplefin_pull_refused');
    assert.equal(await s.wake(h + 1, works(h + 1)), 'ok');
    assert.ok(days.filter(n => n > 3).length <= 1);
    if (h === 120) assert.deepEqual({ ...check() }, { state: 'gap', gap_minor: -9000 });
  }
  assert.deepEqual({ ...check() }, { state: 'match', gap_minor: 0 });
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL').n, 1);
  // A difference that is new today can wait for tomorrow's list, also when a later read of the day fails first.
  days.length = 0;
  assert.equal(await s.wake(168, works(168, 400)), 'ok');
  assert.deepEqual({ ...check() }, { state: 'gap', gap_minor: -1000 });
  f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(170));
  assert.equal(await s.wake(170, refused(503)), 'simplefin_pull_refused');
  assert.equal(await s.wake(171, works(171, 400)), 'ok');
  assert.deepEqual(days, [3, 3]);
});

for (const status of [401, 402, 403, 429]) test(`HTTP ${status} is not mended by an hour: not before tomorrow`, async t => {
  const s = await bank(t);
  assert.ok(await s.wake(0, refused(status)));
  assert.equal(s.next(), 24);
  for (let h = 1; h < 24; h++) assert.equal(await s.wake(h, good), null);
});

test('the retries stay inside 24 requests a day', async t => {
  const s = await bank(t);
  s.f.raw("UPDATE simplefin_connections SET request_day='2026-12-02',requests_today=22");
  assert.equal(await s.wake(0, refused(503)), 'simplefin_pull_refused');
  assert.equal(await s.wake(1, refused(503)), 'simplefin_pull_refused');
  assert.deepEqual([await s.wake(3, refused(503)), s.next()], [null, 24]);
  assert.equal(s.f.first('SELECT last_error_code FROM bank_feed_health').last_error_code, 'simplefin_daily_request_limit');
});

test('an error of the Brain itself is not a reason to ask the bank again the same day', async t => {
  const s = await bank(t);
  s.f.control.failOn = /INSERT INTO simplefin_stage_accounts|simplefin_stage/;
  assert.ok(await s.wake(0, () => Response.json({ errlist: [], accounts: [{ id: 'a', name: 'Checking', currency: 'USD', balance: '1.00', 'balance-date': START / 1000, transactions: [] }] })));
  s.f.control.failOn = null;
  assert.equal(s.next(), 24);
});

test('saved access that the Brain cannot open is its own trouble: SimpleFIN is not asked, and not the same day again', async t => {
  const s = await bank(t);
  s.f.env.BANK_FEED_WRAPPING_KEY_V2 = 'v2.' + 'B'.repeat(43);
  assert.equal(await s.wake(0, good), null);
  assert.equal(s.next(), 24);
});
