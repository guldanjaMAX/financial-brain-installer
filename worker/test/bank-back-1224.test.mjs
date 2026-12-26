// BANKBACK-1224. An owner removes a bank and later brings it back. The bank
// then lists every old payment again under new ids, so only the facts of a
// payment can say that it is already saved. Every name and amount is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { seedOwnedEntity } from './product-contract-fixture.mjs';
import { fixture, route, jsonRoute, start, randomKey } from './bank-replacement-fixture.mjs';
import { syncPlaidItem } from '../src/lib/plaid-bank-feed.js';
import { assignPlaidAccountEntity } from '../src/lib/plaid-account-entities.js';
import { stageReplacement } from '../src/lib/plaid-item-replacement.js';
import { replacementPage } from '../src/lib/bank-replacement-page.js';

const ambientFetch=globalThis.fetch;let forbiddenFetches=0;
test.before(()=>{globalThis.fetch=async()=>{forbiddenFetches++;throw Error('Ambient endpoint contact forbidden.');};});
test.after(()=>{globalThis.fetch=ambientFetch;assert.equal(forbiddenFetches,0);});

const FIRST_SYNC='2026-11-10T12:00:00.000Z';
const ACCOUNTS=[{key:'checking',name:'Example checking',mask:'1234'},{key:'savings',name:'Example savings',mask:'5678'}];
const pay=(date,amount,name='Example Store',extra={})=>({account:'checking',date,amount,name,pending:false,...extra});
const day=n=>new Date(Date.UTC(2025,0,1+n)).toISOString().slice(0,10);

// One made-up bank. `id` changes on every new sign-in, as it does at Plaid.
function serve(f,id,payments,{accounts=1}={}) {
  f.currentItem=id;
  f.list=payments.map((p,i)=>({transaction_id:`${id}-payment-${i}`,account_id:`${id}-${p.account}`,amount:p.amount,iso_currency_code:'USD',
    date:p.date,pending:p.pending,name:p.name,merchant_name:p.merchant ?? null,pending_transaction_id:null}));
  f.modified=[];f.removed=[];
  f.fetchImpl=async(url,init)=>{
    const path=new URL(url).pathname,body=JSON.parse(init.body);
    if(path==='/link/token/create') return Response.json({link_token:crypto.randomUUID(),expiration:'2026-11-14T13:00:00.000Z'});
    if(path==='/item/public_token/exchange') return Response.json({item_id:id,access_token:crypto.randomUUID()});
    if(path==='/item/get') return Response.json({item:{item_id:id,institution_id:'institution-healthy',error:null}});
    if(path==='/item/remove') return Response.json({removed:true,request_id:'example'});
    if(path==='/accounts/get') return Response.json({accounts:ACCOUNTS.slice(0,accounts).map(a=>({account_id:`${id}-${a.key}`,name:a.name,mask:a.mask,
      type:'depository',subtype:a.key,balances:{iso_currency_code:'USD',current:'50.00',available:'45.00'}}))});
    assert.equal(path,'/transactions/sync');
    const from=Number(String(body.cursor || '').split(':')[1] || 0),added=f.list.slice(from,from+body.count);
    return Response.json({added,modified:f.modified.splice(0),removed:f.removed.splice(0),next_cursor:`${id}:${from+added.length}:${f.turn=(f.turn || 0)+1}`,
      has_more:from+added.length<f.list.length,transactions_update_status:'HISTORICAL_UPDATE_COMPLETE'});
  };
}
async function savedBank(payments,options={}) {
  const f=await fixture();seedOwnedEntity(f,'owned','Example business');
  // D1 refuses a text over 2,000,000 bytes; the SQLite of these tests does not.
  const prepare=f.env.DB.prepare.bind(f.env.DB);f.widest=0;
  const measure=s=>({...s,bind:(...values)=>{for(const v of values)if(typeof v==='string')f.widest=Math.max(f.widest,Buffer.byteLength(v));return measure(s.bind(...values));}});
  f.env.DB.prepare=sql=>measure(prepare(sql));
  serve(f,'healthy',payments,options);
  const sync=()=>syncPlaidItem(f.env,'healthy',{fetchImpl:f.fetchImpl,now:FIRST_SYNC});
  assert.equal((await sync()).status,'assignment_required');
  for(const [i,a] of f.rows("SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='healthy'").entries())
    await assignPlaidAccountEntity(f.env,{request_id:'example-assignment-'+i,account_ref:a.account_ref,entity_slug:'owned'},{now:FIRST_SYNC});
  let done;
  for(let turn=0;turn<4 && !done?.ok;turn++)done=await sync();
  assert.equal(done.ok,true,JSON.stringify(done));
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,payments.length,'every payment is saved once');
  return f;
}
// A bank goes away when its owner removes it, or when its saved sign-in can no longer
// be read. The new Settings page brings back both; an earlier version only the second.
const WAYS=['unreadable'];
const leave=async(f,ref,way=WAYS[0])=>{
  if(way==='removed') return assert.equal((await route(f,'/api/bank-feed/disconnect',{item_ref:ref})).status,200);
  f.env.BANK_FEED_WRAPPING_KEY_V2=randomKey();
  f.raw('UPDATE plaid_item_replacements SET publishing=1'); // the fence against late writers
  f.raw("UPDATE bank_feed_items SET status='error',status_detail='Needs attention' WHERE item_ref=?",ref);
  f.raw('UPDATE plaid_item_replacements SET publishing=0');
};
const live=f=>f.rows(`SELECT id,account_slug,posted_on,direction,amount_minor,description,pending,external_id FROM fin_transactions
  WHERE removed_at IS NULL AND superseded_by_id IS NULL ORDER BY id`);
