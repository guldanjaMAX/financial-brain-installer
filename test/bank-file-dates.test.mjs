import test from 'node:test';
import assert from 'node:assert/strict';
import { readBankExport } from '../ingest/bank-export.mjs';
function read(header, days) {
  return readBankExport(`${header},Account Number,Check,Description,Debit,Credit,Status,Balance
${days},4410,1,Sample,12.31,,Cleared,987.69
`, { name: 'sample.csv', accountHint: { accountKey: 'example', accountKind: 'checking' } });
}
for (const column of ['Post Date', 'Posting Date', 'Posted Date', 'Transaction Date', 'Date Posted']) {
  test('paired amounts with ' + column, () => {
    const result = read(column, '2026-08-17');
    assert.equal(result.ok, true, result.refusal);
    const row = result.accounts[0].transactions[0];
    assert.deepEqual([row.postedOn, row.direction, row.amountMinor], ['2026-08-17', 'outflow', 1231]);
  });
  if (column !== 'Transaction Date') test(column + ' takes precedence and preserves the purchase day', () => {
    for (const reversed of [false, true]) {
      const pair = [[column, '2026-08-17'], ['Transaction Date', '2026-07-31']];
      if (reversed) pair.reverse();
      const result = read(...[0, 1].map(i => pair.map(p => p[i]).join(',')));
      assert.equal(result.ok, true, result.refusal);
      const row = result.accounts[0].transactions[0];
      assert.deepEqual([row.postedOn, row.transactionOn], ['2026-08-17', '2026-07-31']);
    }
  });
}
test('two different posted columns stay ambiguous', () => {
  const result = read('Posting Date,Date Posted', '2026-08-17,2026-08-18');
  assert.equal(result.ok, false);
  assert.match(result.refusal, /2 columns could be the transaction date/);
});

test('both dates survive a saved import and a repeated load', async t => {
  const { createProductFixture } = await import('../worker/test/product-contract-fixture.mjs');
  const { importBankExport } = await import('../worker/src/lib/fin-import.js');
  const f = await createProductFixture();
  t.after(() => f.close());
  const data = read('Transaction Date,Post Date', '07/31/2026,08/17/2026');
  for (let n = 0; n < 2; n++) {
    assert.equal((await importBankExport(f.env, data, { entitySlug: 'store', now: '2026-09-01T00:00:00Z' })).transactions, 1);
  }
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n, 1);
  const row = f.first('SELECT posted_on,source_locator FROM fin_transactions');
  assert.equal(row.posted_on, '2026-08-17');
  assert.match(row.source_locator, /row 2.*2026-07-31/);
});

test('a purchase date with no settled order stays as written when the posting date is clear', () => {
  const result = read('Transaction Date,Post Date', '08/01/2026,2026-08-17');
  assert.equal(result.ok, true);
  const row = result.accounts[0].transactions[0];
  assert.equal(row.postedOn, '2026-08-17');
  assert.equal(row.transactionDateRaw, '08/01/2026');
  assert.equal(row.transactionOn, undefined);
});

test('the owner upload and the attachment reader retain both CSV dates', async () => {
  const csv = 'Post Date,Transaction Date,Description,Debit,Credit\n2026-08-17,2026-07-31,A,12.31,\n';
  for (const path of ['../worker/src/lib/bank-export.js', '../worker/src/lib/gmail-shared/bank-export.mjs']) {
    const reader = await import(path);
    const result = reader.readBankExport(csv, { name: 'example.csv', accountHint: { accountKey: 'example', accountKind: 'checking' } });
    assert.equal(result.ok, true);
    const row = result.accounts[0].transactions[0];
    assert.deepEqual([row.postedOn, row.transactionOn, row.amountMinor], ['2026-08-17', '2026-07-31', 1231], path);
  }
});
