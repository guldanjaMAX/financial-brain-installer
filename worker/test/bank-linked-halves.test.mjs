// The owner said that the file and the live account are one account. The list of months still showed two of
// them, with January to July empty, and a total asked by the account's name left those months out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBook, FIRST_DAY, LIVE_FROM, older, TODAY } from './helpers/bank-months-fixture.mjs';

const YEAR = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
async function filled(t) {
  const b = await createBook(t);
  await b.importQfx(older(b.rows('house')), 'home');
  const [file] = b.files();
  assert.equal((await b.link(file, 'house')).complete, true);
  return { b, file };
}
const byName = async b => ({ ...(await b.ask("SELECT COUNT(*) AS n,SUM(amount_minor) AS minor FROM txn WHERE account_label='House Checking'")).rows[0] });
const total = rows => ({ n: rows.length, minor: rows.reduce((all, row) => all + Math.abs(row.minor), 0) });

test('the linked file and the live account are one line with every month', async t => {
  const { b } = await filled(t), year = await b.yearCoverage();
  assert.deepEqual(year.map(row => row.label).sort(), ['House Checking', 'Store Checking 2']);
  const house = year.find(row => row.label === 'House Checking');
  assert.deepEqual(house.holes, []);
  assert.deepEqual(house.months.map(month => month.row_count),
    YEAR.map((_, i) => b.rows('house').filter(row => Number(row.day.slice(5, 7)) === i + 1).length));
  assert.deepEqual([house.account_slug, house.connected, house.first_row, house.last_row], [b.slug('house'), true, FIRST_DAY, TODAY]);
});

test('an account without a file keeps its empty months', async t => {
  const { b } = await filled(t);
  assert.deepEqual((await b.yearCoverage()).find(row => row.label === 'Store Checking 2').holes, YEAR.slice(0, 7));
});

test('a total asked by the name of the account has both halves', async t => {
  const { b } = await filled(t);
  assert.deepEqual(await byName(b), total(b.rows('house')));
});

test('without the link they stay two accounts', async t => {
  const { b, file } = await filled(t);
  await b.link(file, 'house', '--unlink');
  const year = await b.yearCoverage();
  assert.equal(year.length, 3);
  assert.deepEqual(year.find(row => row.account_slug === b.slug('house')).holes, YEAR.slice(0, 7));
  assert.deepEqual(year.find(row => row.account_slug === file).holes, YEAR.slice(8));
  assert.deepEqual(await byName(b), total(b.rows('house').filter(row => row.day >= LIVE_FROM)));
});
