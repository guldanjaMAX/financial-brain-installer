import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {cmdIngestCalendar,describeLoadResult} from '../brain.mjs';
import {buildHelpEvidence, validHelpEvidence as validLocalEvidence} from '../help-evidence.mjs';
import {validHelpEvidence} from '../help-intake-contract.mjs';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {freshnessReport} from '../worker/src/lib/store-d1.js';

for (const [status,issue] of [[401,'AUTH_EXPIRED'],[403,'REMOTE_PERMISSION_DENIED'],[429,'RATE_LIMITED'],
  [503,'REMOTE_UNAVAILABLE'],[0,'NETWORK_UNREACHABLE'],[200,'EXTRACTION_FAILED'],[410,'REMOTE_UNAVAILABLE']]) {
  test('Calendar retains the failed read and heals after '+status,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'calendar-'));
    writeFileSync(join(dir,'fixture.json'),'{}');
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const f=await createProductFixture();
    t.after(()=>f.close());
    const now=Date.parse('2026-12-01T12:00:00Z');
    t.mock.timers.enable({apis:['Date'],now});
    let calls=0,phase=0,state={},receipts=[];
    const run=()=>cmdIngestCalendar({brain:{domain:'brain.invalid'},calendar:{maxRetries:0}},join(dir,'fixture.json'),{},{
      resolveBaseUrl:()=> 'https://brain.invalid',resolveAdminKey:()=> f.env.ADMIN_KEY,
      withSourceIngestLock:(_options,action)=>action({assertOwned(){}}),getAccessToken:async()=> 'synthetic',
      saveCalendarCheckpoint:()=>assert.fail("no calendar documents"),loadCalendarState:()=>state,saveCalendarState:(_path,value)=>{state=value;},
      postSourceReceipt:async(_base,_key,receipt)=>{
        receipts.push(receipt);
        const reply=await f.post('/api/admin/brain/source-receipt',receipt,{'X-Admin-Key':f.env.ADMIN_KEY});
        assert.equal(reply.status,200);
      },
      fetchImpl:async()=>{
        calls++;
        if (phase) return Response.json({items:[],nextSyncToken:'synthetic-next'});
        if (!status) throw new TypeError('private-marker');
        if (status===200) return new Response('{"items":[');
        return Response.json({error:{message:'private-marker',status:'private-marker'}},{status});
      },
    });
    const first=await run();
    assert.equal(calls,[401,410].includes(status)?2:1);
    assert.equal(receipts.at(-1).status,'error');
    assert.equal(receipts.at(-1).issue_code,issue);
    assert.equal(describeLoadResult(first).partial,true);
    assert.equal(describeLoadResult(first).cause.issue_code,issue);
    const note=buildHelpEvidence(await freshnessReport(f.env,{now}),now);
    // The collector extends the base schema for sign-in and recovery lines.
    assert.ok(validLocalEvidence(note));
    assert.ok(validHelpEvidence(note, line => /^Source 1 (sign-in|recovery): /.test(line) && validLocalEvidence(line)));
    assert.ok(note.includes('Reason source 1: '+issue+' | last attempt 2026-12-01T12Z'));
    assert.doesNotMatch(note+JSON.stringify(state)+JSON.stringify(receipts),/private-marker/);
    for (phase=1;phase<=2;phase++){
      t.mock.timers.tick(86400000);
      const healed=await run();
      assert.equal(healed.result.ok,true);
      assert.equal(receipts.at(-1).status,'ready');
      assert.equal(healed.result.calendars[0].mode,phase===1?'full':'incremental');
      assert.equal(Object.values(state).some(value=>value?.last_error),false);
    }
  });
}
