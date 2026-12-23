import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { removeImportedAccount } from '../src/lib/fin-ledger-maintenance.js';

const now = '2026-12-22T12:00:00.000Z';
function statement(first,balance) {
  const rows = [first,30-first].map((n,i)=>`<STMTTRN><DTPOSTED>2026120${i+1}<TRNAMT>-${n}.00<FITID>item${i}<NAME>Supply${i}</STMTTRN>`).join('');
  return readBankExport(`<OFX><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>123<ACCTID>1111<ACCTTYPE>CHECKING</BANKACCTFROM>
    <BANKTRANLIST><DTSTART>20261201<DTEND>20261220${rows}</BANKTRANLIST>
    <LEDGERBAL><BALAMT>${balance}.00<DTASOF>20261220</LEDGERBAL></STMTRS></OFX>`,{name:'shop.ofx'});
}
for (const correction of ['postings','balance','during batch']) test('removal rechecks imported '+correction,async t=>{
  const f=await createProductFixture();
  t.after(()=>f.close());
  const original=statement(10,70);
  assert.ok(original.ok);
  const accountSlug=original.accounts[0].accountKey;
  const load=async data=>{
    const result=await importBankExport(f.env,data,{entitySlug:'shop',now});
    assert.equal(result.transactions,2);
    assert.equal(result.balance_snapshots,1);
  };
  await load(original);
  const preview=()=>removeImportedAccount(f.env,{accountSlug,now});
  const apply=plan=>removeImportedAccount(f.env,{accountSlug,now,approve:plan.plan_hash,dryRun:false});
  const old=await preview();
  assert.equal(old.blocked,false);
  assert.equal(old.out_minor,3000);
  if (correction==='during batch') {
    const batch=f.env.DB.batch;
    let entered=0;
    f.env.DB.batch=async statements=>{
      f.env.DB.batch=batch;
      entered++;
      await load(statement(10,90));
      return batch(statements);
    };
    await assert.rejects(apply(old),/malformed JSON|snapshot changed/i);
    assert.equal(entered,1);
    assert.equal(f.first('SELECT current_minor FROM fin_balance_snapshots').current_minor,9000);
    assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL').n,2);
    return;
  }
  await load(correction==='balance'?statement(10,90):statement(15,70));
  const fresh=await preview();
  assert.equal(fresh.out_minor,old.out_minor);
  assert.equal(f.first('SELECT current_minor FROM fin_balance_snapshots').current_minor,correction==='balance'?9000:7000);
  assert.equal(f.first('SELECT amount_minor FROM fin_transactions ORDER BY posted_on').amount_minor,correction==='postings'?1500:1000);
  const error=await apply(old).catch(e=>e);
  t.diagnostic('Active postings / balances after old approval = '+f.first('SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL').n
    +' / '+f.first('SELECT COUNT(*) n FROM fin_balance_snapshots').n);
  assert.match(error.message ?? '',/stale/);
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL').n,2);
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_balance_snapshots').n,1);
  assert.equal((await apply(fresh)).complete,true);
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions WHERE removed_at IS NULL').n,0);
});
