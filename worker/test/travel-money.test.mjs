import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { queryMoney } from '../src/lib/money-query.js';

const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
const instant = Date.parse('2027-02-01T02:00:00Z');
const zone = 'America/Phoenix', summary = { preset:'summary', period:'this_month', measure:'deposits' };
const bounds = "posted_on BETWEEN '2027-01-01T07:00:00Z' AND '2027-02-01T06:59:59Z'";
const sql = 'SELECT SUM(amount_minor) AS cents FROM txn WHERE ' + bounds;
function book(t) {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => instant);
  f.env.BRAIN_TIMEZONE = zone;
  f.account('checking');
  f.row('early', 'checking', '2027-01-01', 500);
  f.row('late', 'checking', '2027-01-31', 1100);
  f.row('next', 'checking', '2027-02-01', 9000);
  const sent = [];
  const { result: run } = harness({
    PROFILE: 'owner-assistant',
    process: { env: { BRAIN_URL: 'https://travel.invalid', BRAIN_MANIFEST: '/fixture/manifest.json' } },
    readFileSync: () => JSON.stringify({ client: { timezone: zone } }),
    localAsOf: () => ({ time_zone: 'Asia/Tokyo', local_time: '2027-02-01T11:00:00.000+09:00' }),
    call: async (path, { body }) => {
      assert.equal(path, '/api/admin/brain/money-query');
      const wire = JSON.parse(JSON.stringify(body));
      sent.push(wire);
      return queryMoney(f.env, wire, { now: () => instant });
    },
  }, 'runTool');
  const phone = async (name, args = {}) => {
    const url = new URL('https://travel.invalid/mcp');
    const response = await handleMcp(f.env, new Request(url, { method: 'POST',
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
    url, { grant: { profile: 'librarian' } });
    const { result } = await response.json();
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  return { run, phone, sent, f };
}

test('phone overview and summary use January in Phoenix while UTC and Tokyo are in February', async t => {
  const { phone } = book(t);
  const overview = await phone('brain_money_overview');
  assert.equal(overview.today, '2027-01-31');
  assert.equal(overview.months.at(-1).totals[0].money_in_minor, 1600);
  const result = await phone('brain_money_query', summary);
  assert.equal(result.rows[0].cents, 1600);
  assert.equal(result.as_of.local_date, overview.today);
  assert.equal(result.period.to, overview.today);
});

test('the desktop preserves the date on the Worker summary', async t => {
  const { run, sent } = book(t);
  const result = await run('brain_money_query', summary);
  assert.equal(sent.length, 1);
  assert.equal(result.rows[0].cents, 1600);
  assert.equal(result.period.to, '2027-01-31');
  assert.equal(result.as_of.time_zone, zone);
  assert.equal(result.as_of.local_date, result.period.to);
});

test('desktop timestamp bounds use the Brain posting calendar', async t => {
  const { run, sent } = book(t);
  const result = await run('brain_money_query', { sql });
  assert.equal(sent.length, 1);
  assert.equal(result.rows[0].cents, 1600);
  assert.equal(result.as_of.time_zone, zone);
  assert.ok(result.confidence.caveats.some(c => c.code === 'period_adjusted'));
  assert.ok(result.confidence.percent < 90);
});

test('the guide names the configured day when the computer travels', async t => {
  const { run } = book(t);
  assert.match(await run('brain_money_guide', {}), /Today is 2027-01-31 in America\/Phoenix/);
});

test('an explicit posting zone survives and literal calendar days do not shift', async t => {
  const { run, sent } = book(t);
  const east = await run('brain_money_query', { sql, time_zone: 'Asia/Tokyo' });
  assert.equal(sent[0].time_zone, 'Asia/Tokyo');
  assert.equal(east.rows[0].cents, 10600);
  assert.equal(east.as_of.local_date, '2027-02-01');
  const literal = await run('brain_money_query', {
    sql: "SELECT SUM(amount_minor) AS cents FROM txn WHERE posted_on BETWEEN '2027-01-01' AND '2027-01-31'",
  });
  assert.equal(literal.rows[0].cents, 1600);
  assert.equal(literal.as_of.local_date, '2027-01-31');
});

test('the phone switches at midnight east of UTC and keeps January separate', async t => {
  const { f, phone } = book(t);
  f.env.BRAIN_TIMEZONE = 'Asia/Tokyo';
  const current = await phone('brain_money_query', summary);
  const previous = await phone('brain_money_query', { ...summary, period:'last_month' });
  assert.equal(current.period.from, '2027-02-01');
  assert.equal(current.rows[0].cents, 9000);
  assert.equal(previous.period.to, '2027-01-31');
  assert.equal(previous.rows[0].cents, 1600);
});
