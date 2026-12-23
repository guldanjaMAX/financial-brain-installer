import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';

// Synthetic accounts read through SimpleFIN: the bank gives no account number field, only digits inside the label.
const LIVE = [['shop','checking','Shop Checking ...7001'],['reserve','savings','Reserve Savings ...7002'],
  ['home','checking','Home Checking ...7003'],['plastic','card','Shop Card ...7004']];
function money(t, rows, { extra = [], file = false } = {}) {
  const f = fixture(t);
  for (const [slug,kind,label] of [...LIVE,...extra]) {
    f.account(slug,{kind,mask:null});
    f.run("UPDATE fin_accounts SET label=?,provenance='feed',source_feed='synthetic' WHERE account_slug=?",label,slug);
    f.coverage(slug,'2026-01-01','2026-12-31');
  }
  if (file) { f.account('oldfile',{mode:'manual',mask:'7009'});f.coverage('oldfile','2026-01-01','2026-12-31'); }
  for (const [uid,slug,cents,day,direction,memo] of rows) f.row(uid,slug,cents,{day,direction,memo});
  f.run("UPDATE fin_transactions SET provenance='feed',source_provider='simplefin',source_feed='synthetic' WHERE account_slug<>'oldfile'");
  return f.query('SELECT sum(income_minor) AS income,sum(expense_minor) AS spending FROM txn').then(([r]) => r);
}
const pay = (memo = 'ANY ISSUER PAYMENT ...7004', ack = 'PAYMENT THANK YOU') => [
  ['pay','shop',41200,'2026-10-05','outflow',memo],['ack','plastic',41200,'2026-10-05','inflow',ack]];

test('the same amount moved on through three own accounts is neither income nor spending', async t => {
  assert.deepEqual(await money(t, [
    ['a1','reserve',90000,'2026-10-05','outflow','ONLINE TRANSFER TO CHECKING ...7001'],
    ['a2','shop',90000,'2026-10-05','inflow','ONLINE TRANSFER FROM SAVINGS ...7002'],
    ['b1','shop',90000,'2026-10-06','outflow','ONLINE TRANSFER TO CHECKING ...7003'],
    ['b2','home',90000,'2026-10-06','inflow','ONLINE TRANSFER FROM CHECKING ...7001'],
  ]), {income:0,spending:0});
});
test('a payment that names the connected card by its digits is not spending', async t => {
  assert.deepEqual(await money(t, pay()), {income:0,spending:0});
});
test('one leg may come from a bank file whose account number is recorded', async t => {
  assert.deepEqual(await money(t, [
    ['c1','oldfile',80000,'2026-10-05','outflow','ONLINE TRANSFER TO CHECKING ...7003 CONF# 5550001'],
    ['c2','home',80000,'2026-10-05','inflow','ONLINE TRANSFER FROM CHECKING ...7009'],
  ], {file:true}), {income:0,spending:0});
});
test('a purchase of the same amount beside a settled transfer remains spending', async t => {
  const r = await money(t, [
    ['d1','shop',70000,'2026-10-05','outflow','ONLINE TRANSFER TO CHECKING ...7003'],
    ['d2','home',70000,'2026-10-05','inflow','ONLINE TRANSFER FROM CHECKING ...7001'],
    ['d3','shop',70000,'2026-10-06','outflow','CORNER HARDWARE STORE'],
  ]);
  assert.equal(r.spending,70000,'the shop purchase of the same amount remains spending');
});
test('a payment to another card, a fee, an outside payee or two cards with the same digits stays spending', async t => {
  for (const [rows,options] of [[pay('ANY ISSUER PAYMENT ...7099')],[pay('ANY ISSUER PAYMENT FEE ...7004')],
    [pay('CUSTOMER INVOICE ...7004')],[pay(),{extra:[['twin','card','Other Card ...7004']]}]])
    assert.equal((await money(t,rows,options)).spending,41200,rows[0][5]);
});
