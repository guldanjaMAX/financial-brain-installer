import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { handleMoneyQuery, queryMoney } from '../src/lib/money-query.js';
import { normalisePlaidTransaction } from '../src/lib/plaid-protocol.js';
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

test('three clean Plaid accounts return exact SQL cents and a replayable example within 4096 wire bytes', async t => {
  const f = fixture(t, 3);
  for (const [measure, expected] of [['received', [1234, 1236, 1235]], ['spent', [345, 347, 346]]]) {
    for (const transport of ['stdio', 'legacy', 'modern']) {
      const { payload, bytes } = await reply(f, { ...summaryArgs, measure, time_zone: zone }, transport);
      t.diagnostic(`${measure} ${transport} ${bytes} bytes`);
      assert.ok(bytes <= 4096, `${measure} ${transport} took ${bytes} bytes`);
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

test('twenty gapped Plaid accounts preserve all coverage, pending amounts, uncertainty and scored gaps', async t => {
  const f = fixture(t, 20, true);
  for (const transport of ['stdio', 'legacy', 'modern']) {
    const { payload, bytes } = await reply(f, summaryArgs, transport);
    t.diagnostic(`twenty gapped accounts ${transport} ${bytes} bytes`);
    const sql = await queryMoney(f.env, payload.certificate.query);
    assert.equal(payload.confidence.percent, sql.confidence.percent);
    assert.deepEqual(payload.confidence.reasons, sql.confidence.reasons);
    assert.deepEqual(payload.confidence.missing, sql.confidence.missing);
    assert.deepEqual(payload.confidence.gaps, sql.confidence.gaps.filter(gap => gap.code !== 'evidence_score'));
    assert.deepEqual(payload.evidence.accounts, sql.evidence.accounts);
    assert.equal(payload.evidence.accounts.length, 20);
    assert.equal(payload.evidence.covered.count, 0);
    for (let i = 0; i < 20; i++) {
      const account = payload.evidence.accounts.find(account => account.account_slug === `checking-${i}`);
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
