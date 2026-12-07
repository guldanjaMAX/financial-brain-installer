// Run from this checkout with node worker/test/money-read.measure.mjs [checkout].
// The optional checkout supplies both the implementation and its schema history.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + '/') : new URL('../../', import.meta.url);
const load = file => import(new URL(file, root));
const { overviewFixture } = await load('worker/test/helpers/money-overview-fixture.mjs');
const { normalisePlaidAccount, normalisePlaidTransaction } = await load('worker/src/lib/plaid-protocol.js');
const { handleMcp } = await load('worker/src/lib/mcp-endpoint.js');
const { handleMoneyQuery } = await load('worker/src/lib/money-query.js');
const { sourceModuleHarness } = await load('test/helpers/source-module-harness.mjs');
const local = await sourceModuleHarness(new URL('components/brain-mcp.mjs', root));
const now = '2026-11-29T18:00:00.000Z';
const from = '2026-11-20', through = '2026-11-29';
Date.now = () => Date.parse(now);
globalThis.fetch = () => assert.fail('network use');
const f = overviewFixture({ after() {} });
f.run("UPDATE fin_entities SET kind='business' WHERE entity_slug='owner'");
const write = f.db.prepare(`INSERT INTO fin_transactions
  (txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,category_basis_state,
    external_id,source_provider,source_feed,provenance,basis_state,recorded_at)
  VALUES (?,?,?,?,'inflow',?,?,?,?, 'confirmed',?,'plaid',?,'feed','confirmed',?)`);
const rowCount = 20_000, accountCount = 20, days = 1460;
let expected = 0;
f.db.exec('BEGIN');
for (let index = 0; index < accountCount; index++) {
  const slug = `business-${index}`;
  const account = normalisePlaidAccount({ account_id: `provider-account-${index}`, name: `Business checking ${index}`,
    mask: String(2100 + index), type: 'depository', subtype: 'checking',
    balances: { current: 2400.19, available: 2300.13, iso_currency_code: 'USD' } });
  f.account(slug, 'live');
  f.connection(slug);
  f.coverage(slug, '2022-11-01', through);
  f.run('UPDATE fin_accounts SET label=?,mask=?,external_ref=? WHERE account_slug=?', account.name, account.mask, account.providerAccountId, slug);
  f.run('UPDATE plaid_account_entity_assignments SET provider_account_id=? WHERE item_ref=?', account.providerAccountId, slug);
  for (let i = index; i < rowCount; i += accountCount) {
    const date = new Date(Date.parse(through) - Math.floor(i * days / rowCount) * 86400000).toISOString().slice(0, 10);
    const cents = 12_301 + i;
    const transaction = normalisePlaidTransaction({ account_id: account.providerAccountId, transaction_id: `posting-${i}`,
      name: `ACH PAYROLL OUTSIDE EMPLOYER ${index}`, amount: -cents / 100, date, authorized_date: date,
      pending: false, pending_transaction_id: null, iso_currency_code: 'USD', payment_channel: 'other',
      personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } });
    write.run(transaction.providerTransactionId, slug, transaction.date, Math.round(-Number(transaction.amount) * 100),
      transaction.isoCurrencyCode, transaction.name, `Outside employer ${index}`, transaction.categoryPrimary,
      transaction.providerTransactionId, `bank-feed:${slug}`, now);
    if (date >= from) expected += cents;
  }
}
f.run('UPDATE bank_feed_items SET last_synced_at=?', now);
f.db.exec('COMMIT');
assert.equal(f.db.prepare('SELECT count(*) AS n FROM fin_transactions').get().n, rowCount);

const postingRange = `tenant_id='primary' AND posted_on BETWEEN '${from}' AND '${through}'`;
const indexedSql = `SELECT SUM(amount_minor) AS cents FROM fin_transactions WHERE ${postingRange} AND pending=0`;
const query = { sql: `SELECT currency,SUM(income_minor) AS cents FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}' AND income_minor>0 GROUP BY currency`,
  from, through, period_from: from, period_to: through };
const url = new URL('https://fixture.invalid/mcp');
const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: query } };
const remote = async () => (await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify(call) }),
  url, { grant: { profile: 'librarian' } })).text();
const desktop = async () => {
  let wire;
  const { result } = local({ PROFILE: 'owner-assistant',
    callMoneyQuery: async body => (await handleMoneyQuery(f.env, new Request('https://fixture.invalid/api/admin/brain/money-query', {
      method: 'POST', headers: { 'X-Brain-Money-Page': '1' }, body: JSON.stringify(body),
    }))).json(), process: { stdout: { write: line => { wire = line; } } } }, '({handle})');
  await result.handle(call);
  return wire;
};
async function measure(run, repeats) {
  let answer, bytes, byteLimited, d1Reads;
  const times = [];
  for (let i = 0; i <= repeats; i++) {
    const readsBefore = f.calls.length;
    const start = performance.now();
    const value = await run();
    if (i) times.push(performance.now() - start);
    if (typeof value === 'string') {
      bytes = Buffer.byteLength(value);
      const body = JSON.parse(JSON.parse(value).result.content[0].text);
      assert.ok(body.complete && !body.truncated, JSON.stringify({ bytes, code: body.code, error: body.error,
        complete: body.complete, truncated: body.truncated, rows: body.row_count }));
      assert.equal(body.row_count, 1);
      byteLimited = Boolean(body.byte_limited);
      d1Reads = f.calls.length - readsBefore;
      answer = body.rows[0].cents;
    } else answer = value.cents;
    assert.equal(answer, expected);
  }
  times.sort((a, b) => a - b);
  return { median_ms: +times[Math.floor(times.length / 2)].toFixed(3), samples: repeats,
    bytes, byte_limited: byteLimited, d1_reads: d1Reads, cents: answer };
}
const statement = f.db.prepare(indexedSql);
console.log(JSON.stringify({ rows: rowCount, accounts: accountCount,
  plan: f.db.prepare('EXPLAIN QUERY PLAN ' + indexedSql).all().map(row => row.detail),
  tenant_date_select: await measure(() => statement.get(), 31),
  local_mcp: await measure(desktop, 9), remote_mcp: await measure(remote, 9),
}, null, 2));
f.db.close();
