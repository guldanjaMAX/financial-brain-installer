import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { effectivePeriodCovered, readEffectiveAccounts } from '../src/lib/ledger-reader.js';
import { ledgerBankHistoryMissing } from '../src/lib/ledger-period-scope.js';

const now = '2026-12-22T12:00:00Z';
function file(month = '08', last = '31') {
  const rows = ['1850.00', '-200.00', '-12.31'].map((amount, i) =>
    `<STMTTRN><DTPOSTED>2026${month}1${i}<TRNAMT>${amount}<FITID>${month}-${i}<NAME>Sample ${i}</STMTTRN>`).join('');
  return readBankExport(`<OFX><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>000<ACCTID>004410<ACCTTYPE>CHECKING</BANKACCTFROM>
    <BANKTRANLIST><DTSTART>2026${month}01<DTEND>2026${month}${last}${rows}</BANKTRANLIST>
    <LEDGERBAL><BALAMT>1637.69<DTASOF>2026${month}${last}</LEDGERBAL></STMTRS></OFX>`, { name: 'sample.qfx' });
}
async function book(t) {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'store', 'Sample store');
  f.load = async data => {
    assert.equal(data.ok, true);
    const receipt = await importBankExport(f.env, data, { entitySlug: 'store', now });
    assert.equal(receipt.transactions, 3);
    assert.equal(receipt.statements, 1);
  };
  f.account = async () => (await readEffectiveAccounts(f.env))[0];
  await f.load(file());
  return f;
}

test('a file with declared August dates covers August after a repeated import', async t => {
  const f = await book(t);
  await f.load(file());
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n, 3);
  const response = await withLedgerAnswer({ env: f.env, question: 'How much money went in and out in August 2026?',
    now: Date.parse(now), grantScope: { all: true }, scopePrincipalKind: 'owner' },
    async gap => Response.json({ answer: null, gaps: gap ? [gap] : [], citations: [] }));
  const result = await response.json();
  assert.match(result.answer, /1,850\.00/);
  assert.match(result.answer, /212\.31/);
  assert.doesNotMatch(JSON.stringify(result), /Bank statements or synced transactions are missing|period_outside_coverage/);
  assert.equal(effectivePeriodCovered(await f.account(), '2026-08-01', '2026-08-31'), true);
});

test('explicit periods exclude gaps and stop covering incomplete imports', async t => {
  const f = await book(t);
  await f.load(file('10'));
  const a = await f.account();
  assert.equal(effectivePeriodCovered(a, '2026-08-01', '2026-10-31'), false);
  const missing = ledgerBankHistoryMissing('period_outside_coverage', [a], { from: '2026-08-01', to: '2026-10-31' });
  assert.match(missing, /2026-09-01 through 2026-09-30/);
  assert.doesNotMatch(missing, /2026-(08|10)-/);
  assert.equal(effectivePeriodCovered(a, '2026-08-02', '2026-08-30'), true);
  f.raw("UPDATE fin_transactions SET removed_at='2026-11-01',removal_reason='test adjustment' WHERE posted_on='2026-08-10'");
  const changed = await f.account();
  assert.equal(effectivePeriodCovered(changed, '2026-08-01', '2026-08-31'), false);
  assert.equal(effectivePeriodCovered(changed, '2026-10-01', '2026-10-31'), true);
});

test('the dates of the first and last CSV payments do not establish a statement period', async t => {
  const f = await book(t);
  const csv = readBankExport('Date,Description,Debit,Credit\n2026-08-01,A,1,,\n2026-08-03,B,2,,\n2026-08-31,C,3,,\n',
    { name: 'sample.csv', accountHint: { accountKey: 'extra', accountKind: 'checking' } });
  await f.load(csv);
  const accounts = await readEffectiveAccounts(f.env);
  assert.equal(accounts.length, 2);
  assert.equal(effectivePeriodCovered(accounts.find(a => a.account_slug === 'extra'), '2026-08-01', '2026-08-31'), false);
});
