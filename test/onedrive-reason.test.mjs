import test from 'node:test';
import assert from 'node:assert/strict';
import {syncMicrosoftGraph} from '../connectors/microsoft-graph.mjs';
import {runProviderConnector} from '../connectors/provider-runtime.mjs';
import {freshnessReport} from '../worker/src/lib/store-d1.js';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {buildHelpEvidence,validHelpEvidence} from '../help-evidence.mjs';
import {collectHelpBundle} from '../help-bundle-data.mjs';
import {readHelpSyncLog} from '../worker/src/lib/help-sync-log.js';

for(const [status,code] of [[401,'AUTH_DENIED'],[403,'REMOTE_PERMISSION_DENIED'],[429,'RATE_LIMITED'],
  [503,'REMOTE_UNAVAILABLE'],[200,'EXTRACTION_FAILED'],[0,'NETWORK_UNREACHABLE']]) {
  test('OneDrive delta keeps '+code+' without advancing the shared cursor',async t=>{
    const f=await createProductFixture();
    t.after(()=>f.close());
    let time=Date.parse('2026-12-01T12:00:00Z'),calls=0,saves=0,state={},failed=true;
    t.mock.method(Date,'now',()=>time);
    const run=()=>runProviderConnector({provider:'microsoft',now:()=>new Date(time),
      resolveAccess:async()=>({accessToken:'synthetic'}),loadState:()=>state,
      saveState:value=>{saves++;state=value;},listStoredFamilies:()=>new Set(),
      sendBatch:()=>assert.fail('no documents on the empty control'),
      postReceipt:async(_base,_key,row)=>{
        const res=await f.post('/api/admin/brain/source-receipt',row,{'X-Admin-Key':f.env.ADMIN_KEY});
        assert.equal(res.status,200);
      },
      sync:options=>syncMicrosoftGraph({...options,now:()=>time,mailFolderIds:[],includeCalendar:false,
        includePersonalDrive:false,driveIds:['synthetic'],fetchImpl:async()=>{
          calls++;
          if (!failed) return Response.json({value:[],'@odata.deltaLink':'https://graph.invalid/next'});
          if (status===0) return new Response(new ReadableStream({start(ctrl){ctrl.error(new Error('private-marker'));}}));
          if (status===200) return new Response('{"value":[');
          return Response.json({error:{message:'private-marker'}},{status,headers:{'Retry-After':'600'}});
        }}),
    });
    await assert.rejects(run());
    assert.equal(calls,1);
    assert.equal(saves,0);
    const result=await freshnessReport(f.env,{now:time});
    const log=await readHelpSyncLog(f.env.DB,result.sources,time);
    const note=buildHelpEvidence(result,time);
    assert.equal(log.rows[0].issue_code,code);
    assert.equal(log.rows[0].source,1);
    assert.ok(validHelpEvidence(note));
    assert.ok(note.includes('Reason source 1: '+code+' | last attempt 2026-12-01T12Z'));
    assert.doesNotMatch(note+JSON.stringify(log),/private-marker/);
    failed=false;
    for(let i=1;i<=2;i++){
      time+=86400000;
      await run();
      assert.equal(saves,i);
      const healthy=await freshnessReport(f.env,{now:time});
      const bundle=collectHelpBundle({...healthy,diagnostics:{sync_log:await readHelpSyncLog(f.env.DB,healthy.sources,time)}},time);
      assert.equal(bundle.sync_log.rows.at(-1).issue_code,code);
      assert.equal(healthy.sources[0].last_attempt_code,null);
    }
  });
}
