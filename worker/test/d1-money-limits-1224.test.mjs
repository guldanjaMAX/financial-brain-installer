import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

// Claude writes this SQL. D1 refuses some of it that Node's SQLite answers. The
// reply must name the limit, and the form it advises must give the same rows on
// workerd's own D1 as Node gives for the refused one.
const STAMP = '2026-12-05T19:00:00Z';
const LONG = 'Synthetic Harbor Boat Storage And Marine Repair Of Example Lake';
const groups = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
const period = "posted_on BETWEEN '2026-01-01' AND '2026-11-30'";
const months = Array.from({ length: 11 }, (_, i) => String(i + 1).padStart(2, '0'));
const selects = months.map(m => `SELECT '2026-${m}' AS month,COUNT(*) AS n,SUM(amount_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-${m}-01' AND '2026-${m}-31'`);
const words = Array.from({ length: 60 }, (_, i) => `payee LIKE '%shop ${String(i).padStart(2, '0')}%' OR description LIKE '%shop ${String(i).padStart(2, '0')}%'`);
const measure = (m, d) => `COALESCE(SUM(CASE WHEN posted_on LIKE '2026-${m}-${d}%' THEN amount_minor END),0)`;
const tens = ['0', '1', '2', '3'];
const total = where => `SELECT COUNT(*) AS n,SUM(amount_minor) AS cents FROM txn WHERE ${period} AND (${where})`;
// Nine columns for each of eleven months: one more than a query here returns.
const wide = months.flatMap(m => [...tens, ...tens, ...tens].slice(0, 9).map((d, i) => `${measure(m, d)} AS m${m}_${i}`));
const cases = [
  ['too_many_selects', /at most 5 SELECTs/, selects.join(' UNION ALL ') + ' ORDER BY month DESC',
    groups(selects, 5).map(g => `SELECT * FROM (${g.join(' UNION ALL ')})`).join(' UNION ALL ') + ' ORDER BY month DESC'],
  ['too_deep', /Put brackets around groups of 25/, total(words.join(' OR ')), total(groups(words, 12).map(g => `(${g.join(' OR ')})`).join(' OR '))],
  ['too_many_columns', /at most 98 columns/, `SELECT ${wide.join(',')} FROM txn WHERE ${period}`,
    `SELECT substr(posted_on,6,2) AS month,${tens.map((d, i) => `COALESCE(SUM(CASE WHEN substr(posted_on,9,1)='${d}' THEN amount_minor END),0) AS d${i}`).join(',')} FROM txn WHERE ${period} GROUP BY 1 ORDER BY 1`],
  ['pattern_too_long', /at most 50 bytes/, `SELECT txn_uid,amount_minor,payee,description FROM txn WHERE ${period} AND payee LIKE '%${LONG}%' ORDER BY txn_uid`,
    `SELECT txn_uid,amount_minor,payee,description FROM txn WHERE ${period} AND instr(lower(payee),'${LONG.toLowerCase()}')>0 ORDER BY txn_uid`],
];

function seed(f) {
  f.account('first'); f.account('second'); f.coverage('first', '2026-01-01', '2026-11-30'); f.coverage('second', '2026-01-01', '2026-11-30');
  for (let i = 0; i < 160; i++) {
    const month = months[i % 11], day = String(1 + i % 28).padStart(2, '0');
    // Every fifth payment is saved twice on one day (a tie), every seventh has
    // no payee, every ninth no description, and some carry the long name.
    for (let copy = 0; copy < (i % 5 ? 1 : 2); copy++) {
      const id = `p${i}-${copy}`;
      f.row(id, i % 3 ? 'first' : 'second', `2026-${month}-${day}`, 1000 + (i % 40) * 33, i % 4 ? 'outflow' : 'inflow',
        { description: i % 9 ? `Shop ${String((i * 7) % 90).padStart(2, '0')} purchase` : null });
      f.run('UPDATE fin_transactions SET payee=? WHERE txn_uid=?', i % 7 ? i % 11 ? `SHOP ${String(i % 80).padStart(2, '0')}` : `Payment to ${LONG} LLC` : null, id);
    }
  }
}

test('a money question that D1 refuses is told the limit, and the advised form gives the same rows', async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(STAMP));
  seed(f);
  const expected = [];
  for (const [, , refused] of cases) expected.push(JSON.parse(JSON.stringify((await queryMoney(f.env, { sql: refused })).rows)));
  const run = nativeD1Fixture(t, f.db, `
    import { handleMoneyQuery } from './worker/src/lib/money-query.js';
    export default { async test(_, env) {
      Date.now = () => Date.parse('${STAMP}');
      await seedDatabase(env);
      const ask = async sql => {
        const response = await handleMoneyQuery(env, new Request('https://brain.invalid/api/admin/brain/money-query',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql }) }));
        const { code, reason, error, rows } = await response.json();
        return { status: response.status, code, reason, error, rows };
      };
      const done = [];
      for (const [, , refused, advised] of ${JSON.stringify(cases.map(([reason, , ...sql]) => [reason, null, ...sql]))}) done.push([await ask(refused), await ask(advised)]);
      console.log('DONE' + JSON.stringify(done) + 'END');
    } };`, { STORAGE: 'd1', BRAIN_TIMEZONE: 'America/Los_Angeles', BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'production' });
  assert.equal(run.status, 0, run.output.slice(-1500));
  const native = JSON.parse(/DONE(\[.*\])END/s.exec(run.output)[1]);
  cases.forEach(([reason, sentence], i) => {
    const [refused, advised] = native[i];
    assert.deepEqual([refused.status, refused.code, refused.reason], [400, 'MONEY_QUERY_INVALID', reason]);
    assert.match(refused.error, sentence);
    assert.equal(advised.status, 200, `${reason}: ${advised.error}`);
    if (reason !== 'too_many_columns') return assert.deepEqual(advised.rows, expected[i], reason);
    // One row per month holds the same cents as the wide row's columns.
    const row = expected[i][0];
    assert.equal(Object.keys(row).length, 99);
    for (const line of advised.rows) tens.forEach((_, d) => assert.equal(line['d' + d], row[`m${line.month}_${d}`], `${line.month} ${d}`));
    assert.equal(advised.rows.length, 11);
  });
  assert.equal(expected[0].length, 11);
  assert.ok(expected[0].every(row => row.n > 10) && expected[1][0].n > 60 && expected[3].length > 10, 'every question found rows');
});