const totals=f=>f.rows(`SELECT account_slug,direction,COUNT(*) n,SUM(amount_minor) minor FROM fin_transactions
  WHERE pending=0 AND removed_at IS NULL AND superseded_by_id IS NULL GROUP BY account_slug,direction ORDER BY account_slug,direction`);
const mappings=(f,id)=>f.rows("SELECT account_slug,mask FROM fin_accounts WHERE superseded_by_id IS NULL AND source_feed LIKE 'bank-feed:%' ORDER BY account_slug")
  .map(a=>({account_slug:a.account_slug,provider_id:`${id}-${ACCOUNTS.find(k=>k.mask===a.mask).key}`,confirm:true}));
async function comeBack(f,ref,id,payments,options={}) {
  serve(f,id,payments,options);
  const op=await start(f,ref);
  let pages=0;
  do { await jsonRoute(f,'stage',{operation_ref:op});pages++; }
  while(f.first('SELECT state FROM plaid_item_replacements WHERE operation_ref=?',op).state==='candidate_staged');
  const plan=await jsonRoute(f,'review',{operation_ref:op,mappings:mappings(f,id)});
  assert.equal(plan.decisions.length,payments.length);
  return {op,plan,pages};
}
async function approve(f,{op,plan},id) {
  const done=await jsonRoute(f,'activate',{operation_ref:op,mappings:mappings(f,id),approve:plan.plan_hash,expires_at:plan.expires_at});
  assert.equal(done.state,'active');return done;
}
async function said(f,id,count) {
  const words=(await (await route(f,'/api/bank-feed/status')).json()).connections.find(b=>b.item_ref===id).owner_state?.detail;
  if(words!==undefined) count ? assert.ok(words.includes(count+' payment waits for your review.'),words) : assert.doesNotMatch(words,/review/);
}
async function waits(f,op,id,count) {
  assert.equal((await (await route(f,'/api/bank-feed/replacement/status?operation_ref='+op)).json()).open_review_count,count);
  await said(f,id,count);
}
const waiting=plan=>plan.decisions.filter(d=>d.action==='review');

// The bank adds a merchant to some payments. That is the name the owner sees.
const history=count=>Array.from({length:count},(_,i)=>pay(day(i),`${1+i%37}.${String(i%100).padStart(2,'0')}`,'Example Store '+i%11,i%3?{}:{merchant:'Example Merchant '+i%5}));
const after={removed:'was removed',unreadable:'lost its sign-in'};
for(const way of WAYS) for(const count of [1,2,600]) test(`a bank that ${after[way]} and comes back with the same ${count} payment${count===1?'':'s'} needs no review and adds nothing`,async t=>{
  const f=await savedBank(history(count));t.after(()=>f.close());
  const rows=live(f),before=totals(f);
  await leave(f,'healthy',way);
  assert.deepEqual(totals(f),before,'a bank that goes away keeps every saved payment');
  const back=await comeBack(f,'healthy','back',history(count));
  assert.equal(back.plan.unresolved,0,`${back.plan.unresolved} of ${count} old payments wait for review`);
  assert.equal(back.plan.ready,true);
  assert.equal((await approve(f,back,'back')).open_review_count,0);
  assert.deepEqual(totals(f),before,'the totals are the same to the cent');
  assert.deepEqual(live(f),rows,'every payment is still the very row that was saved');
  await waits(f,back.op,'back',0);
  assert.ok(f.widest<2_000_000,`one text of ${f.widest} bytes`);
});

