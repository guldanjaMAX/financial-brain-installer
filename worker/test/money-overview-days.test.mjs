// A chat names the days of a question in one of two ways: from and through, or
// period_from and period_to. Both must work in the money overview and in every
// form of the money query, on the computer and on the phone, on the first call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW, TZ } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { MONEY_TOOLS } from '../src/lib/money-query-contract.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';

const NAMES = ['from', 'through', 'to', 'period_from', 'period_to'];
const short = (from, through) => ({ from, through }), long = (period_from, period_to) => ({ period_from, period_to });
const both = [short, long, (from, to) => ({ from, to }), (from, to) => ({ from, period_to: to }), (from, to) => ({ ...short(from, to), ...long(from, to) })];
const cents = month => month.totals.map(({ currency, money_in_minor, money_out_minor, income_minor, expense_minor, row_count }) =>
  [currency, money_in_minor, money_out_minor, income_minor, expense_minor, row_count]);

function fixture(t) {
  const f = book(t);
  t.mock.method(Date, 'now', () => NOW);
  f.account('cash'); f.coverage('cash');
  f.row('cash', 3107, { memo: 'Office supplies', day: '2026-10-10' });
  f.row('cash', 1203, { memo: 'Printer paper', day: '2026-10-25' });
  f.row('cash', 8511, { memo: 'Desk repair', day: '2026-09-30' });
  f.row('cash', 250019, { memo: 'Customer payment', direction: 'inflow', day: '2026-10-12' });
  f.row('cash', 777, { memo: 'Stamps', day: '2025-06-03' });
  return f;
}

for (const [where, call] of SURFACES) test(`${where}: the overview shows the asked days with either pair of date names`, async t => {
  const f = fixture(t);
  const whole = (await call(f.env, 'brain_money_overview')).payload;
  assert.equal(whole.months.length, 12, 'without dates it is still the last twelve months');
  assert.deepEqual(whole.window, { from: '2025-12-01', to: '2026-11-14', current_month_partial: true });
  for (const dates of both) {
    const { payload } = await call(f.env, 'brain_money_overview', dates('2026-10-01', '2026-10-31'));
    assert.deepEqual(payload.window, { from: '2026-10-01', to: '2026-10-31', current_month_partial: false });
    assert.deepEqual(payload.months.map(month => month.month), ['2026-10']);
    assert.deepEqual(payload.months[0], whole.months.find(month => month.month === '2026-10'), 'the same month says the same cents');
    assert.deepEqual(cents(payload.months[0]), [['USD', 250019, 4310, 250019, 4310, 3]]);
    assert.equal(payload.today, '2026-11-14');
    assert.deepEqual(payload.accounts.map(account => account.account_slug), ['cash']);
    const { payload: spent } = await call(f.env, 'brain_money_query', { preset: 'summary', measure: 'spent', ...dates('2026-10-01', '2026-10-31') });
    assert.equal(spent.rows[0].cents, payload.months[0].totals[0].expense_minor, 'the query tool agrees to the cent');
  }
});

test('part of a month says which days it counts, and other months stay whole', async t => {
  const f = fixture(t);
  const read = await overviewMoney(f.env, { now: () => NOW, days: long('2026-09-15', '2026-10-20') });
  assert.deepEqual(read.months.map(({ month, from, through }) => [month, from, through]),
    [['2026-09', '2026-09-15', '2026-09-30'], ['2026-10', '2026-10-01', '2026-10-20']]);
  assert.deepEqual(read.months.map(cents), [[['USD', 0, 8511, 0, 8511, 1]], [['USD', 250019, 3107, 250019, 3107, 2]]]);
  assert.deepEqual(Object.keys((await overviewMoney(f.env, { now: () => NOW, days: long('2026-09-15', '2026-10-20'), forChat: true })).in_dollars.months),
    ['2026-09 (2026-09-15 through 2026-09-30)', '2026-10 (2026-10-01 through 2026-10-20)']);
  assert.match(read.coverage_text, /Monthly window: 2026-09-15 through 2026-10-20\./);
  assert.doesNotMatch(read.coverage_text, /current month through today/);
});

test('a start day alone runs through today, and an end day alone closes twelve months', async t => {
  const f = fixture(t);
  const open = await overviewMoney(f.env, { now: () => NOW, days: { from: '2026-10-01' } });
  assert.deepEqual(open.window, { from: '2026-10-01', to: '2026-11-14', current_month_partial: true });
  const closed = await overviewMoney(f.env, { now: () => NOW, days: { period_to: '2026-06-30' } });
  assert.deepEqual([closed.window.from, closed.window.to, closed.months.length], ['2025-07-01', '2026-06-30', 12]);
});

