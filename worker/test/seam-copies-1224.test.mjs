// An old file ends where the live bank feed begins. A payment of those days can
// stand in both lists, with the payee written in another way. It counted twice in
// the monthly average, the money query and the overview. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';

const now = () => Date.parse('2026-12-20T18:00:00Z');
const plus = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const SEAM = '2026-09-02', FROM = '2026-08-01', THROUGH = '2026-10-31';

/** One account: a file through August, a bank feed from SEAM on, and the rows of the days they share. */
function book(t, { file = [], bank = [], provider = 'simplefin', linked = true, checked = false, fileDays = 40 } = {}) {
  const f = fixture(t);
  f.account('home-file', { mode: 'manual', mask: '1111', entity: 'household' });
  f.account('home-bank', { mode: 'live', mask: '1111', entity: 'household' });
  let n = 0;
  const put = (live, [day, cents, payee, memo = payee, direction = 'outflow']) => {
    const uid = (live ? 'b' : 'f') + n++;
    f.row(uid, live ? 'home-bank' : 'home-file', cents, { day, direction, payee, memo });
    f.run(live ? "UPDATE fin_transactions SET provenance='feed',source_feed=?,source_provider=?,external_id=txn_uid WHERE txn_uid=?"
      : "UPDATE fin_transactions SET provenance='extracted',source_doc_uid='old-file' WHERE txn_uid=?", ...(live ? [checked ? 'bank-feed:x' : 'made-up-bank', provider] : []), uid);
  };
  for (let i = 0; i < fileDays; i++) put(false, [plus('2026-07-20', i), 2000 + 13 * i, 'Shop ' + i, 'POS PURCHASE SHOP ' + i]);
  for (let i = 0; i < 90; i++) put(true, [plus(SEAM, i), 9000 + 17 * i, 'Store ' + i]);
  for (const row of file) put(false, row);
  for (const row of bank) put(true, row);
  f.coverage('home-bank', SEAM, '2026-12-19');
  if (linked) f.link('home-file', 'home-bank');
  if (checked) {
    f.run("INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at) VALUES ('x','c3ludGhldGljIHN0b3JhZ2UgYnl0ZXM=','c3ludGhldGljIGl2','production','connected','2026-09-02T00:00:00Z')");
    f.run("INSERT INTO bank_balance_checks(tenant_id,item_ref,account_ref,provider,checked_at,currency,account_slug,identity_json,state) VALUES ('primary','x','sfa_x','simplefin','2026-12-20T00:00:00Z','USD','home-bank','{}','gap')");
  }
  return f;
}

/** Every door that adds up money: they must all use the same rows. */
async function doors(f) {
  const rows = (await queryMoney(f.env, { sql: 'SELECT txn_uid,direction,amount_minor FROM txn', from: FROM, through: THROUGH, max_rows: 1000 }, { now })).rows;
  const average = await queryMoney(f.env, { sql: `SELECT sum(expense_minor) AS cents,sum(expense_minor)/3 AS a_month FROM txn WHERE posted_on BETWEEN '${FROM}' AND '${THROUGH}'` }, { now });
  const summary = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: FROM, period_to: THROUGH }, { now });
  const months = overview => overview.months.filter(row => row.month >= '2026-08' && row.month <= '2026-10').flatMap(row => row.totals);
  const small = await overviewMoney(f.env, { now }), large = await overviewMoney(f.env, { now, maxScanRows: 1 });
  const ledger = await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from: FROM, to: THROUGH });
  const add = (list, field) => list.reduce((sum, row) => sum + Number(row[field] ?? 0), 0);
  const out = list => add(list.filter(row => row.direction === 'outflow'), 'amount_minor');
  return { rows: rows.length, cents: average.rows[0].cents, a_month: average.rows[0].a_month,
    same: { rows: [ledger.length, add(months(small), 'row_count'), add(months(large), 'row_count')],
      cents: [out(rows), out(ledger), summary.rows[0].cents, add(months(small), 'money_out_minor'), add(months(large), 'money_out_minor')] },
    said: [average.feed_replacement_notes, average.confidence?.reasons, small.coverage_text].flat().filter(Boolean).join('\n') };
}
const agree = found => {
  assert.deepEqual(found.same.rows, found.same.rows.map(() => found.rows), 'every door has the same rows');
  assert.deepEqual(found.same.cents, found.same.cents.map(() => found.cents), 'every door has the same total');
};

