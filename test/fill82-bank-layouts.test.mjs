// The downloads of the big US banks are read as they come. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readBankExport } from '../ingest/bank-export.mjs';
import { KNOWN_SIGN_CONVENTIONS } from '../worker/src/lib/fin-upload.js';

const read = (text, kind = 'checking') => readBankExport(Buffer.from(text), { name: 'made-up.csv', format: 'csv', accountHint: { accountKey: 'made-up', accountKind: kind } });
const rows = r => { assert.equal(r.ok, true, r.refusal); return r.accounts[0].transactions.map(t => [t.postedOn, t.direction, t.amountMinor, t.description, t.unparsedReason ?? '']); };
const out = (day, cents, text) => [day, 'outflow', cents, text, ''], into = (day, cents, text) => [day, 'inflow', cents, text, ''];

// name: [text, kind, rows, what the direction rests on]. Every day is below 13, so the file alone cannot say which number is the month.
const FILES = {
  'Chase checking': [`Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
DEBIT,02/03/2026,"ORBIT GROCERY 0042",-42.49,DEBIT_CARD,1057.51,,
DSLIP,02/02/2026,"DEPOSIT 88",500.00,DEPOSIT,1100.00,88,
CHECK,02/01/2026,"CHECK 1042",-120.00,CHECK_PAID,600.00,1042,
CREDIT,01/12/2026,"NORTHWIND PAYROLL",720.00,ACH_CREDIT,720.00,,
`, 'checking', [out('2026-02-03', 4249, 'ORBIT GROCERY 0042'), into('2026-02-02', 50000, 'DEPOSIT 88'), out('2026-02-01', 12000, 'CHECK 1042'), into('2026-01-12', 72000, 'NORTHWIND PAYROLL')], 'verified'],
  'Chase card': [`Transaction Date,Post Date,Description,Category,Type,Amount,Memo
02/02/2026,02/03/2026,GREEN BOWL CAFE,Food & Drink,Sale,-25.42,
02/01/2026,02/02/2026,Payment Thank You-Mobile,,Payment,200.00,
01/08/2026,01/09/2026,RETURNED PAYMENT,,Payment,-200.00,
01/03/2026,01/04/2026,PAPERLEAF RETURN,Shopping,Return,18.00,
`, 'card', [out('2026-02-03', 2542, 'GREEN BOWL CAFE'), into('2026-02-02', 20000, 'Payment Thank You-Mobile'), out('2026-01-09', 20000, 'RETURNED PAYMENT'), into('2026-01-04', 1800, 'PAPERLEAF RETURN')], 'trusted'],
  'Chase card with card number': [`Card,Transaction Date,Post Date,Description,Category,Type,Amount,Memo
4410,02/02/2026,02/03/2026,GREEN BOWL CAFE,Food & Drink,Sale,-25.42,
`, 'card', [out('2026-02-03', 2542, 'GREEN BOWL CAFE')], 'trusted'],
  'Bank of America checking': [`Description,,Summary Amt.
Beginning balance as of 01/01/2026,,"1,500.00"
Total credits,,"2,000.00"
Total debits,,"-310.25"
Ending balance as of 02/04/2026,,"3,189.75"

Date,Description,Amount,Running Bal.
01/01/2026,Beginning balance as of 01/01/2026,,"1,500.00"
01/05/2026,"NORTHWIND DES:PAYROLL","2,000.00","3,500.00"
02/03/2026,"LANTERN ELECTRIC","-300.25","3,199.75"
02/04/2026,"FARE","-10.00","3,189.75"
`, 'checking', [into('2026-01-05', 200000, 'NORTHWIND DES:PAYROLL'), out('2026-02-03', 30025, 'LANTERN ELECTRIC'), out('2026-02-04', 1000, 'FARE')], 'verified'],
  'Bank of America card': [`Posted Date,Reference Number,Payee,Address,Amount
02/03/2026,24000000001,"PAPERLEAF OFFICE","PHOENIX AZ",-82.00
02/01/2026,24000000002,"PAYMENT - THANK YOU","",150.00
`, 'card', [out('2026-02-03', 8200, 'PAPERLEAF OFFICE'), into('2026-02-01', 15000, 'PAYMENT - THANK YOU')], 'trusted'],
  'Wells Fargo': [`"02/03/2026","-45.10","*","","PURCHASE AUTHORIZED ON 02/02 ORBIT GROCERY"
"02/01/2026","1500.00","*","","NORTHWIND DIR DEP"
"01/12/2026","-120.00","*","1042","CHECK # 1042"
`, 'checking', [out('2026-02-03', 4510, 'PURCHASE AUTHORIZED ON 02/02 ORBIT GROCERY'), into('2026-02-01', 150000, 'NORTHWIND DIR DEP'), out('2026-01-12', 12000, 'CHECK # 1042')], 'trusted'],
  'U.S. Bank': [`"Date","Transaction","Name","Memo","Amount"
"2026-02-03","DEBIT","ORBIT GROCERY","Download from usbank.com.","-15.49"
"2026-02-01","CREDIT","NORTHWIND PAYROLL","Download from usbank.com.","2500.00"
`, 'checking', [out('2026-02-03', 1549, 'ORBIT GROCERY'), into('2026-02-01', 250000, 'NORTHWIND PAYROLL')], 'stated'],
  'Capital One 360': [`Account Number,Transaction Description,Transaction Date,Transaction Type,Transaction Amount,Balance
1122,Debit Card Purchase - ORBIT GROCERY,02/03/26,Debit,21.00,888.83
1122,Deposit from NORTHWIND PAYROLL,02/01/26,Credit,504.48,909.83
`, 'checking', [out('2026-02-03', 2100, 'Debit Card Purchase - ORBIT GROCERY'), into('2026-02-01', 50448, 'Deposit from NORTHWIND PAYROLL')], 'stated'],
  'Citi card': [`Status,Date,Description,Debit,Credit,Member Name
Cleared,02/03/2026,"PAPERLEAF OFFICE",44.91,,MADEUP OWNER
Cleared,02/01/2026,"ONLINE PAYMENT, THANK YOU",,-768.12,MADEUP OWNER
`, 'card', [out('2026-02-03', 4491, 'PAPERLEAF OFFICE'), into('2026-02-01', 76812, 'ONLINE PAYMENT, THANK YOU')], 'stated'],
  'PNC': [`Date,Description,Withdrawals,Deposits,Balance
02/03/2026,"POS PURCHASE ORBIT GROCERY","$42.49",,"$1,057.51"
02/01/2026,"ACH CREDIT NORTHWIND PAYROLL",,"$500.00","$1,100.00"
`, 'checking', [out('2026-02-03', 4249, 'POS PURCHASE ORBIT GROCERY'), into('2026-02-01', 50000, 'ACH CREDIT NORTHWIND PAYROLL')], 'stated'],
};
for (const [name, [text, kind, expected, basis]] of Object.entries(FILES)) test(`${name}: day, direction and amount of every row are right`, () => {
  const r = read(text, kind); assert.deepEqual(rows(r), expected);
  assert.equal(r.accounts[0].directionBasis, basis);
  assert.ok(Object.hasOwn(KNOWN_SIGN_CONVENTIONS, r.signConvention), 'the Worker knows this sign rule');
});