for (const [where, call] of SURFACES) test(`${where}: nothing asked is left out without saying so`, async t => {
  const f = fixture(t);
  const { payload: far } = await call(f.env, 'brain_money_overview', short('2025-01-01', '2026-10-31'));
  assert.deepEqual([far.window.from, far.window.to, far.months.length], ['2025-11-01', '2026-10-31', 12]);
  assert.deepEqual(far.not_shown, ['Only the newest twelve months are listed. January 2025 through October 2025 is left out. Ask for those days on their own.']);
  const { payload: older } = await call(f.env, 'brain_money_overview', short('2025-01-01', '2025-10-31'));
  assert.deepEqual(cents(older.months.find(month => month.month === '2025-06')), [['USD', 0, 777, 0, 777, 1]], 'the rest is one more call away');
  const { payload: ahead } = await call(f.env, 'brain_money_overview', long('2026-11-01', '2026-11-30'));
  assert.deepEqual(ahead.window, { from: '2026-11-01', to: '2026-11-14', current_month_partial: true });
  assert.deepEqual(ahead.not_shown, ['The amounts run through today. The days after November 14 are still to come.']);
});

for (const [where, call] of SURFACES) test(`${where}: dates that cannot be used say what to fix, before any money is read`, async t => {
  const f = fixture(t), reads = t.mock.method(f.env.DB, 'prepare');
  for (const [dates, reason, why] of [
    [{ from: '2026-10-01', through: '2026-10-31', period_to: '2026-10-15' }, 'date_conflict', /^The dates do not match\. I could not tell which days to use\.$/],
    [short('2026-10-31', '2026-10-01'), 'date_unclear', /^I could not read these dates\.$/],
    [long('2026-02-30', '2026-03-31'), 'date_unclear', /^I could not read these dates\.$/],
    [short('2026-12-01', '2026-12-31'), 'date_ahead', /^These days are still to come\. Today is November 14\.$/],
  ]) {
    const { payload } = await call(f.env, 'brain_money_overview', dates);
    assert.equal(payload.reason, reason);
    assert.match(payload.error, why);
    assert.equal(payload.answer.split('\n').length, 5);
    assert.equal(payload.answer.split('\n')[0], payload.error);
    assert.equal(payload.months, null);
    assert.equal(payload.confidence.percent, 0);
  }
  assert.equal(reads.mock.callCount(), 0);
});

for (const [where, call] of SURFACES) test(`${where}: the lists for one year take either pair of dates inside that year`, async t => {
  const f = fixture(t);
  f.row('cash', 45001, { memo: 'IRS USATAXPYMT', day: '2026-04-15' });
  for (const preset of ['year_coverage', 'tax_payments']) {
    const year = (await call(f.env, 'brain_money_query', { preset, year: 2026 })).payload;
    for (const dates of both) {
      const { payload } = await call(f.env, 'brain_money_query', { preset, ...dates('2026-01-01', '2026-12-31') });
      assert.deepEqual({ ...payload, ms: 0 }, { ...year, ms: 0 }, preset + ' reads the same year');
    }
    const { payload: part } = await call(f.env, 'brain_money_query', { preset, ...short('2026-04-01', '2026-04-30') });
    assert.equal(part.year, 2026);
    assert.deepEqual(part.rows, year.rows);
    assert.deepEqual(part.asked_period, { from: '2026-04-01', to: '2026-04-30' });
    assert.ok(part.note.startsWith('This covers all of 2026. You asked for April, so look only at those days.'), part.note);
    assert.equal(part.note.includes('The totals are for the whole year.'), preset === 'tax_payments');
    if (year.note) assert.ok(part.note.endsWith(year.note), 'the earlier note stays');
    for (const [dates, period] of [[{ from: '2026-04-01' }, { from: '2026-04-01', to: '2026-11-14' }], [{ period_to: '2026-04-30' }, { from: '2026-01-01', to: '2026-04-30' }]]) {
      const { payload } = await call(f.env, 'brain_money_query', { preset, ...dates });
      assert.deepEqual([payload.year, payload.asked_period], [2026, period], 'one day alone still names a whole period');
    }
    const { payload: two } = await call(f.env, 'brain_money_query', { preset, ...long('2025-06-01', '2026-06-30') });
    assert.equal(two.reason, 'one_year');
    assert.equal(two.error, 'This covers one calendar year at a time.');
    assert.equal(two.next_step, 'Ask for 2025 and for 2026 on their own.');
    assert.equal(two.rows, null);
    const { payload: other } = await call(f.env, 'brain_money_query', { preset, year: 2025, ...short('2026-01-01', '2026-12-31') });
    assert.equal(other.reason, 'date_conflict');
  }
});

