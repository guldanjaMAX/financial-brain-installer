import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { handleMoneyQuery, queryMoney } from '../src/lib/money-query.js';
import { normalisePlaidTransaction } from '../src/lib/plaid-protocol.js';
import { moneyGuideFor, MONEY_TOOLS } from '../src/lib/money-query-contract.js';
import { fitLines, shortenUncertainAmounts } from '../src/lib/money-reply-fit.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';

const instant = '2026-01-01T02:00:00Z', from = '2025-12-01', to = '2025-12-31';
const zone = 'America/Los_Angeles';
const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
const summaryArgs = { preset: 'summary', measure: 'received', period: 'this_month' };

function fixture(t, count, gaps = false) {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(instant));
  f.run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('shop','Fixture shop','business','owner_stated','confirmed',?)`, instant);
  function posting(slug, transactionId, amount, currency, { day = to, name, payee, category, pending = false }) {
    const row = normalisePlaidTransaction({ account_id: 'synthetic', transaction_id: transactionId, date: day,
      amount, iso_currency_code: currency, name, pending });
    f.row(row.providerTransactionId, slug, row.date, Math.round(Math.abs(Number(row.amount)) * 100),
      amount < 0 ? 'inflow' : 'outflow', { description: row.name, currency, pending: row.pending });
    f.run(`UPDATE fin_transactions SET payee=?, category=?, category_basis_state=?, source_provider='plaid',
      source_feed=?,external_id=? WHERE txn_uid=?`, payee ?? null, category ?? null, category ? 'confirmed' : null,
    'bank-feed:' + slug, row.providerTransactionId, row.providerTransactionId);
  }
  for (let i = 0; i < count; i++) {
    const slug = `checking-${i}`, currency = i === 2 ? 'CAD' : 'USD';
    f.account(slug, 'live', 'checking', currency);
    f.connection(slug);
    f.run('UPDATE fin_accounts SET mask=?, institution=? WHERE account_slug=?', String(4400 + i), 'Fixture Bank', slug);
    if (i === 0) {
      f.run("UPDATE fin_accounts SET entity_slug='shop' WHERE account_slug=?", slug);
      f.run("UPDATE plaid_account_entity_assignments SET entity_slug='shop' WHERE item_ref=?", slug);
    }
    f.coverage(slug, gaps ? to : from, to);
    const party = ['Amber', 'Briar', 'Cedar'][i % 3];
    posting(slug, `incoming-${i}`, -(1234 + i) / 100, currency, gaps ? { name: `ACH credit ${i}` }
      : { day: i === 2 ? '2025-12-20' : '2025-12-08', name: 'Client payment for services', payee: `Fixture client ${party}`, category: 'SERVICE_INCOME' });
    posting(slug, `outgoing-${i}`, (345 + i) / 100, currency, { day: gaps ? to : i === 2 ? '2025-12-26' : '2025-12-12',
      name: 'Office supplies purchase', payee: `Fixture supplier ${party}`, category: 'OFFICE_SUPPLIES' });
    if (gaps) posting(slug, `pending-${i}`, (901 + i) / 100, currency, { name: `Fixture authorization ${i}`, pending: true });
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', instant);
  return f;
}

async function reply(f, args, transport) {
  const name = 'brain_money_query';
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  let wire;
  if (transport === 'stdio') {
    let calls = 0;
    const { result } = harness({ PROFILE: 'owner-assistant', localAsOf: () => ({ date: '2026-01-01', time_zone: 'UTC' }),
      callMoneyQuery: async body => {
        calls++;
        const response = await handleMoneyQuery(f.env, new Request('https://fixture.invalid/api/admin/brain/money-query',
          { method: 'POST', body: JSON.stringify(body) }));
        assert.equal(response.status, 200);
        return response.json();
      }, process: { stdout: { write: line => { wire = line; } } } }, '({handle})');
    await result.handle(message);
    assert.equal(calls, 1, 'one request without an overview or guide');
  } else {
    const url = new URL('https://fixture.invalid/mcp');
    const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify(message) }), url,
      { grant: { profile: 'librarian' }, ...(transport === 'modern' && { transport: { message, modern: true } }) });
    assert.equal(response.status, 200);
    wire = await response.text();
  }
  const envelope = JSON.parse(wire);
  assert.equal(envelope.error, undefined);
  assert.equal(envelope.result.isError, undefined);
  const payload = JSON.parse(envelope.result.content[0].text);
  assert.equal(payload.preset, 'summary');
  if (transport !== 'stdio') assert.deepEqual(envelope.result.structuredContent, payload);
  return { payload, bytes: Buffer.byteLength(wire) };
}

test('posted deposits count only positive inflows and keep incomplete coverage on both transports', async t => {
  const f = fixture(t, 1, true);
  const slug = 'checking-0', period_from = '2025-12-02';
  f.row('opening', slug, period_from, 2300);
  f.row('zero', slug, period_from, 0);
  f.row('earlier', slug, from, 4000);
  f.row('future', slug, '2026-01-01', 5000);
  f.row('hold', slug, to, 6000, 'inflow', { pending: true });
  f.row('removed', slug, to, 7000, 'inflow', { removed: true });
  f.row('old', slug, to, 8000, 'inflow', { superseded: true });
  const args = { preset: 'summary', measure: 'deposits', period_from, period_to: to };
  const unsafe = await queryMoney(f.env, { period_from, period_to: to,
    sql: 'SELECT COUNT(*) AS n,SUM(amount_minor) AS cents FROM txn WHERE amount_minor>0' });
  assert.deepEqual([unsafe.rows[0].n, unsafe.rows[0].cents], [3, 3879], 'positive magnitudes include the debit');
  for (const transport of ['stdio', 'modern']) {
    const { payload } = await reply(f, args, transport);
    assert.deepEqual(payload.rows, [{ tenant_id: 'primary', side: 'business', currency: 'USD', deposit_count: 2, cents: 3534 }]);
    assert.equal(payload.example.direction, 'inflow');
    assert.ok([2300, 1234].includes(payload.example.cents));
    assert.ok(payload.evidence.accounts[0].unverified_dates.length);
    assert.ok(payload.confidence.percent < 90 && payload.confidence.missing.length);
  }
  const schema = MONEY_TOOLS.find(tool => tool.name === 'brain_money_query').inputSchema;
  assert.ok(schema.properties.measure.enum.includes(args.measure));
  assert.ok(schema.oneOf.find(s => s.properties.preset?.const === 'summary').properties.measure.enum.includes(args.measure));
  assert.match(moneyGuideFor({ section: 'basics', now: Date.parse(instant) }), /"preset":"summary","measure":"deposits"/);
});

test('a deposit label cannot give High to mixed sums, debits or zero postings', async t => {
  const f = overviewFixture(t);
  f.account('cash');
  f.coverage('cash', from, to);
  f.row('credit', 'cash', from, 12345, 'inflow', { description: 'Client payment for services' });
  f.row('debit', 'cash', to, 4500, 'outflow', { description: 'Office supplies purchase' });
  f.run("UPDATE fin_transactions SET payee=CASE WHEN direction='inflow' THEN 'customer' ELSE 'supplier' END");
  const sql = `SELECT COUNT(*) AS deposit_count,SUM(amount_minor) AS deposits_minor FROM txn WHERE posted_on BETWEEN '${from}' AND '${to}'`;
  const read = clause => queryMoney(f.env, { sql: sql + clause }, { now: () => Date.parse(instant) });
  const check = async (clause, expected) => {
    const result = await read(clause);
    assert.deepEqual([result.rows[0].deposit_count, result.rows[0].deposits_minor], expected, 'the SQL still executes');
    assert.ok(result.confidence.percent < 90);
    assert.match(result.confidence.missing.join(' '), /deposits/i);
  };
  await check('', [2, 16845]);
  await check(" AND direction='outflow'", [1, 4500]);
  assert.equal((await read(" AND direction='inflow'")).confidence.level, 'High');
  f.row('zero', 'cash', to, 0);
  await check(" AND direction='inflow'", [2, 12345]);
});

test('three clean Plaid accounts return exact SQL cents and a replayable example in a few kilobytes', async t => {
  const f = fixture(t, 3);
  for (const [measure, expected] of [['received', [1234, 1236, 1235]], ['spent', [345, 347, 346]]]) {
    for (const transport of ['stdio', 'legacy', 'modern']) {
      const { payload, bytes } = await reply(f, { ...summaryArgs, measure, time_zone: zone }, transport);
      t.diagnostic(`${measure} ${transport} ${bytes} bytes`);
      // The phone gets everything twice, as text and as data, and so the amounts written as dollars too.
      assert.ok(bytes <= (transport === 'stdio' ? 4096 : 4608), `${measure} ${transport} took ${bytes} bytes`);
      assert.deepEqual(payload.period, { from, to });
      assert.deepEqual(payload.rows.map(row => [row.side, row.currency]), [['business', 'USD'], ['personal', 'CAD'], ['personal', 'USD']]);
      assert.deepEqual(payload.rows.map(row => row.cents), expected);
      assert.equal(payload.evidence.covered.count, 3);
      assert.deepEqual(payload.evidence.covered.names, ['checking-0, Fixture Bank, 4400, primary, business, USD',
        'checking-1, Fixture Bank, 4401, primary, personal, USD', 'checking-2, Fixture Bank, 4402, primary, personal, CAD']);
      assert.deepEqual(payload.evidence.accounts, []);
      assert.match(payload.certificate.id, /^[a-f0-9]{64}$/);
      const sql = await queryMoney(f.env, payload.certificate.query);
      assert.deepEqual(payload.rows, sql.rows.map(row => ({ ...row })));
      assert.equal(payload.confidence.percent, sql.confidence.percent);
      assert.equal(payload.certificate.id, sql.certificate.id);
      const { sql: aggregate, ...context } = payload.certificate.query;
      const predicate = aggregate.split(' WHERE ')[1].split(' GROUP BY ')[0];
      const example = await queryMoney(f.env, { ...context, supports: payload.certificate,
        sql: `SELECT id,posted_on,account_slug,amount_minor FROM txn WHERE ${predicate} ORDER BY estimated,posted_on,id LIMIT 1` });
      assert.equal(example.support.consistent_with_certificate, true);
      assert.equal(payload.example.id, example.rows[0].id);
      assert.equal(payload.example.amount_minor, example.rows[0].amount_minor);
    }
  }
});

test('twenty gapped Plaid accounts preserve all coverage, pending amounts and uncertainty in one readable reply', async t => {
  const f = fixture(t, 20, true);
  for (const transport of ['stdio', 'legacy', 'modern']) {
    const { payload, bytes } = await reply(f, summaryArgs, transport);
    t.diagnostic(`twenty gapped accounts ${transport} ${bytes} bytes`);
    // With every line written out this was 147 KB on a computer and 187 KB on a
    // phone. A chat program puts that into a file and the owner sees no figure.
    assert.ok(bytes <= (transport === 'stdio' ? 44_000 : 50_000), `${transport} took ${bytes} bytes`);
    const sql = await queryMoney(f.env, payload.certificate.query);
    assert.deepEqual(payload.rows, sql.rows.map(row => ({ ...row })));
    assert.equal(payload.confidence.percent, sql.confidence.percent);
    const said = [...payload.confidence.reasons, ...payload.confidence.missing].join('\n');
    for (const [field, room] of [['reasons', 6000], ['missing', 4000]]) {
      const kept = fitLines(shortenUncertainAmounts(sql.confidence)[field], room, 'Ask about one account to see its checks.');
      assert.ok(kept.length > 10);
      assert.match(kept.at(-1), /^\d+ more lines not listed\./);
      assert.equal(payload.confidence[field].at(-1), kept.at(-1), 'the lines without room are counted');
      // The others are told as before. Those that say the same share one sentence, with each account, amount and date in it.
      assert.ok(payload.confidence[field].length < kept.length);
      for (const line of kept) for (const figure of line.match(/[$€£]?\d[\d,]*\.\d{2}|\d{4}-\d{2}-\d{2}|\d+ days|\b\d{4}\b/g) ?? []) assert.ok(said.includes(figure), `${figure} of ${line}`);
    }
    const accounts = payload.evidence.accounts.map(account => ({ ...payload.evidence.account_defaults, ...account }));
    assert.equal(accounts.length, 20);
    for (const [index, original] of sql.evidence.accounts.entries()) for (const [field, value] of Object.entries(original))
      if (field in accounts[index]) assert.deepEqual(accounts[index][field], value, field);
      else assert.ok(!value || Array.isArray(value) && !value.length, `${field} is left out only when there is nothing in it`);
    assert.equal(payload.evidence.covered.count, 0);
    for (let i = 0; i < 20; i++) {
      const account = accounts.find(account => account.account_slug === `checking-${i}`);
      assert.ok(account.unverified_dates.some(range => range.from === from && range.to === '2025-12-30'));
      assert.equal(account.pending.outflow_minor, 901 + i);
      assert.equal(account.uncertain.inflow_minor, 1234 + i);
    }
  }
});

test('a discovered unassigned Plaid account keeps the available cents with graded coverage', async t => {
  const f = fixture(t, 1);
  f.connection('unassigned');
  f.run("UPDATE plaid_account_entity_assignments SET entity_slug=NULL,assigned_at=NULL WHERE item_ref='unassigned'");
  for (const transport of ['stdio', 'legacy']) {
    const { payload } = await reply(f, summaryArgs, transport);
    assert.equal(payload.rows[0].cents, 1234);
    assert.ok(payload.confidence.percent < 70);
    assert.match(payload.confidence.reasons.join(' '), /1 discovered feed accounts.*dollar impact.*unknown/);
    assert.match(payload.confidence.missing.join(' '), /confirm the owner assignment/);
    assert.equal(payload.example.cents, 1234);
  }
});

test('a source change after the aggregate leaves the figure and example on the same snapshot', async t => {
  const f = fixture(t, 1);
  let amountReads = 0;
  const summary = await queryMoney(f.env, summaryArgs, { execute: async (sql, { binds }) => {
    const results = f.db.prepare(sql).all(...binds);
    if (sql.includes('AS mq_example')) {
      amountReads++;
      f.run("UPDATE fin_transactions SET amount_minor = 5678 WHERE txn_uid = 'incoming-0'");
    }
    return { results };
  } });
  assert.equal(amountReads, 1);
  assert.equal(summary.rows[0].cents, 1234);
  assert.equal(summary.example.cents, 1234);
  assert.equal(summary.confidence.percent, 0);
  assert.match(summary.confidence.reasons.join(' '), /snapshot changed/);
  const replay = await queryMoney(f.env, summary.certificate.query);
  assert.equal(replay.rows[0].cents, 5678);
  assert.notEqual(replay.certificate.id, summary.certificate.id);
});

test('a failed bank read returns five calm answer parts with the resolved scope on both transports', async t => {
  const f = fixture(t, 1);
  f.env.DB = { prepare() { throw Error('Synthetic database failure'); } };
  for (const transport of ['stdio', 'legacy']) {
    const { payload } = await reply(f, { ...summaryArgs, account_slugs: ['checking-0'] }, transport);
    assert.deepEqual(payload.period, { from, to });
    assert.deepEqual(payload.evidence.missing_account_slugs, ['checking-0']);
    assert.equal(payload.status, 'partial');
    assert.equal(payload.rows, null);
    assert.equal(payload.example, null);
    assert.equal(payload.certificate, null);
    assert.equal(payload.confidence.percent, 0);
    const parts = payload.answer.split('\n');
    assert.equal(parts.length, 5);
    for (const [i, match] of [/amount is still unknown/, /Coverage.*2025-12-01 through 2025-12-31/,
      /Missing or counted twice: amount not known yet\./, /Estimates/, /How to check/].entries()) assert.match(parts[i], match);
  }
});

test('relative periods use the owner calendar and explicit dates honor exact account selectors', async t => {
  const f = fixture(t, 3);
  for (const [period, expected] of [
    ['last_month', { from: '2025-11-01', to: '2025-11-30' }], ['this_month', { from, to }],
    ['this_year', { from: '2025-01-01', to }], ['last_year', { from: '2024-01-01', to: '2024-12-31' }],
  ]) {
    const payload = await queryMoney(f.env, { ...summaryArgs, period });
    assert.deepEqual(payload.period, expected);
  }
  const january = await queryMoney(f.env, { ...summaryArgs, time_zone: 'UTC' });
  assert.deepEqual(january.period, { from: '2026-01-01', to: '2026-01-01' });
  const explicit = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: '2025-12-26', period_to: to,
    account_slugs: ['checking-2'] });
  assert.deepEqual(explicit.period, { from: '2025-12-26', to });
  assert.deepEqual(explicit.rows.map(row => [row.currency, row.cents]), [['CAD', 347]]);
  assert.equal(explicit.example.account_slug, 'checking-2');
  assert.deepEqual(explicit.certificate.query.account_slugs, ['checking-2']);
  for (const extra of [{ period_to: to }, { period: undefined, period_from: '2025-02-29', period_to: to }, { sql: 'SELECT 1' }]) {
    const invalid = await queryMoney(f.env, { ...summaryArgs, ...extra });
    assert.equal(invalid.status, 'partial');
    assert.equal(invalid.confidence.percent, 0);
  }
});

test('the basics guide explains unsigned amounts and its SQL matches the deposits summary', async t => {
  const basics = moneyGuideFor({ section: 'basics', now: Date.parse(instant) });
  assert.match(basics, /amount_minor is never negative/);
  assert.match(basics, /direction \('inflow' or 'outflow'\) carries the sign/);
  assert.match(basics, /say the direction split is missing/);
  const sql = /Deposits \(money in\): (SELECT[^;]+);/.exec(basics)?.[1];
  assert.ok(sql);
  assert.match(sql, /direction='inflow'/);
  const f = overviewFixture(t);
  f.account('cash');
  f.coverage('cash', from, to);
  f.row('first', 'cash', from, 1200);
  f.row('last', 'cash', to, 3456);
  f.row('zero', 'cash', from, 0);
  f.row('debit', 'cash', to, 9000, 'outflow');
  f.row('outside', 'cash', '2026-01-01', 5000);
  const run = body => queryMoney(f.env, body, { now: () => Date.parse(instant) });
  const raw = await run({ sql: "SELECT COUNT(*) AS n,SUM(amount_minor) AS cents FROM txn WHERE amount_minor>0",
    period_from: from, period_to: to });
  assert.deepEqual([raw.rows[0].n, raw.rows[0].cents], [3, 13656]);
  assert.match(raw.confidence.missing.join(' '), /deposits/i);
  const example = await run({ sql: sql.replace('2026-09-01', from).replace('2026-09-30', to) });
  const summary = await run({ preset: 'summary', measure: 'deposits', period_from: from, period_to: to });
  assert.deepEqual(summary.rows.map(row => ({ ...row })), [{ tenant_id: 'primary', side: 'personal', currency: 'USD', deposit_count: 2, cents: 4656 }]);
  assert.deepEqual(example.rows, summary.rows);
});

test('count-only deposit queries flag mixed directions and zero rows while split totals stay separate', async t => {
  const f = overviewFixture(t);
  f.account('cash');
  f.coverage('cash', from, to);
  f.row('credit', 'cash', from, 500);
  f.row('zero', 'cash', from, 0);
  f.row('debit', 'cash', to, 250, 'outflow');
  const read = (fields, clause) => queryMoney(f.env, {
    sql: `SELECT ${fields} FROM txn WHERE posted_on BETWEEN '${from}' AND '${to}' ${clause}`,
  }, { now: () => Date.parse(instant) });
  for (const [fields, clause] of [['COUNT(*) AS deposit_count', 'AND amount_minor>0'],
    ['COUNT(*) deposit_count', "AND direction='inflow'"]]) {
    const result = await read(fields, clause);
    assert.equal(result.rows[0].deposit_count, 2);
    assert.ok(result.confidence.percent < 90);
    assert.match(result.confidence.missing.join(' '), /deposits/i);
  }
  const split = await read('direction,SUM(amount_minor) AS cents', 'GROUP BY direction ORDER BY direction');
  assert.deepEqual(split.rows.map(r => [r.direction, r.cents]), [['inflow', 500], ['outflow', 250]]);
  assert.doesNotMatch(split.confidence.missing.join(' '), /deposits/i);
});