test('two equal payments on one day come back as two, never as one and never as four',async t=>{
  const twins=[pay('2026-10-05','4.50','Example Coffee'),pay('2026-10-05','4.50','Example Coffee')];
  const f=await savedBank(twins);t.after(()=>f.close());
  const rows=live(f),before=totals(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',twins);
  assert.equal(back.plan.unresolved,0);
  assert.deepEqual(back.plan.decisions.map(d=>d.old_row_id).sort(),rows.map(r=>r.id),'each saved payment is used once');
  await approve(f,back,'back');
  assert.deepEqual(live(f),rows);assert.deepEqual(totals(f),before);
});

test('an equal payment more than was saved waits for review and is not added',async t=>{
  const one=pay('2026-10-05','4.50','Example Coffee');
  const f=await savedBank([one]);t.after(()=>f.close());
  const rows=live(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',[one,one]);
  assert.deepEqual(back.plan.decisions.map(d=>d.action),['duplicate','review']);
  assert.equal(back.plan.decisions[1].saved_occurrences.length,1,'the owner still sees the saved payment it looks like');
  await approve(f,back,'back');
  assert.deepEqual(live(f),rows);
  await waits(f,back.op,'back',1);
});

test('one equal payment fewer than was saved removes nothing',async t=>{
  const one=pay('2026-10-05','4.50','Example Coffee');
  const f=await savedBank([one,one]);t.after(()=>f.close());
  const rows=live(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',[one]);
  assert.equal(back.plan.unresolved,0);
  await approve(f,back,'back');
  assert.deepEqual(live(f),rows);
});

for(const [what,change] of [['amount',{amount:'48.00'}],['day',{date:'2026-10-06'}],['name',{name:'Example Garage'}],['direction',{amount:'-40.00'}]])
  test(`a payment whose ${what} changed while the bank was away waits for review; the others do not`,async t=>{
    const saved=[pay('2026-10-04','12.00'),pay('2026-10-05','40.00','Example Diner'),pay('2026-10-07','9.99')];
    const f=await savedBank(saved);t.after(()=>f.close());
    const rows=live(f),before=totals(f);
    await leave(f,'healthy');
    const back=await comeBack(f,'healthy','back',saved.map((p,i)=>i===1?{...p,...change}:p));
    assert.deepEqual(back.plan.decisions.map(d=>d.action),['duplicate','review','duplicate']);
    await approve(f,back,'back');
    assert.deepEqual(live(f),rows,'nothing is added, changed or taken away without the owner');
    assert.deepEqual(totals(f),before);
    await waits(f,back.op,'back',1);
  });

test('a pending payment that posted while the bank was away waits for review',async t=>{
  const saved=[pay('2026-11-09','30.00','Example Fuel',{pending:true})];
  const f=await savedBank(saved);t.after(()=>f.close());
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',[pay('2026-11-09','30.00','Example Fuel')]);
  assert.equal(waiting(back.plan).length,1);
});

test('a purchase and its refund on one day, and the same payment in two accounts, each find their own row',async t=>{
  const saved=[pay('2026-10-05','25.00'),pay('2026-10-05','-25.00'),pay('2026-10-05','25.00','Example Store',{account:'savings'})];
  const f=await savedBank(saved,{accounts:2});t.after(()=>f.close());
  const rows=live(f),before=totals(f);
  assert.equal(before.length,3);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',[...saved].reverse(),{accounts:2});
  assert.equal(back.plan.unresolved,0);
  for(const d of back.plan.decisions) {
    const row=rows.find(r=>r.id===d.old_row_id);
    assert.deepEqual([d.account_slug,d.direction],[row.account_slug,row.direction]);
  }
  await approve(f,back,'back');
  assert.deepEqual(live(f),rows);assert.deepEqual(totals(f),before);
});

test('a payment made while the bank was away is added once, beside the old ones',async t=>{
  const saved=history(3);
  const f=await savedBank(saved);t.after(()=>f.close());
  const rows=live(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',[...saved,pay('2026-11-12','77.77','Example Hardware')]);
  assert.deepEqual(back.plan.decisions.map(d=>d.action),['duplicate','duplicate','duplicate','admit']);
  await approve(f,back,'back');
  assert.deepEqual(live(f).slice(0,3),rows);
  assert.deepEqual(live(f).slice(3).map(r=>[r.posted_on,r.amount_minor]),[['2026-11-12',7777]]);
});

test('a bank removed and brought back twice still holds every payment once',async t=>{
  const saved=[...history(5),pay('2026-10-05','4.50'),pay('2026-10-05','4.50')];
  const f=await savedBank(saved);t.after(()=>f.close());
  const rows=live(f),before=totals(f);
  await leave(f,'healthy');
  await approve(f,await comeBack(f,'healthy','back',saved),'back');
  await leave(f,'back');
  const again=await comeBack(f,'back','again',saved);
  assert.equal(again.plan.unresolved,0);
  await approve(f,again,'again');
  assert.deepEqual(live(f),rows);assert.deepEqual(totals(f),before);
});

test('after the return a correction reaches the payment that was saved, not a copy',async t=>{
  const saved=[pay('2026-10-05','40.00','Example Diner')];
  const f=await savedBank(saved);t.after(()=>f.close());
  const [row]=live(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',saved);
  await approve(f,back,'back');
  f.modified=[{...f.list[0],amount:'48.00'}];
  await stageReplacement(f.env,{operationRef:back.op,fetchImpl:f.fetchImpl,autoAdmit:true,now:'2026-11-14T18:00:00.000Z'});
  const plan=await jsonRoute(f,'review',{operation_ref:back.op,mappings:mappings(f,'back')});
  assert.deepEqual(waiting(plan).map(d=>[d.amount_minor,d.saved_occurrences.map(o=>o.id)]),[[4800,[row.id]]]);
  assert.deepEqual(live(f),[row],'the correction waits for the owner');
});

test('payments left waiting by an earlier version settle at the next sync',async t=>{
  const saved=[pay('2026-10-04','12.00'),pay('2026-10-05','40.00','Example Diner')];
  const f=await savedBank(saved);t.after(()=>f.close());
  const rows=live(f);
  await leave(f,'healthy');
  const back=await comeBack(f,'healthy','back',saved.slice(0,1));
  await approve(f,back,'back');
  // The journal of a bank that came back before this repair: listed, never decided.
  const {payload_json}=f.first('SELECT payload_json FROM plaid_replacement_events WHERE operation_ref=?',back.op);
  const left={...JSON.parse(payload_json),id:'back-left',date:'2026-10-05',decimal:'40.00',amount:4000,name:'Example Diner'};
  f.raw(`INSERT INTO plaid_replacement_events (tenant_id,operation_ref,revision,event_index,provider_id,provider_account_id,payload_json,digest)
    VALUES ('primary',?,1,900,'back-left','back-checking',?,'example')`,back.op,JSON.stringify(left));
  await said(f,'back',1);
  f.list=[];
  await stageReplacement(f.env,{operationRef:back.op,fetchImpl:f.fetchImpl,autoAdmit:true,now:'2026-11-14T18:00:00.000Z'});
  await waits(f,back.op,'back',0);
  assert.deepEqual(live(f),rows);
});

// The page itself, run against the same made-up bank and database.
async function openPage(f,op) {
  const html=await replacementPage().text(),script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const element=tag=>({tag,children:[],textContent:'',value:'',append(...c){this.children.push(...c);},replaceChildren(){this.children=[];}});
  const known=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,element(id)]));
  await runInNewContext(script,{URLSearchParams,location:{search:'?item_ref=healthy&operation_ref='+op},sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}},
    document:{getElementById:id=>known.get(id),createElement:element,querySelectorAll:()=>[],createTextNode:textContent=>({textContent,children:[]})},
    fetch:(url,options)=>route(f,url,options.body && JSON.parse(options.body))});
  const every=node=>[node,...node.children.flatMap(every)];
  const seen=()=>every(known.get('content'));
  return {message:()=>known.get('message').textContent,texts:()=>seen().map(e=>e.textContent).filter(Boolean),
    boxes:()=>seen().filter(e=>e.type==='checkbox'),questions:()=>seen().filter(e=>e.tag==='label' && e.textContent==='Decision').length,
    press:name=>seen().find(e=>e.tag==='button' && e.textContent===name).onclick()};
}
test('the page tells the owner that the old payments are saved and asks only about the one that changed',async t=>{
  const saved=history(12);
  for(const [list,asked,kept] of [[saved,0,'12 payments are already saved. You do not need to check them.'],
    [saved.map((p,i)=>i===4?{...p,amount:'99.00'}:p),1,'11 payments are already saved. You do not need to check them.'],
    [saved.slice(0,1),0,'1 payment is already saved. You do not need to check it.']]) {
    const f=await savedBank(saved);t.after(()=>f.close());
    await leave(f,'healthy');
    const {op}=await comeBack(f,'healthy','back',list),page=await openPage(f,op);
    for(const box of page.boxes()){box.checked=true;box.onchange();}
    await page.press('Check these choices');
    assert.ok(page.texts().includes(kept),page.texts().join(' | '));
    assert.equal(page.questions(),asked);
    assert.equal(page.texts().filter(line=>/^\d{4}-\d\d-\d\d · .* · /.test(line)).length,asked,'only a payment that asks something is listed');
    await page.press(asked?'Save reviewed activity and keep 1 items open':'Confirm handover and keep history');
    assert.match(page.message(),asked?/ 1 saved activity items need review;/:/ No payment needs your review\./);
    assert.equal(live(f).length,12);
  }
});
