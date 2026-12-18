import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import worker from '../src/index.js';
import { queryMoney } from '../src/lib/money-query.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';
import * as cli from '../../brain.mjs';

const from = '2026-03-01', through = '2026-03-31';
const sql = 'SELECT account,direction,COUNT(*) n,SUM(amount_minor) cents FROM txn GROUP BY account,direction ORDER BY account,direction';
const query = (f, options = {}) => queryMoney(f.env, { sql, from, through, ...options },
  { now: () => Date.parse('2026-12-01T12:00:00Z') });
function account(f, mask) {
  for (const mode of ['manual','live']) {
    const slug = mode + mask;
    f.account(slug, { mask, mode });
    f.coverage(slug, '2026-01-01', '2026-12-31');
  }
  f.link('manual'+mask, 'live'+mask);
}
function post(f, id, slug, day, cents, extras = {}) {
  f.row(id, slug, cents, { day, direction:'outflow', memo:slug + ' posting', ...extras });
  if (slug.startsWith('live')) f.run("UPDATE fin_transactions SET provenance='feed',source_feed='synthetic-feed' WHERE txn_uid=?", id);
}
function march(f) {
  for (const [mask, copies, liveOnly] of [
    ['1111', [...Array.from({length:49}, (_,i)=>16000+i),21094], [...Array.from({length:18},(_,i)=>190000+i),222149]],
    ['2222', [80000,80810], [700000,710000,720000,771200]],
  ]) {
    account(f, mask);
    const m = 'manual'+mask, l = 'live'+mask;
    for (const cents of copies) post(f,m+cents,m,'2026-03-06',cents);
    for (const cents of [...copies,...liveOnly]) post(f,l+cents,l,'2026-03-09',cents);
    post(f,l+'deposit',l,'2026-03-11',28000,{direction:'inflow'});
    post(f,m+'credit',m,'2026-03-11',28100,{direction:'inflow'});
    post(f,m+'deposit',m,'2026-03-16',28000,{direction:'inflow'});
  }
}
async function decide(f, selector, flag) {
  f.env.ADMIN_KEY ??= randomBytes(24).toString('hex');
  let requests = 0;
  const receipt = await cli.cmdMoney(['feed-replaces','example.json','--account',selector,flag],{
    loadManifest: () => ({m:{brain:{domain:'brain.invalid'}}}), resolveAdminKey: () => f.env.ADMIN_KEY,
    fetchImpl: (url, init) => { requests++; return worker.fetch(new Request(url,init),f.env,{}); },
    write() {},
  });
  assert.equal(requests, 1);
  return receipt;
}
test('confirmed spending replaces only the linked March debits and undo restores both readers', async t=>{
  assert.equal(cli.supportSourceForCommand('money'),'brain-data-plane');
  const f=fixture(t); march(f);
  const before=await query(f);
  assert.equal(before.evidence.accounts.filter(a=>a.identity_basis==='owner_link').length,4);
  const direction=(r,d)=>r.rows.filter(x=>x.direction===d).map(x=>[x.n,x.cents]);
  assert.deepEqual(direction(before,'outflow'),[[119,5254842],[8,3222820]]);
  assert.equal(before.feed_replacement_notes.length,2);
  assert.match(before.feed_replacement_notes[0],/overlaps your live bank feed from 2026-03-04 through 2026-03-11\. Use only the bank feed for spending on those dates\? Yes \/ No$/);
  const ledger=async ()=>readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from,to:through});
  const beforeLedger=await ledger();
  for(const mask of ['1111','2222']) {
    const first=await decide(f,mask,'--yes');
    assert.equal(first.decided_by,'owner');
    assert.ok(Number.isFinite(Date.parse(first.decided_at)));
    assert.deepEqual(await decide(f,mask,'--yes'),first);
  }
  const after=await query(f);
  assert.deepEqual(direction(after,'outflow'),[[69,4448572],[6,3062010]]);
  assert.deepEqual(direction(after,'inflow'),direction(before,'inflow'));
  assert.equal(after.feed_replacement_notes.length,2);
  assert.match(after.feed_replacement_notes[0],/50 .*\$8,062\.70/);
  const confirmed=await ledger();
  for(const [slug,expected] of [['live1111',4448572],['live2222',3062010]]) {
    assert.equal(confirmed.filter(x=>x.direction==='outflow'&&x.effective_account_slug===slug).reduce((n,x)=>n+x.amount_minor,0),expected);
  }
  for(const mask of ['1111','2222']) await decide(f,mask,'--undo');
  const restored=await query(f);
  assert.deepEqual(restored.rows,before.rows);
  assert.deepEqual(restored.feed_replacement_notes,before.feed_replacement_notes);
  assert.deepEqual(await ledger(),beforeLedger);
});