test('a written check in a type column is money out', () => {
  const text = `Posted Date,Transaction Type,Check/Serial #,Description,Amount
01/29/2026,Debit,,"ORBIT GROCERY",($42.49)
01/15/2026,Check,1042,"CHECK",($120.00)
01/14/2026,Credit,,"NORTHWIND PAYROLL",$500.00
`;
  assert.deepEqual(rows(read(text)), [out('2026-01-29', 4249, 'ORBIT GROCERY'), out('2026-01-15', 12000, 'CHECK'), into('2026-01-14', 50000, 'NORTHWIND PAYROLL')]);
});

test('a file that contradicts the layout is refused, never read the wrong way round', () => {
  const chase = FILES['Chase checking'][0].replace(/,(-?)(\d+\.\d\d),([A-Z_]+),/g, (m, sign, n, type) => `,${sign ? '' : '-'}${n},${type},`);
  assert.match(read(chase).refusal, /contradicts itself/);
  const card = FILES['Chase card'][0].replace(/,(-?)(\d+\.\d\d),$/gm, (m, sign, n) => `,${sign ? '' : '-'}${n},`);
  assert.match(read(card, 'card').refusal, /contradicts itself/);
  const bofa = FILES['Bank of America checking'][0].replace(/,"(-?)([\d,]+\.\d\d)","/g, (m, sign, n) => `,"${sign ? '' : '-'}${n}","`);
  assert.match(read(bofa).refusal, /contradicts itself/);
  assert.match(read('Posted Date,Reference Number,Payee,Address,Amount\n25/01/2026,1,"PAPERLEAF","",-82.00\n03/02/2026,2,"PAPERLEAF","",-1.00\n', 'card').refusal, /month\/day\/year/);
});

test('names that are no bank layout still have to prove their sign', () => {
  assert.equal(read('Date,Description,Amount\n01/29/2026,ORBIT GROCERY,-42.49\n').ok, false);
  assert.equal(read('"01/28/2026","-45.10","","","ORBIT GROCERY"\n').ok, false);
  assert.equal(read('Date,Description,Debit,Credit\n01/02/2026,ORBIT GROCERY,42.49,\n').ok, false, 'day or month first is still unknown here');
});

test('row numbers point at the right line of the file', () => {
  const at = name => read(FILES[name][0]).accounts[0].transactions.map(t => t.locator);
  assert.deepEqual(at('Wells Fargo'), ['row 1', 'row 2', 'row 3']);
  assert.deepEqual(at('Bank of America checking'), ['row 8', 'row 9', 'row 10']); // empty lines are not counted, as before
  assert.deepEqual(at('Chase checking'), ['row 2', 'row 3', 'row 4', 'row 5']);
  assert.equal(read(FILES['Bank of America checking'][0]).accounts[0].ledgerBalanceMinor, 318975);
});
