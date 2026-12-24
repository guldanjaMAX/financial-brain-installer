// A second file of the same account never adds the same payment twice, and never swallows a real one. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';

async function open(t) {
  const fx = await createProductFixture({ productRoot: fileURLToPath(new URL('../..', import.meta.url)) });
  t.after(() => fx.close?.()); seedOwnedEntity(fx, 'maple-cafe', 'Maple Cafe');
  const load = async (text, format = 'csv', account = 'checking-file') => {
    const envelope = readBankExport(Buffer.from(text), { name: `made-up.${format}`, format, accountHint: format === 'csv' ? { accountKey: account, accountKind: 'checking' } : null });
    assert.equal(envelope.ok, true, envelope.refusal); return importBankExport(fx.env, envelope, { entitySlug: 'maple-cafe' });
  };
  const months = async () => Object.fromEntries((await fx.env.DB.prepare(`SELECT substr(posted_on,1,7) AS month,count(*) AS n,sum(CASE direction WHEN 'inflow' THEN amount_minor ELSE -amount_minor END) AS cents
    FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL GROUP BY month ORDER BY month`).all()).results.map(r => [r.month, [r.n, r.cents]]));
  return { load, months };
}
const file = (names, rows) => `${names}\n${rows.map(r => r.join(',')).join('\n')}\n`;
const FIRST = file('Date,Description,Debit,Credit', [['2026-06-02', 'ORBIT GROCERY 0042 PHOENIX', '42.49', ''], ['2026-06-02', 'CORNER COFFEE', '5.00', ''], ['2026-06-02', 'CORNER COFFEE', '5.00', ''],
  ['2026-06-15', 'NORTHWIND PAYROLL PPD', '', '900.00'], ['2026-07-01', 'RENT', '700.00', ''], ['2026-07-03', 'CORNER COFFEE', '5.00', '']]);
const SECOND = file('Posted Date,Payee,Withdrawal,Deposit', [['2026-06-02', 'orbit grocery #0042', '42.49', ''], ['2026-06-02', 'corner coffee #1', '5.00', ''], ['2026-06-02', 'corner coffee #2', '5.00', ''], ['2026-06-02', 'corner coffee #3', '5.00', ''],
  ['2026-06-15', 'northwind payroll', '', '900.00'], ['2026-07-01', 'rent', '700.00', ''], ['2026-07-03', 'corner coffee #4', '5.00', ''], ['2026-08-04', 'rent', '700.00', '']]);

test('other column names and other words: each payment once, new ones added, both files safe to load again', async t => {
  const b = await open(t); assert.equal((await b.load(FIRST)).transactions, 6);
  const second = await b.load(SECOND); assert.deepEqual([second.transactions, second.already_in_ledger], [3, 5]);
  const right = { '2026-06': [5, 84251], '2026-07': [2, -70500], '2026-08': [1, -70000] };
  assert.deepEqual(await b.months(), right);
  await b.load(FIRST); assert.deepEqual(await b.months(), right);
  await b.load(SECOND); assert.deepEqual(await b.months(), right);
});

test('two separate OFX payments of the same amount to different payees both count', async t => {
  const b = await open(t);
  const pay = (id, name) => b.load(`<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>00012345<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>20260602<DTEND>20260602<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260602<TRNAMT>-250.00<FITID>${id}<NAME>${name}</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`, 'ofx');
  await pay('D1', 'Harbor Office Supplies');
  await pay('D2', 'Mesa Rentals');
  await pay('D2', 'Mesa Rentals');
  assert.deepEqual(await b.months(), { '2026-06': [2, -50000] });
});

test('a bank that numbers its rows again', async t => {
  const ofx = prefix => `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>00012345<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>20260601<DTEND>20260731${
    [['20260602', '-42.49'], ['20260602', '-5.00'], ['20260602', '-5.00'], ['20260615', '900.00'], ['20260701', '-700.00'], ['20260703', '-5.00']].map(([day, amount], i) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${day}<TRNAMT>${amount}<FITID>${prefix}${i}<NAME>ROW</STMTTRN>`).join('')}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const b = await open(t); assert.equal((await b.load(ofx('A'), 'ofx')).transactions, 6); const right = await b.months();
  assert.equal((await b.load(ofx('B'), 'ofx')).already_in_ledger, 6); assert.deepEqual(await b.months(), right);
  await b.load(ofx('A'), 'ofx'); await b.load(ofx('B'), 'ofx'); assert.deepEqual(await b.months(), right);
});

test('purchase days instead of posting days still mean the same payments, in their own month', async t => {
  const rows = [['2026-06-12', 'FUEL', '31.00'], ['2026-06-15', 'BOOKS', '18.20'], ['2026-07-01', 'TOOLS', '64.10'], ['2026-07-20', 'FUEL', '31.00']], early = { '2026-07-01': '2026-06-29', '2026-07-20': '2026-07-18' };
  const b = await open(t); await b.load(file('Date,Description,Debit,Credit', rows.map(r => [...r, '']))); const right = await b.months();
  assert.equal((await b.load(file('Date,Description,Debit,Credit', rows.map(([day, text, out]) => [early[day] ?? day, `${text} SHOP`, out, ''])))).already_in_ledger, 4);
  assert.deepEqual(await b.months(), right);
});

test('the next half year with the same weekly amount is all new', async t => {
  const weekly = days => file('Date,Description,Debit,Credit', days.map((day, i) => [day, `LESSON ${i}`, '50.00', '']));
  const b = await open(t); await b.load(weekly(['2026-06-15', '2026-06-22', '2026-06-29'])); await b.load(weekly(['2026-07-02', '2026-07-06', '2026-07-13']));
  assert.deepEqual(await b.months(), { '2026-06': [3, -15000], '2026-07': [3, -15000] });
});

test('monthly files loaded in any order keep a weekly amount in every week', async t => {
  const month = days => file('Date,Description,Debit,Credit', days.map(day => [day, `LESSON ${day}`, '50.00', '']));
  const b = await open(t); for (const days of [['2026-01-08', '2026-01-15', '2026-01-22', '2026-01-29'], ['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23'], ['2026-02-02', '2026-02-09', '2026-02-16', '2026-02-27']]) await b.load(month(days));
  assert.deepEqual(await b.months(), { '2026-01': [4, -20000], '2026-02': [4, -20000], '2026-03': [4, -20000] });
});

test('the file of another account under a used name is refused and changes nothing', async t => {
  const b = await open(t); await b.load(FIRST); await b.load(file('Date,Description,Debit,Credit', [['2026-07-02', 'LAMP', '19.99', '']])); const right = await b.months();
  const other = await b.load(file('Date,Description,Debit,Credit', [['2026-06-01', 'HARDWARE', '12.00', ''], ['2026-06-20', 'PAINT', '88.00', ''], ['2026-07-09', 'GLUE', '3.50', '']]));
  assert.equal(other.imported, false); assert.match(other.reason, /"checking-file" already holds 5 different amounts from 2026-06-01 to 2026-07-09, and only 0 of them are in this file/);
  assert.deepEqual(await b.months(), right);
});
