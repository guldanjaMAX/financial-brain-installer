import { createProductFixture, seedOwnedEntity } from '../product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinFeedStatus } from '../../src/lib/simplefin-bank-feed.js';

// A paid and healthy SimpleFIN link that the Worker reads every morning at 9:01. The owner lives in Phoenix.
export const ZONE = 'America/Phoenix', TODAY = '2026-12-22';
export const at = (clock, day = TODAY) => Date.parse(`${day}T${clock}-07:00`), iso = time => new Date(time).toISOString();
const clock = time => new Date(time).toLocaleString('en-US', { timeZone: ZONE, day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const refused = (status, headers = {}) => () => new Response('private words of the provider', { status, headers });

// Made-up payments, one a day, each with its own amount. The last one is from this morning.
const FEE = [1234, 2345, 3456, 4567, 5678, 6789, 7891].map((minor, n) => ({ id: `fee-${n}`, day: `2026-12-${16 + n}`, minor }));
const OPENING = 1_000_000, dollars = minor => (minor / 100).toFixed(2);
export const known = day => FEE.filter(fee => fee.day <= day).map(({ day, minor }) => ({ day, minor }));

export async function bank(t) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BRAIN_TIMEZONE: ZONE, BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  const access = new URL('https://bridge.invalid/access');
  access.username = 'synthetic'; access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'same-day-claim-0001', now: iso(at('08:00:00', '2026-12-18')), setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-15',backfill_next='2026-12-15',backfill_end='2026-12-17'");
  // What SimpleFIN shows at a given time: the payments up to then and the balance after them.
  const good = now => request => {
    const query = new URL(request.url).searchParams, from = Number(query.get('start-date')) * 1000, to = Number(query.get('end-date')) * 1000;
    const known = FEE.filter(fee => at('06:00:00', fee.day) <= now), noon = fee => Date.parse(`${fee.day}T12:00:00Z`);
    return Response.json({ errlist: [], accounts: [{ id: 'main', name: 'Checking', currency: 'USD', balance: dollars(OPENING - known.reduce((sum, fee) => sum + fee.minor, 0)), 'balance-date': now / 1000,
      transactions: known.filter(fee => noon(fee) >= from && noon(fee) < to).map(fee => ({ id: fee.id, posted: noon(fee) / 1000, amount: '-' + dollars(fee.minor), description: 'SYNTHETIC ' + fee.id })) }] });
  };
  /** The Worker's timer, every minute (or more slowly when nothing is to be seen). Says when SimpleFIN was asked.
   * The daily job on the owner's computer wakes the same read, but not on the timer's schedule. */
  const watch = async (from, to, answer = good, minutes = 1, scheduled = true) => {
    const asked = [];
    for (let now = from; now <= to; now += minutes * 60_000) await runSimpleFinMaintenance(f.env, { now: iso(now), daily: true, scheduled,
      fetchImpl: async request => { asked.push(clock(now)); return answer(now)(request); } });
    return asked;
  };
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  await watch(at('09:01:17', '2026-12-18'), at('09:01:17', '2026-12-18'));
  await assignSimpleFinAccountEntity(f.env, { request_id: 'same-day-assign-0001', entity_slug: 'owner-business', account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: iso(at('09:02:17', '2026-12-18')) });
  for (const day of ['2026-12-19', '2026-12-20', '2026-12-21']) await watch(at('09:01:17', day), at('09:01:17', day));
  const saved = () => f.rows("SELECT posted_on AS day,amount_minor AS minor FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL AND direction='outflow' ORDER BY posted_on").map(row => ({ ...row }));
  const status = time => simpleFinFeedStatus(f.env, { now: iso(time) });
  const health = async time => (await status(time)).connections[0].health;
  return { f, watch, good, saved, status, health };
}