test('both tool lists offer the same date names, and anything else is still refused', async t => {
  const f = fixture(t);
  const [query, overview] = ['brain_money_query', 'brain_money_overview'].map(name => MONEY_TOOLS.find(tool => tool.name === name));
  assert.deepEqual(Object.keys(overview.inputSchema.properties), NAMES);
  assert.equal(overview.inputSchema.additionalProperties, false);
  assert.equal(overview.inputSchema.required, undefined, 'dates stay optional');
  for (const preset of ['year_coverage', 'tax_payments', 'summary', 'balances', 'find_payment']) {
    const form = query.inputSchema.oneOf.find(option => option.properties.preset?.const === preset);
    for (const name of NAMES) assert.ok(name in form.properties, preset + ' ' + name);
  }
  const url = new URL('https://fixture.invalid/mcp');
  const refused = await (await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'brain_money_overview', arguments: { from: '2026-10-01', sql: 'SELECT 1' } } }) }), url, { grant: { profile: 'librarian' } })).json();
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /MONEY_OVERVIEW_INVALID/);
});

test('a computer updated before its Brain still gets the overview', async t => {
  const f = fixture(t), harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url)), sent = [];
  const older = async (path, { body }) => {
    sent.push(body);
    if (Object.keys(body).length) throw new result.McpToolError('MCP_HTTP_ERROR', 'HTTP 400.');
    return overviewMoney(f.env, { now: () => NOW, forChat: true });
  };
  const written = [];
  const { result } = harness({ PROFILE: 'owner-assistant', call: older, localAsOf: () => ({ local_time: null, time_zone: TZ }),
    process: { stdout: { write: line => written.push(line) } } }, '({handle, McpToolError})');
  await result.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_overview', arguments: short('2026-10-01', '2026-10-31') } });
  const payload = JSON.parse(JSON.parse(written.at(-1)).result.content[0].text);
  assert.equal(JSON.stringify(sent), JSON.stringify([short('2026-10-01', '2026-10-31'), {}]));
  assert.equal(payload.months.length, 12);
  assert.equal(payload.window.from, '2025-12-01', 'the window says which days it shows');
});

test('a chosen period counts toward what a limited connection may read', async t => {
  const f = fixture(t);
  f.run("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES (1,'fixture','0.0.0-test',75,'2026-10-31T12:00:00Z')");
  const prepare = f.env.DB.prepare;
  f.env.DB.prepare = sql => { const statement = prepare(sql); return { ...statement, bind: (...values) => { const bound = statement.bind(...values);
    return { ...bound, run: async () => ({ success: true, meta: { changes: Number((await bound.run()).changes) } }) }; } }; };
  const url = new URL('https://fixture.invalid/mcp');
  const grant = { profile: 'librarian', grantId: 'fixture-grant', epoch: 1,
    dataBoundary: { sources: ['permitted'], categories: ['finance'], accounts: [{ tenant_id: 'primary', account_slug: 'cash' }] } };
  const read = args => handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'brain_money_overview', arguments: args } }) }), url, { grant }).then(response => response.json());
  const used = () => f.db.prepare('SELECT used_chars FROM connector_disclosure_usage').get()?.used_chars ?? 0;
  await read({});
  assert.equal(used(), 0, 'the fixed overview stays free');
  await read(short('2026-10-10', '2026-10-10'));
  assert.ok(used() > 1000, 'one chosen day is not');
});

test('the money query keeps both pairs for totals, balances, bills and SQL', async t => {
  const f = fixture(t);
  const sql = "SELECT currency,SUM(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31' GROUP BY currency";
  for (const [ask, figure] of [[{ preset: 'summary', measure: 'spent' }, r => r.rows[0].cents], [{ sql }, r => r.rows[0].cents]])
    for (const dates of both) assert.equal(figure(await queryMoney(f.env, { ...ask, ...dates('2026-10-01', '2026-10-31') })), 4310);
  for (const ask of [{ preset: 'balances' }, { preset: 'find_payment', amount: '31.07' }])
    assert.deepEqual(await queryMoney(f.env, { ...ask, ...short('2026-10-01', '2026-10-31') }), await queryMoney(f.env, { ...ask, ...long('2026-10-01', '2026-10-31') }));
});
