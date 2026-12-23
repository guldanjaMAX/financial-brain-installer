import test from 'node:test';
import assert from 'node:assert/strict';
import { TODAY, at, bank, iso, known, refused } from './helpers/simplefin-morning-fixture.mjs';

// One morning at 9:01 SimpleFIN refused the bank read of a paid and healthy account. An hour later all was
// well again, but the Brain had put the next try on the next day.
for (const [name, answer] of Object.entries({ 'another address (302)': refused(302), 'a bad request (400)': refused(400), 'not found (404)': refused(404), 'out of order (503)': refused(503) }))
  test(`refused at 9:01 with ${name}, asked again at 10:01, and the same day is complete to the cent`, async t => {
    const s = await bank(t);
    assert.deepEqual(s.saved(), known('2026-12-21'));
    assert.deepEqual(await s.watch(at('08:58:17'), at('10:05:17'), now => now < at('10:00:00') ? answer : s.good(now)), ['22, 9:01 AM', '22, 10:01 AM']);
    assert.deepEqual(s.saved(), known(TODAY));
    assert.deepEqual({ ...s.f.first('SELECT state,gap_minor FROM bank_balance_checks') }, { state: 'match', gap_minor: 0 });
    const health = await s.health(at('10:05:17'));
    assert.deepEqual([health.state, health.last_error_code, health.last_successful_sync_at], ['healthy', null, iso(at('10:01:17'))]);
    // The rest of the day is quiet, and tomorrow the usual hour comes again.
    assert.deepEqual(await s.watch(at('10:06:17'), at('09:06:17', '2026-12-23'), s.good, 5), ['23, 9:01 AM']);
  });

test('a day on which SimpleFIN never answers is asked four times, and the next day starts at the usual hour', async t => {
  const s = await bank(t);
  assert.deepEqual(await s.watch(at('08:56:17'), at('09:06:17', '2026-12-23'), () => refused(404), 5), ['22, 9:01 AM', '22, 10:01 AM', '22, 12:01 PM', '22, 3:01 PM', '23, 9:01 AM']);
  assert.deepEqual(s.saved(), known('2026-12-21'));
});

for (const status of [401, 402, 403, 429]) test(`HTTP ${status} is not asked again the same day`, async t => {
  const s = await bank(t);
  assert.deepEqual(await s.watch(at('08:56:17'), at('08:56:17', '2026-12-23'), () => refused(status), 5), ['22, 9:01 AM']);
});
