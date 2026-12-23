import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { syncPlaidItem } from '../src/lib/plaid-bank-feed.js';
import { readOwnerCheckupEvidence } from '../../brain.mjs';
import { collectHelpBundle, projectHelpBundle } from '../../help-bundle-data.mjs';
import { buildHelpEvidence } from '../../help-evidence.mjs';
import { validHelpEvidence } from '../../help-intake-contract.mjs';

const stamp = '2026-12-01T10:00:00.000Z';
const now = Date.parse(stamp);
async function fixture(t, provider) {
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',()=>assert.fail('ambient network forbidden'));
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:provider,BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+'A'.repeat(43),BANK_FEED_CLIENT_ID:'fixture',BANK_FEED_SECRET:'fixture'}});
  t.after(()=>f.close());
  f.sqlite.function('unixepoch',{varargs:true},()=>now/1000);
  if (provider==='simplefin') {
    const access = new URL('https://bridge.invalid/access');
    access.username = access.password = 'synthetic';
    await claimSimpleFinAccess(f.env,{requestId:'synthetic-claim-0001',now:stamp,
      setupToken:btoa('https://bridge.invalid/claim'),fetchImpl:async()=>new Response(access.href)});
  } else {
    const ref=await encryptAccessReference(f.env,'synthetic');
    f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at,cursor)
      VALUES ('primary','synthetic-bank',?,?,?,'production','connected',?,'origin')`,ref.ciphertext,ref.iv,ref.keyVersion,stamp);
  }
  return f;
}
async function help(f,provider,code,status) {
  const checkup = await readOwnerCheckupEvidence('unused','https://brain.invalid',{sealedHelp:true,resolveKey:()=>f.env.ADMIN_KEY,
    request:(url,init)=>f.worker.fetch(new Request(url,init),f.env,{})});
  const note=buildHelpEvidence(checkup,now);
  assert.ok(validHelpEvidence(note));
  const bundle=projectHelpBundle(collectHelpBundle(checkup,now),now);
  assert.doesNotMatch(JSON.stringify(bundle)+note,/private-marker|synthetic-bank/);
  assert.deepEqual(bundle.sync_log.bank_failures,[{provider,code,at:stamp,...(status ? {http_status:status}:{})}]);
  return checkup;
}

for(const [status,code] of [[403,'simplefin_login_required'],[429,'simplefin_rate_limited'],[503,'simplefin_pull_refused'],
  [0,'simplefin_pull_unavailable'],[200,'simplefin_response_invalid'],[206,'con.auth']]) {
  test('SimpleFIN keeps the cause beyond the next check ' + code, async t => {
    const f=await fixture(t,'simplefin');
    const before=f.first('SELECT backfill_next FROM simplefin_connections').backfill_next;
    let calls=0;
    const ranges=[];
    const result=await runSimpleFinMaintenance(f.env,{now:stamp,scheduled:true,daily:true,fetchImpl:async request=>{
      calls++;
      const query=new URL(request.url ?? request).searchParams;
      ranges.push([Number(query.get('start-date')),Number(query.get('end-date'))]);
      if (!status) throw new TypeError('private-marker');
      if (status===206) return Response.json({accounts:[],errlist:[{code:'con.auth',msg:'private-marker'}]});
      return new Response('private-marker',{status});
    }});
    // Only the well-formed partial reply can reach the second half of the first window.
    assert.equal(calls,status===206 ? 2 : 1);
    assert.ok(ranges.every(([a,b]) => b>a && b-a<=45*86400));
    if (status===206) assert.equal(ranges[0][1],ranges[1][0]);
    assert.ok(!result.items[0].ok || result.items[0].partial);
    assert.equal(f.first('SELECT backfill_next FROM simplefin_connections').backfill_next,before);
    const expected=status===206 ? 200 : status;
    await help(f,'simplefin',code,expected);
    assert.doesNotMatch(f.first('SELECT last_errlist_json FROM simplefin_connections').last_errlist_json??'',/private-marker/);
    f.raw("UPDATE bank_feed_health SET last_error_code=NULL,last_cloud_error_code=NULL,last_successful_sync_at=?",stamp);
    await help(f,'simplefin',code,expected);
  });
}
for (const [status,returned,expected] of [[400,'ITEM_LOGIN_REQUIRED','ITEM_LOGIN_REQUIRED'],
  [429,'RATE_LIMIT_EXCEEDED','RATE_LIMIT_EXCEEDED'],[400,'private-marker','BANK_SYNC_FAILED'],
  [200,null,'invalid_json']]) {
  test('Plaid retains only reviewed bank evidence ' + expected, async t => {
    const f=await fixture(t,'plaid');
    let calls=0;
    const result=await syncPlaidItem(f.env,'synthetic-bank',{now:stamp,actor:'cloud',fetchImpl:async()=>{
      calls++;
      return status===200 ? new Response('private-marker') :
        Response.json({error_code:returned,error_message:'private-marker'},{status,headers:{'retry-after':'600'}});
    }});
    assert.equal(calls,1);
    assert.equal(result.ok,false);
    const saved=f.first('SELECT cursor,status_detail,last_error_code FROM bank_feed_items JOIN plaid_reconciliation USING(item_ref)');
    assert.equal(saved.cursor,'origin');
    assert.doesNotMatch(JSON.stringify([result,saved]),/private-marker/);
    await help(f,'plaid',expected,status);
    f.raw("UPDATE bank_feed_health SET last_error_code=NULL,last_cloud_error_code=NULL,last_successful_sync_at=?",stamp);
    await help(f,'plaid',expected,status);
  });
}

test('forged fields, invalid times and old bank events cannot escape via a saved bundle',()=>{
  const row={provider:'plaid',code:'ITEM_LOGIN_REQUIRED',at:stamp};
  const input=[row,{...row,provider:'other'},{...row,at:'2026-11-01T10:00:00Z'},
    {...row,at:'2026-12-02T10:00:00Z'},{...row,code:'private-marker',http_status:800,text:'private-marker'}];
  const result=projectHelpBundle({sync_log:{bank_failures:input}},now);
  assert.deepEqual(result.sync_log.bank_failures,[row,{...row,code:'BANK_SYNC_FAILED'}]);
});
for (const provider of ['simplefin','plaid']) {
  test(provider+' bounds a stalled response body and records the timeout',async t=>{
    const f=await fixture(t,provider);
    t.mock.timers.enable({apis:['setTimeout']});
    let started,release,calls=0;
    const entered=new Promise(resolve=>{started=resolve;});
    const fetchImpl=async()=>{
      calls++;
      return new Response(new ReadableStream({
        pull(controller){release=()=>{try { controller.close(); } catch { /* already cancelled */ }}; started();},
      },{highWaterMark:0}));
    };
    const pending=provider==='simplefin' ?
      runSimpleFinMaintenance(f.env,{now:stamp,scheduled:true,fetchImpl}) :
      syncPlaidItem(f.env,'synthetic-bank',{now:stamp,actor:'cloud',fetchImpl});
    await entered;
    t.mock.timers.tick(31000);
    const timedOut=await Promise.race([pending.then(()=>true),new Promise(resolve=>setImmediate(()=>resolve(false)))]);
    release();
    await pending;
    assert.equal(calls,1);
    assert.equal(timedOut,true);
    await help(f,provider,'timeout',200);
  });
}
