import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { discoverPlaidAccountAssignments } from '../src/lib/plaid-account-entities.js';
import { syncPlaidItem, plaidFeedStatus } from '../src/lib/plaid-bank-feed.js';
import { claimPlaidSyncLease, releasePlaidSyncLease, runPlaidSyncBatch } from '../src/lib/plaid-sync-lease.js';
import { refreshDailyBankFeed } from '../../operations/bank-feed-daily.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const stamp = new Date(NOW).toISOString();
async function fixture(t) {
  t.mock.method(Date, 'now', () => NOW);
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:'plaid', BANK_FEED_ENV:'production',
    BANK_FEED_CLIENT_ID:'fixture-client', BANK_FEED_SECRET:'fixture-production-secret',
    BANK_FEED_SANDBOX_SECRET:'fixture-sandbox-secret', BANK_FEED_WRAPPING_KEY_V2:`v2.${'A'.repeat(43)}`}});
  t.after(() => f.close());
  f.sqlite.function('unixepoch', {varargs:true}, () => NOW / 1000);
  seedOwnedEntity(f, 'fixture-business', 'Synthetic business');
  f.items = new Map(); f.calls = [];
  f.provider = async (url, init) => {
    const u = new URL(url), body = JSON.parse(init.body);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, 'POST');
    assert.ok(['/accounts/get','/transactions/sync'].includes(u.pathname), 'refresh has read-only provider access');
    const item = f.items.get(body.access_token); assert.ok(item);
    f.calls.push({path:u.pathname, item:item.ref, cursor:body.cursor});
    assert.equal(u.origin, `https://${item.environment}.plaid.com`);
    assert.equal(body.secret, `fixture-${item.environment}-secret`);
    if (item.error) return Response.json({error_code:item.error}, {status:item.error === 'ITEM_LOGIN_REQUIRED' ? 400 : 429,
      headers:{'Retry-After':'600'}});
    if (u.pathname === '/accounts/get') return Response.json({accounts:[item.account]});
    return Response.json({added:body.cursor === item.next ? [] : [{transaction_id:'txn-'+item.ref, account_id:item.account.account_id,
      amount:'8.25',iso_currency_code:'USD',date:'2026-12-03',pending:false,name:'Synthetic purchase'}],
      modified:[],removed:[],next_cursor:item.next,has_more:false,transactions_update_status:'HISTORICAL_UPDATE_COMPLETE'});
  };
  return f;
}
async function seed(f, ref, environment = 'production') {
  const sealed = await encryptAccessReference(f.env, 'fixture-access-'+ref);
  f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at,cursor)
    VALUES ('primary',?,?,?,?,?,'connected',?,'origin')`,ref,sealed.ciphertext,sealed.iv,sealed.keyVersion,environment,stamp);
  const item = {ref,environment,next:'next-'+ref, account:{account_id:'account-'+ref,name:'Synthetic account',mask:'1234',
    type:'depository',subtype:'checking',balances:{current:'100.00',available:'100.00',iso_currency_code:'USD'}}};
  f.items.set('fixture-access-'+ref,item);
  await discoverPlaidAccountAssignments(f.env,{itemRef:ref,accounts:[{providerAccountId:item.account.account_id}],at:stamp});
  f.raw("UPDATE plaid_account_entity_assignments SET entity_slug='fixture-business',assigned_at=? WHERE item_ref=?",stamp,ref);
  return item;
}
async function scheduled(f) {
  const jobs=[];
  await f.worker.scheduled({cron:'*/15 * * * *'},f.env,{waitUntil:p=>jobs.push(p)});
  assert.equal(jobs.length,1,'the real scheduled entry reached waitUntil'); await Promise.all(jobs);
}
async function switchOwner(f, ref, mode, headers) {
  return f.post('/api/bank-feed/refresh-owner',{item_ref:ref,mode},headers ?? await f.ownerHeaders());
}

test('each saved Item selects its own environment and secret through the existing sync engine',async t=>{
  const f=await fixture(t), item=await seed(f,'sandbox-item','sandbox');
  const result=await syncPlaidItem(f.env,item.ref,{fetchImpl:f.provider,now:stamp});
  assert.equal(result.ok,true,JSON.stringify(result)); assert.equal(f.calls.length,2);
  assert.equal(f.first('SELECT amount_minor FROM fin_transactions').amount_minor,825);
});

test('cloud scheduled path owns refresh; unchanged PC daily becomes a health check; return resumes the same cursor',async t=>{
  const f=await fixture(t),item=await seed(f,'cloud-item');
  t.mock.method(globalThis,'fetch',f.provider);
  await scheduled(f);
  assert.equal(f.calls.length,2); assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,1);
  const request=(url,init)=>f.worker.fetch(new Request(url,init),f.env,{waitUntil(){}});
  const daily=await refreshDailyBankFeed({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request,now:()=>NOW});
  assert.equal(daily.complete,true,JSON.stringify(daily)); assert.equal(f.calls.length,2);
  const status=await plaidFeedStatus(f.env,{now:stamp});
  assert.equal(status.connections[0].refresh_owner,'cloud');
  assert.match(status.connections[0].refresh_status_line,/computer can be off/i);
  const returned=await switchOwner(f,item.ref,'laptop'); assert.equal(returned.status,200);
  assert.equal((await returned.json()).refresh_owner,'laptop');
  f.raw("UPDATE plaid_reconciliation SET due_at='2000-01-01',provider_retry_not_before=NULL");
  await scheduled(f); assert.equal(f.calls.length,2,'cron checked ownership and left laptop-owned Item alone');
  assert.ok(f.seen.sql.some(sql=>sql.includes('refresh_owner')),'ownership decision was reached');
  const pc=await refreshDailyBankFeed({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request,now:()=>NOW});
  assert.equal(pc.complete,true,JSON.stringify(pc)); assert.equal(f.calls.length,4);
  assert.equal(f.calls.at(-1).cursor,item.next); assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,1);
});

test('owner handoff is authenticated and waits for a live Item lease without losing the cursor',async t=>{
  const f=await fixture(t),item=await seed(f,'busy-item');
  const denied=await switchOwner(f,item.ref,'laptop',{}); assert.equal(denied.status,401);
  const lease=await claimPlaidSyncLease(f.env,{tenantId:'primary',itemRef:item.ref}); assert.ok(lease);
  const before=f.seen.sql.length;
  const busy=await switchOwner(f,item.ref,'laptop'); assert.equal(busy.status,409);
  assert.ok(f.seen.sql.slice(before).some(sql=>/UPDATE bank_feed_items/.test(sql)),'atomic handoff decision reached');
  assert.equal(f.first('SELECT refresh_owner FROM bank_feed_items').refresh_owner,'cloud');
  await releasePlaidSyncLease(f.env,lease);
  assert.equal((await switchOwner(f,item.ref,'laptop')).status,200);
  assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');
});

test('mixed owners import only their own Items and cloud errors retain visible login and retry state',async t=>{
  const f=await fixture(t),login=await seed(f,'login-item'),rate=await seed(f,'rate-item'),pc=await seed(f,'pc-item');
  assert.equal((await switchOwner(f,pc.ref,'laptop')).status,200);
  login.error='ITEM_LOGIN_REQUIRED';rate.error='RATE_LIMIT_EXCEEDED';
  t.mock.method(globalThis,'fetch',f.provider); await scheduled(f);
  assert.ok(f.calls.some(c=>c.item===login.ref));assert.ok(f.calls.some(c=>c.item===rate.ref));
  assert.equal(f.calls.filter(c=>c.item===pc.ref).length,0);
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,0);
  assert.equal(f.first('SELECT status FROM bank_feed_items WHERE item_ref=?',login.ref).status,'reauth_required');
  const retry=f.first('SELECT provider_retry_not_before FROM plaid_reconciliation WHERE item_ref=?',rate.ref);
  assert.ok(retry.provider_retry_not_before>stamp);
  const count=f.calls.length;await scheduled(f);assert.equal(f.calls.length,count,'cooldown and sign-in hold reach provider decision without another call');
  const status=await plaidFeedStatus(f.env,{now:stamp});
  // The laptop fixture has never synced either, so it also needs attention.
  assert.equal(status.needs_attention.length,3);assert.ok(status.connections.find(c=>c.item_ref===rate.ref).status_detail);
});

test('missing credentials for an Item environment never send its token to another environment',async t=>{
  const f=await fixture(t),item=await seed(f,'unconfigured-sandbox','sandbox');delete f.env.BANK_FEED_SANDBOX_SECRET;
  let reached=0; const result=await syncPlaidItem(f.env,item.ref,{fetchImpl:async()=>{reached++;throw Error('forbidden');},now:stamp});
  assert.equal(result.ok,false);assert.equal(reached,0);
  assert.ok(f.seen.sql.some(sql=>sql.includes('plaid_sync_custody_guard')),'real sync custody decision reached');
  assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');
});


test('an expired cloud claimant cannot write after handoff; a laptop claim resumes without duplication',async t=>{
  const f=await fixture(t),item=await seed(f,'expired-item');
  const old=await claimPlaidSyncLease(f.env,{tenantId:'primary',itemRef:item.ref});assert.ok(old);
  f.raw("UPDATE plaid_sync_leases SET expires_at=unixepoch('now')-1");
  assert.equal((await switchOwner(f,item.ref,'laptop')).status,200);
  const before=f.seen.sql.length;
  await assert.rejects(runPlaidSyncBatch(f.env,old,[f.env.DB.prepare("UPDATE bank_feed_items SET cursor='incorrect'")]),/no longer owns/);
  assert.ok(f.seen.sql.slice(before).some(sql=>sql.includes('plaid_sync_custody_guard')),'stale writer reached the transactional fence');
  assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');
  const wrong=await claimPlaidSyncLease(f.env,{tenantId:'primary',itemRef:item.ref,actor:'cloud'});assert.equal(wrong,null);
  const next=await syncPlaidItem(f.env,item.ref,{actor:'laptop',fetchImpl:f.provider,now:stamp});assert.equal(next.ok,true);
  assert.equal(f.calls.length,2);assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,1);
});

test('redirects cannot follow credentials or promote data through scheduled refresh',async t=>{
  const f=await fixture(t);await seed(f,'redirect-item');let reads=0;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    reads++;assert.equal(new URL(url).origin,'https://production.plaid.com');assert.equal(init.redirect,'manual');
    return new Response(null,{status:302,headers:{Location:'https://forbidden.invalid'}});
  });
  await scheduled(f);assert.equal(reads,1,'real provider read reached the redirect decision once');
  assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,0);
  assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');
  assert.equal(f.first('SELECT status FROM bank_feed_items').status,'error');
});

test('the paused scheduled path and the real ownership route preserve all bank progress',async t=>{
  const f=await fixture(t);await seed(f,'paused-item');let reads=0;
  t.mock.method(globalThis,'fetch',async()=>{reads++;throw Error('unexpected');});
  f.env.VECTOR_DRAIN_MODE='paused-for-upgrade';
  const jobs=[];await f.worker.scheduled({},f.env,{waitUntil:p=>jobs.push(p)});
  assert.equal(jobs.length,0);assert.equal(reads,0);
  const response=await switchOwner(f,'paused-item','laptop');assert.equal(response.status,503);
  assert.equal((await response.json()).code,'BANK_WRITES_PAUSED');
  assert.equal(f.first('SELECT refresh_owner,cursor FROM bank_feed_items').refresh_owner,'cloud');
  assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');
});

test('settled replacement uses its existing publication fence for handoff; active fetch blocks it',async t=>{
  const f=await fixture(t),old=await seed(f,'replaced-old'),item=await seed(f,'replaced-new');
  f.raw(`INSERT INTO plaid_item_replacements(tenant_id,operation_ref,old_item_ref,new_item_ref,state,snapshot_json,plan_hash,diagnosis_json,
    approved_at,expires_at,updated_at) VALUES('primary','fixture-replacement',?,?,'active','{}','fixture-hash','{}',?,?,?)`,old.ref,item.ref,stamp,'2026-12-05',stamp);
  f.raw("UPDATE plaid_item_replacements SET fetch_owner='fixture-fetch',fetch_expires_at='2026-12-05'");
  const busy=await switchOwner(f,item.ref,'laptop');assert.equal(busy.status,409);
  f.raw('UPDATE plaid_item_replacements SET fetch_owner=NULL,fetch_expires_at=NULL');
  const moved=await switchOwner(f,item.ref,'laptop');assert.equal(moved.status,200);
  assert.equal(f.first('SELECT refresh_owner FROM bank_feed_items WHERE item_ref=?',item.ref).refresh_owner,'laptop');
  assert.equal(f.first('SELECT publishing FROM plaid_item_replacements').publishing,0);
  assert.equal(f.first('SELECT cursor FROM bank_feed_items WHERE item_ref=?',item.ref).cursor,'origin');
});

for (const prefix of [false,true]) {
  test(`next-day Plaid retry uses the first retained read ${prefix ? 'with a saved page' : 'without saved pages'}`, async t => {
    const f=await fixture(t), item=await seed(f,'retry-item');
    const retry=new Date(NOW+86400000).toISOString();
    let calls=0;
    const failed=await syncPlaidItem(f.env,item.ref,{actor:'cloud',now:stamp,fetchImpl:async (url,init)=>{
      calls++;
      if (!prefix || calls===3) return new Response('{');
      const reply=await f.provider(url,init);
      return calls===2 ? Response.json({...await reply.json(),has_more:true}) : reply;
    }});
    assert.equal(calls,prefix ? 3 : 1);
    assert.equal(failed.code,'invalid_json');
    assert.equal(f.first('SELECT next_page_index FROM plaid_sync_windows').next_page_index,Number(prefix));
    assert.equal(f.first('SELECT cursor FROM bank_feed_items').cursor,'origin');

    const result=await syncPlaidItem(f.env,item.ref,{actor:'cloud',now:retry,fetchImpl:f.provider});
    assert.equal(f.calls.at(-1).cursor,prefix ? item.next : 'origin');
    assert.equal(result.ok,!prefix);
    assert.equal(result.refresh_pending,prefix);
    assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,1);
    assert.equal(f.first('SELECT last_cloud_success_at FROM bank_feed_health').last_cloud_success_at,prefix ? null : retry);
    const observed=prefix ? stamp : retry;
    assert.equal(f.first('SELECT covered_to FROM fin_account_coverage').covered_to,observed.slice(0,10));
    assert.equal(f.first('SELECT last_synced_at FROM bank_feed_items').last_synced_at,observed);
  });
}
