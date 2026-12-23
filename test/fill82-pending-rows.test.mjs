// A row the bank still calls pending is left out and named. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBankExport } from '../ingest/bank-export.mjs';
import { cmdImportBank } from '../brain.mjs';
const HEAD = 'Status,Date,Description,Debit,Credit,Member Name\n';
const FILE = `${HEAD}Pending,11/30/2026,"BLUE DOOR COFFEE",8.78,,MADEUP OWNER
Cleared,11/29/2026,"PAPERLEAF OFFICE",44.91,,MADEUP OWNER
Pending,11/29/2026,"HARBOR FUEL",31.00,,MADEUP OWNER
Cleared,11/13/2026,"ONLINE PAYMENT, THANK YOU",,-768.12,MADEUP OWNER
`;
const read = text => readBankExport(Buffer.from(text), { name: 'made-up.csv', format: 'csv', accountHint: { accountKey: 'made-up', accountKind: 'card' } });

test('pending rows are left out and counted; the others keep their line numbers', () => {
  const [account] = read(FILE).accounts;
  assert.deepEqual(account.transactions.map(t => [t.locator, t.postedOn, t.amountMinor]), [['row 3', '2026-11-29', 4491], ['row 5', '2026-11-13', 76812]]);
  assert.equal(account.pendingLeftOut, 2); assert.equal(account.periodEnd, '2026-11-29');
});
test('a file with pending rows only is refused in plain words', () => {
  assert.match(read(`${HEAD}Pending,11/30/2026,"BLUE DOOR COFFEE",8.78,,MADEUP OWNER\n`).refusal ?? '', /still pending at the bank/);
});
test('the word pending in a payment text changes nothing', () => {
  const r = read('Date,Description,Debit,Credit\n2026-11-30,PENDING,8.78,\n2026-11-29,PAPERLEAF,1.00,\n');
  assert.equal(r.accounts[0].transactions.length, 2); assert.ok(!r.accounts[0].pendingLeftOut);
});
test('the helper sees how many rows were left out', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'fill82-pending-')), path = join(folder, 'citi.csv'), said = [], log = console.log;
  writeFileSync(path, FILE); console.log = (...a) => said.push(a.join(' '));
  try { await cmdImportBank({}, 'made-up.json', { file: path, account: 'made-up', 'account-kind': 'card', 'dry-run': true }); } finally { console.log = log; rmSync(folder, { recursive: true, force: true }); }
  assert.match(said.join('\n'), /2 line\(s\) are still pending at the bank and were left out/);
});