test('confirmed spending uses each live debit once even when the earlier import is outside the read', async t=>{
  const f=fixture(t); account(f,'3333');
  const manual='manual3333', live='live3333';
  post(f,'second',manual,'2026-03-14',5000);
  post(f,'first',manual,'2026-03-04',5000);
  post(f,'bank',live,'2026-03-09',5000);
  post(f,'end',live,'2026-03-20',1200);
  const ids=async (start=from,end=through)=>{
    const r=await query(f,{from:start,through:end,sql:'SELECT txn_uid FROM txn ORDER BY txn_uid'});
    const ledger=await readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from:start,to:end});
    const uid=f.db.prepare('SELECT txn_uid FROM fin_transactions WHERE id=?');
    const result=r.rows.map(x=>x.txn_uid);
    assert.deepEqual(ledger.map(x=>uid.get(x.id).txn_uid).sort(),result);
    return result;
  };
  const before=await ids();
  assert.deepEqual(before,['bank','end','first','second']);
  await decide(f,live,'--yes');
  assert.deepEqual(await ids(),['bank','end','second']);
  assert.deepEqual(await ids('2026-03-14','2026-03-14'),['second']);
  assert.match((await query(f)).feed_replacement_notes[0],/1 old file entry \(\$50\.00\) was excluded.*1 entry \(\$50\.00\).*still counted/);
  post(f,'bank2',live,'2026-03-09',5000);
  assert.deepEqual(await ids(),['bank','bank2','end']);
  await decide(f,live,'--undo');
  assert.deepEqual(await ids(),['bank','bank2','end','first','second']);
});

test('a live debit already matching a file row beyond the agreed end cannot pay for another exclusion', async t=>{
  const f=fixture(t); account(f,'3333');
  post(f,'early','manual3333','2026-03-04',2000);
  post(f,'bank','live3333','2026-03-09',2000,{memo:'Known purchase'});
  await decide(f,'3333','--yes');
  post(f,'late','manual3333','2026-03-10',2000,{memo:'Known purchase'});
  const result=await query(f,{sql:'SELECT txn_uid FROM txn ORDER BY txn_uid'});
  assert.deepEqual(result.rows.map(x=>x.txn_uid),['bank','early']);
  const ledger=await readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from,to:through});
  assert.deepEqual(ledger.map(x=>x.posted_on),['2026-03-04','2026-03-09']);
});

test('linked feed decision respects the five-day lead, missing live postings, currency and frozen consent dates', async t=>{
  const f=fixture(t); account(f,'3333');
  const m='manual3333',l='live3333';
  post(f,'first',l,'2026-03-09',1234); post(f,'last',l,'2026-03-25',3456);
  for(const [id,day,cents] of [['early','03',1234],['lead','04',1234],['gap','17',2000],['hold','16',2010],['gone','17',2020],['other-currency','17',2030]]) {
    post(f,id,m,'2026-03-'+day,cents);
  }
  post(f,'pending',l,'2026-03-16',2010,{pending:1});
  post(f,'removed',l,'2026-03-17',2020);
  f.run("UPDATE fin_transactions SET removed_at=recorded_at,removal_reason='test' WHERE txn_uid='removed'");
  post(f,'eur',l,'2026-03-17',2030,{currency:'EUR'});
  await decide(f,'3333','--yes');
  post(f,'later-import',m,'2026-03-29',5000); post(f,'later-live',l,'2026-03-29',5000);
  const result=await query(f,{sql:'SELECT txn_uid FROM txn ORDER BY txn_uid'});
  assert.deepEqual(result.rows.map(x=>x.txn_uid),['early','eur','first','gap','gone','hold','last','later-import','later-live','other-currency']);
  assert.match(result.feed_replacement_notes.join('\n'),/4 .*\$80\.60.*only in (?:your|the) (?:old )?file/i);
  const narrow=await readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from:'2026-03-04',to:'2026-03-04'});
  assert.deepEqual(narrow,[]);
  const day=await query(f,{from:'2026-03-04',through:'2026-03-04',sql:'SELECT txn_uid FROM txn ORDER BY txn_uid'});
  assert.deepEqual(day.rows,[]);
  assert.match(day.feed_replacement_notes.join('\n'),/1 .*\$12\.34/);
});

test('ambiguous and stale links cannot inherit consent and unauthenticated choices cannot change it', async t=>{
  const f=fixture(t); account(f,'4444');
  post(f,'sale','manual4444','2026-03-08',900);
  post(f,'bank','live4444','2026-03-09',900);
  const before=await query(f);
  assert.equal(before.feed_replacement_notes.length,1);
  const address='https://brain.invalid/api/admin/fin/import-bank-export';
  const response=await worker.fetch(new Request(address,{method:'POST',body:JSON.stringify({
    action:'feed-replaces',account:'4444',undo:false})}),{...f.env,ADMIN_KEY:randomBytes(24).toString('hex')},{});
  assert.ok([401,403].includes(response.status));
  assert.equal(f.db.prepare('SELECT feed_replaces_decided_at FROM fin_account_links').get().feed_replaces_decided_at,null);
  f.account('other-manual',{mode:'manual',mask:'4444'}); f.account('other-live',{mask:'4444'});
  f.link('other-manual','other-live');
  const start=f.calls.length;
  await assert.rejects(()=>decide(f,'4444','--yes'),/one current account link/);
  assert.ok(f.calls.slice(start).some(sql=>sql.includes('mq_feed_span')));
  await decide(f,'manual4444','--yes');
  assert.deepEqual((await query(f)).rows.map(r=>r.cents),[900]);
  f.run("UPDATE fin_accounts SET institution='Reassigned bank' WHERE account_slug='live4444'");
  const stale=await query(f);
  assert.deepEqual(stale.rows.map(r=>r.cents),[1800]);
  assert.equal(stale.feed_replacement_notes,undefined);
});

