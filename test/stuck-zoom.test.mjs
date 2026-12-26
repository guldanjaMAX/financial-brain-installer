import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileZoomRecordings} from '../worker/src/lib/zoom.js';

test('an unidentifiable occurrence keeps the recovery window without stranding other pages',async()=>{
  let now=Date.UTC(2026,0,20);
  let lease={acquired:true,window_from:'2026-01-01'};
  const seen=[],saved=[];
  let bad=true;
  const deliveryStore={
    claimReconciliation:async()=>lease,
    persist:async(_,item)=>seen.push(item.uuid),
    checkpointReconciliation:async(_,owner,r)=>{
      saved.push(r);
      lease={...lease,next_page_token:r.nextPageToken,window_from:r.windowFrom,last_error_code:r.errorCode};
    }
  };
  const run=()=>reconcileZoomRecordings({ZOOM_ACCOUNT_ID:'x',ZOOM_CLIENT_ID:'x',ZOOM_CLIENT_SECRET:'x'},{
    deliveryStore,now:()=>now,maxPages:1,fetchImpl:async url=>{
      const u=new URL(url);
      if(u.pathname==='/oauth/token')return Response.json({access_token:'fixture'});
      return Response.json(u.searchParams.has('next_page_token')?{meetings:[{uuid:'two'}]}:
        {meetings:[bad?{}:{uuid:'repaired'},{uuid:'one'}],next_page_token:'p'});
    }});
  const first=await run();
  assert.equal(first.pages,1);
  assert.deepEqual(seen,['one']);
  assert.equal(lease.next_page_token,'p');
  const last=await run();
  assert.deepEqual(seen,['one','two']);
  assert.equal(last.outcome.kind,'retryable');
  assert.equal(lease.window_from,'2026-01-01');
  const pause=saved.at(-1).nextRunAtMs-now;
  assert.ok(pause>0);
  now+=pause;
  await run();await run();
  assert.ok(saved.at(-1).nextRunAtMs-now>pause);
  now=saved.at(-1).nextRunAtMs;
  bad=false;
  await run();
  assert.equal((await run()).completeWindow,true);
  assert.ok(seen.includes('repaired'));
});
