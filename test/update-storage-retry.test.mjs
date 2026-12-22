import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {cmdHealth} from '../brain.mjs';

const version = 'fixture-version';
const unavailable = {ok:false,status:'storage-unavailable'};
const active = {version,ok:true,status:'ok',accepting_documents:true,
  vector_drain_mode:'active',vector_writer_protocol:'lease-v1'};

function probe(t, plan) {
  const dir = mkdtempSync(join(tmpdir(),'health-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'manifest.json');
  writeFileSync(path,JSON.stringify({brain:{domain:'fixture.invalid'}}));
  const calls = {public:[],inventory:0};
  const run = () => cmdHealth(path, {
    expectVersion:version,expectDrainMode:'active',reachOnly:true,
    healthOutput:()=>{},wait:async()=>{},resolveKey:()=> 'fixture',
    request:async url=>{
      const target = new URL(url);
      assert.equal(target.hostname,'fixture.invalid');
      if (target.pathname==='/health') {
        calls.public.push(target.searchParams.get('cb'));
        return Response.json(plan[Math.min(calls.public.length,plan.length)-1]);
      }
      assert.equal(target.pathname,'/api/admin/brain/documents');
      calls.inventory++;
      return Response.json({version,vector_drain_mode:'active',backend:'d1',rows:[]});
    },
  });
  return {calls,run};
}

test('a single unavailable receipt still needs a fresh exact pair of receipts',async t=>{
  const {calls,run}=probe(t,[unavailable,active]);
  await run();
  assert.deepEqual(calls,{public:['1','2'],inventory:1});
});
test('persistent storage loss stops after one additional public read',async t=>{
  const {calls,run}=probe(t,[unavailable]);
  await assert.rejects(run,/the Worker is live, but its database could not be read/);
  assert.deepEqual(calls,{public:['1','2'],inventory:0});
});
for (const mismatch of [{version:'older'},{vector_drain_mode:'paused-for-upgrade',ok:false,
  status:'paused-for-upgrade',accepting_documents:false}]) {
  test('a storage recovery cannot authorize a different '+Object.keys(mismatch)[0],async t=>{
    const {calls,run}=probe(t,[unavailable,{...active,...mismatch}]);
    await assert.rejects(run,/deploy is not live/);
    assert.deepEqual(calls,{public:['1','2','3','4','5','6'],inventory:0});
  });
}