test('a same-word manual observation on the live account is not bank evidence',async t=>{
 const f=fixture(t);f.account('manual',{mode:'manual'});f.account('live');f.link('manual','live');
 for(const a of ['manual','live'])f.coverage(a,'2026-01-01','2026-06-30');
 for(const day of ['01','26']){
 f.row('bank-'+day,'live',6023,{day:'2026-05-'+day,direction:'outflow'});
 f.run("UPDATE fin_transactions SET provenance='feed',source_feed='synthetic' WHERE txn_uid=?",'bank-'+day);}
 for(const a of ['manual','live'])f.row(a+'entry',a,1001,{day:'2026-05-10',direction:'outflow',memo:'Same description'});
 await decide(f,'live','--yes');
 const r=await queryMoney(f.env,{from:'2026-05-10',through:'2026-05-10',sql:'SELECT txn_uid FROM txn ORDER BY txn_uid'});
 assert.match(r.feed_replacement_notes[0],/only in the file/);
 const l=await readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from:'2026-05-10',to:'2026-05-10'});
 assert.deepEqual([r.rows.length,l.length],[2,2]);
});

test('a named tenant never sees a second tenant’s overlap question on the same slugs',async t=>{
 const f=fixture(t);
 for (const [slug,mode] of [['manual','manual'],['live','live']]) f.account(slug,{mode});
 f.row('old','manual',3300,{day:'2026-03-05',direction:'outflow'});
 f.row('bank','live',3300,{day:'2026-03-09',direction:'outflow'});
 f.run("UPDATE fin_transactions SET provenance='feed',source_feed='fixture' WHERE txn_uid='bank'");
 f.link('manual','live');
 for (const table of ['fin_entities','fin_accounts','fin_transactions']){
  const cols=f.db.prepare('PRAGMA table_info('+table+')').all().map(x=>x.name).filter(x=>x!=='id');
  f.run('INSERT INTO '+table+'('+cols.join(',')+") SELECT "+cols.map(x=>x==='tenant_id'?"'second'":x).join(',')+" FROM "+table+" WHERE tenant_id='primary'");
 }
 f.run("UPDATE fin_accounts SET label='Other household' WHERE tenant_id='second'");
 const members=f.db.prepare("SELECT * FROM fin_accounts WHERE tenant_id='second' ORDER BY feed_mode DESC").all();
 assert.deepEqual(members.map(x=>x.feed_mode),['manual','live']);
 f.run("INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at) VALUES('second','manual','live',?,?,?)",JSON.stringify(members.map(accountLinkIdentity)),'b'.repeat(64),'2026-03-31');
 const r=await queryMoney(f.env,{from:'2026-03-01',through:'2026-03-31',sql:"SELECT tenant_id,SUM(amount_minor) n FROM txn WHERE tenant_id='primary' GROUP BY tenant_id"});
 assert.deepEqual(r.rows.map(x=>x.tenant_id),['primary']);assert.ok(r.feed_replacement_notes.length>0);
 assert.equal(r.feed_replacement_notes.length,1);
 assert.doesNotMatch(r.feed_replacement_notes[0],/Other household/);
});

test('currency comes from each posting and separate currencies are never added in the note',async t=>{
 const f=fixture(t);f.account('manual',{mode:'manual'});f.account('live');f.link('manual','live');
 for(const slug of ['manual','live']){
  f.coverage(slug,'2026-03-01','2026-03-31');
  for(const currency of ['USD','EUR'])
   f.row(slug+currency,slug,1000,{day:slug==='live'?'2026-03-09':'2026-03-05',currency,direction:'outflow',memo:slug});
 }
 f.run("UPDATE fin_transactions SET provenance='feed',source_feed='fixture' WHERE account_slug='live'");
 const args={from:'2026-03-01',through:'2026-03-31',sql:'SELECT currency,SUM(amount_minor) n FROM txn GROUP BY currency ORDER BY currency'};
 const before=await queryMoney(f.env,args);assert.deepEqual(before.rows.map(x=>x.n),[2000,2000]);assert.equal(before.feed_replacement_notes.length,1);
 await decide(f,'live','--yes');
 const after=await queryMoney(f.env,args);
 const ledger=await readEffectiveTransactions(f.env,await readEffectiveAccounts(f.env),{from:args.from,to:args.through});
 assert.deepEqual([after.rows.map(x=>x.n),ledger.length],[[1000,1000],2]);
 assert.equal(after.feed_replacement_notes.length,1);
 assert.match(after.feed_replacement_notes[0],/\$10\.00/);assert.match(after.feed_replacement_notes[0],/EUR 10\.00/);
});