const TWICE = [
  [[SEAM, 4500, 'NORTH ELECTRIC CO', 'ACH DEBIT NORTH ELECTRIC CO 0042'], [SEAM, 4500, 'North Electric']],
  [[SEAM, 12000, 'ZELLE PAYMENT TO MARIA LOPEZ CONF# 7QX2', 'ZELLE PAYMENT TO MARIA LOPEZ CONF# 7QX2'], [SEAM, 12000, 'Maria Lopez', 'Zelle']],
];
const lists = pairs => ({ file: pairs.map(pair => pair[0]), bank: pairs.map(pair => pair[1]) });

test('a payment on the day where the file ends and the feed begins counts once, in every door', async t => {
  const alone = await doors(book(t, { bank: lists(TWICE).bank }));
  agree(alone);
  for (const options of [{}, { provider: 'plaid' }, { checked: true }]) {
    const found = await doors(book(t, { ...lists(TWICE), ...options }));
    assert.equal(found.rows, alone.rows, JSON.stringify(options));
    assert.equal(found.cents, alone.cents);
    assert.equal(found.a_month, alone.a_month);
    agree(found);
    if (!options.checked) assert.match(found.said, /2 older copies left out for these dates \(\$165\.00 going out\)\. Your old file for .+ and your bank link both have these payments, so each one counts once\./);
  }
});

test('money that comes in on that day counts once too, and the name may stand in the text of the bank', async t => {
  const pairs = [[[SEAM, 250000, 'NORTHWEST ELECTRIC PAYROLL', 'NORTHWEST ELECTRIC PAYROLL', 'inflow'], [SEAM, 250000, 'Northwest Electric', 'PAYROLL', 'inflow']],
    [[plus(SEAM, 1), 6400, "MARTIN'S GARDEN #0465", "CHECKCARD 0902 MARTIN'S GARDEN #0465"], [plus(SEAM, 1), 6400, 'Martins Garden']],
    [[plus(SEAM, 3), 7700, 'COASTLINE CABLE', 'COASTLINE CABLE'], [plus(SEAM, 3), 7700, 'Coastal TV', 'COASTLINE CABLE 800-555-0100']]];
  const found = await doors(book(t, lists(pairs)));
  const alone = await doors(book(t, { bank: lists(pairs).bank }));
  assert.equal(found.rows, alone.rows);
  assert.equal(found.cents, alone.cents);
  agree(found);
});

// A real second payment is never hidden. It is counted, and the doubt is said.
const kept = {
  'another payee': [[[SEAM, 4500, 'Corner Bakery'], [SEAM, 4500, 'Harbor Gym']]],
  'another payee with one word the same': [[[SEAM, 4500, 'HARBOR ROOFING PHOENIX AZ'], [SEAM, 4500, 'Harbor Cafe', 'HARBOR CAFE PHOENIX AZ']]],
  'only words for how the money moved': [[[SEAM, 4500, 'ONLINE BANKING TRANSFER 4411'], [SEAM, 4500, 'Zelle payment', 'ZELLE TO MARIA LOPEZ']]],
  'no name at all': [[[SEAM, 4500, null, null], [SEAM, 4500, null, null]]],
  'more words around the name': [[[SEAM, 4500, 'PAPER SUPPLY CO REFUND DESK 7865775'], [SEAM, 4500, 'Paper Supply Co']]],
  'another number in the name': [[[SEAM, 4500, 'ACH DEBIT RENT LOT 8'], [SEAM, 4500, 'Rent Lot 9']]],
  'another confirmation number': [[[SEAM, 4500, 'ZELLE PAYMENT TO MARIA LOPEZ CONF# 7QX2'], [SEAM, 4500, 'Maria Lopez', 'Zelle payment to Maria Lopez Conf# 9AB4']]],
  'other initials': [[[SEAM, 4500, 'JT PLUMBING'], [SEAM, 4500, 'JR Plumbing']]],
  'a name that is cut off': [[[SEAM, 4500, 'MARIA MARTIN'], [SEAM, 4500, 'Maria Martinez']]],
  'another day': [[[SEAM, 4500, 'ZELLE PAYMENT TO MARIA LOPEZ'], [plus(SEAM, 1), 4500, 'Maria Lopez']]],
};
for (const [label, pairs] of Object.entries(kept)) test('both payments stay counted and are shown as a possible double: ' + label, async t => {
  const found = await doors(book(t, lists(pairs)));
  const alone = await doors(book(t, { bank: lists(pairs).bank }));
  assert.equal(found.rows, alone.rows + 1);
  assert.equal(found.cents, alone.cents + 4500);
  agree(found);
  assert.match(found.said, /\$45\.00[^\n]*(?:may repeat|twice|double)/i);
  assert.doesNotMatch(found.said, /older cop(?:y|ies) left out/);
});

