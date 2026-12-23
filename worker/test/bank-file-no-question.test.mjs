// "Use only the bank feed for those dates?" is a question about payments that may be in twice.
// It also came after a file that ended the day before the live link starts, where nothing can be twice.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBook, LAST_FILE_DAY, LIVE_FROM, shift } from './helpers/bank-months-fixture.mjs';

const QUESTION = /^Your old file for .* overlaps your live bank feed .* Use only the bank feed for those dates\? Yes \/ No$/;
/** What an answer says about it, and how many payments it counts. */
async function told(b) {
  const answer = await b.ask('SELECT COUNT(*) AS n FROM txn');
  return { notes: answer.feed_replacement_notes ?? [], n: answer.rows[0].n };
}
async function filled(t, last, change = rows => rows) {
  const b = await createBook(t, ['house']), all = b.rows('house');
  await b.importCsv('house-older', change(all.filter(row => row.day <= last), all), 'home');
  assert.equal((await b.link('house-older', 'house')).complete, true);
  return b;
}

test('nothing is asked when the file ends before the live days and no payment can be in twice', async t => {
  const b = await filled(t, LAST_FILE_DAY);
  assert.deepEqual(await told(b), { notes: [], n: b.rows('house').length });
});

test('the question comes when the file reaches into the live days', async t => {
  const b = await filled(t, '2026-08-20');
  const { notes, n } = await told(b);
  assert.equal(n, b.rows('house').length);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /^4 older copies left out for these dates \(\$67\.38 going out and \$5,024\.98 coming in\)/);
  assert.match(notes[1], QUESTION);
});

for (const days of [1, 3, 5]) test(`the question comes when the file dates a purchase ${days} day(s) before the live link does`, async t => {
  const b = await filled(t, LAST_FILE_DAY, (rows, all) => {
    const first = all.find(row => row.day >= LIVE_FROM && row.minor < 0);
    return [...rows, { ...first, day: shift(first.day, -days) }].filter(row => row.day <= '2026-08-12').sort((a, b) => a.day.localeCompare(b.day));
  });
  const { notes, n } = await told(b);
  if (days === 5) {
    // Outside the three-day named-payment window there is only a question.
    assert.equal(notes.length, 1);
    assert.match(notes[0], QUESTION);
  } else {
    assert.equal(n, b.rows('house').length);
    assert.equal(notes.length, 2);
    assert.match(notes[0], /^1 older copy left out for these dates \(\$22\.35 going out\)/);
    assert.match(notes[1], QUESTION);
  }
});

test('a yes that was given stays in view and can be taken back', async t => {
  const b = await filled(t, LAST_FILE_DAY);
  await b.useBankFeedOnly('house', '--yes');
  assert.match((await told(b)).notes[0], /^Using the live bank feed for (?!spending ).+ from \d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2}\. .+ Say “undo” to reverse this choice\.$/);
  await b.useBankFeedOnly('house', '--undo');
  assert.deepEqual(await told(b), { notes: [], n: b.rows('house').length });
});
