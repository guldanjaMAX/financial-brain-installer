import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createUpdateQueueWait,canWaitForUpdateQueue} from '../operations/update-queue-wait.mjs';
import {runOwnerCommand} from '../operations/owner-commands.mjs';

function poll() {
  const state={ms:0,reads:0,lines:[]};
  const wait=createUpdateQueueWait({now:()=>state.ms,sleep:async ms=>{state.ms+=ms},log:s=>state.lines.push(s)});
  return {state,sample:(first,read,options)=>wait(first,async()=>{state.reads++;return read(state)},options)};
}
test('short indexing clears in one call and leaves the remaining budget for the next gate',async()=>{
  const {state,sample}=poll();
  const result=await sample({pending:3},({reads})=>({pending:reads===1?2:0}));
  assert.equal(result.receipt.pending,0);
  assert.equal(state.reads,2);
  assert.equal(state.ms,120000);
  const closed=await sample({pending:5},()=>({pending:5}));
  assert.ok(closed.pendingMessage);
  assert.equal(state.ms,240000);
  assert.equal(state.reads,4);
});
test('a long estimate or a capped reading ends the wait early',async()=>{
  for (const next of [{pending:99},{pending:100,pending_is_capped:true}]) {
    const {state,sample}=poll();
    const result=await sample({pending:100},()=>next);
    assert.equal(state.reads,1);
    assert.equal(state.ms,60000);
    assert.ok(result.pendingMessage);
    assert.deepEqual(result.receipt,next);
  }
});
test('a blocked queue does not qualify for automatic waiting',()=>{
  const decisions=[{},...['paused_for_upgrade','drain_mode_unknown','projection_recovery','queue_read_from_database'].map(k=>({[k]:true}))].map(canWaitForUpdateQueue);
  assert.deepEqual(decisions,[true,false,false,false,false]);
});
test('owner wrapper reports the precise retry, with one run per request',async()=>{
  const lines=[];
  let attempts=0;
  const request=()=>runOwnerCommand('owner-update',[],{write:s=>lines.push(s),discover:()=>({path:'fixture'}),checkRuntime:()=>true,
    runUpdate:async path=>{
      assert.equal(path,'fixture');
      if(++attempts===1)throw Object.assign(Error('fixture'),{code:'UPDATE_WAITING_FOR_INDEXING'});
      return {status:'verified',message:'Done.'};
    }});
  assert.equal(await request(),1);
  assert.equal(attempts,1);
  assert.equal(lines.at(-1),'SHOW THE OWNER: Your Brain is busy. Wait a few minutes, then say "Update my Brain" again.');
  assert.equal(await request(),0);
  assert.equal(attempts,2);
  assert.ok(lines.includes('Done.'));
});
test('the Claude guide resolves the indexing exit with a bounded retry and explicit fallback',()=>{
  const text=readFileSync(new URL('../skills/financial-brain-technician/SKILL.md',import.meta.url),'utf8');
  const guide=text.split('## Route an update request first')[1].split('<!-- Private offers')[0];
  assert.match(guide,/Stay through waits and safe retries/);
  assert.ok(guide.includes('UPDATE_WAITING_FOR_INDEXING'),'indexing exit has a specific decision');
  assert.match(guide,/at initial preflight.*deployment has not started and no daily continuation is saved/);
  assert.match(guide,/wait 15 minutes in this session.*retry once/i);
  assert.match(guide,/same verified release, digest, helper and Brain.*Keep every check enabled/);
  assert.match(guide,/cannot stay or the same wait returns.*Your Brain is still indexing. Wait 15 minutes, then say "Update my Brain" again/);
  assert.match(guide,/Never force the update or schedule it without approval/);
  assert.match(guide,/retry once/);
  assert.match(guide,/same verified/);
  assert.match(guide,/say "Update my Brain" again/);
});