test('a second equal payment within the same week leaves both lists as they are', async t => {
  const pair = [[SEAM, 4500, 'ZELLE PAYMENT TO MARIA LOPEZ'], [SEAM, 4500, 'Maria Lopez']];
  const found = await doors(book(t, { file: [pair[0]], bank: [pair[1], [plus(SEAM, 2), 4500, 'Maria Lopez']] }));
  assert.equal(found.rows, 88 + 3);
  agree(found);
});

test('a file that goes on beside the feed for longer keeps the rule for whole lists', async t => {
  const file = [[SEAM, 4500, 'ZELLE PAYMENT TO MARIA LOPEZ'], [plus(SEAM, 9), 3100, 'Cash at the market']];
  const found = await doors(book(t, { file, bank: [[SEAM, 4500, 'Maria Lopez']] }));
  assert.equal(found.rows, 88 + 3);
  agree(found);
  assert.match(found.said, /\$45\.00/);
});

test('accounts that the owner has not approved as one are never merged', async t => {
  const found = await doors(book(t, { ...lists(TWICE), linked: false }));
  assert.equal(found.rows, 88 + 4);
  agree(found);
});

test('the real D1 engine accepts the rule and gives the same totals', async t => {
  const f = book(t, { file: [...lists(TWICE).file, [SEAM, 9900, 'a "quoted" name, 50% \ off']], bank: [...lists(TWICE).bank, [SEAM, 9900, 'Harbor Gym']] });
  const here = await doors(f);
  assert.equal(here.rows, 90 + 2);
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { queryMoney } from './worker/src/lib/money-query.js';
    import { overviewMoney } from './worker/src/lib/money-overview.js';
    import { readEffectiveAccounts, readEffectiveTransactions } from './worker/src/lib/ledger-reader.js';
    export default { async test(_, env) {
      const now = () => ${now()}; Date.now = now; await seedDatabase(env);
      const prepare = env.DB.prepare.bind(env.DB); let largest = 0;
      env.DB.prepare = sql => { largest = Math.max(largest, new TextEncoder().encode(sql).length); return prepare(sql); };
      const spent = await queryMoney(env, { sql: "SELECT count(*) AS n,sum(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '${FROM}' AND '${THROUGH}'" }, { now });
      assert.deepEqual(spent.rows, [{ n: ${here.rows}, cents: ${here.cents} }]);
      const ledger = await readEffectiveTransactions(env, await readEffectiveAccounts(env), { from: '${FROM}', to: '${THROUGH}' });
      assert.equal(ledger.length, ${here.rows});
      for (const options of [{ now }, { now, maxScanRows: 1 }]) {
        const months = (await overviewMoney(env, options)).months.filter(row => row.month >= '2026-08' && row.month <= '2026-10').flatMap(row => row.totals);
        assert.equal(months.reduce((sum, row) => sum + row.row_count, 0), ${here.rows});
      }
      console.log('largest statement ' + largest + ' bytes');
      assert.ok(largest < 100000);
    } };`, { STORAGE: 'd1' });
  t.diagnostic(run.output);
  assert.equal(run.status, 0, run.output);
});
