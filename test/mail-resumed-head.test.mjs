import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {openRecentGmailWindow} from '../operations/gmail-batch-window.mjs';
const NOW=Date.parse('2026-12-22T12:00:00Z');
test('a daily sees fresh arrivals ahead of a parked recent-mail page',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 await fixture(async f=>{
  const state=f.state(), policy=state.gmail_policy_fingerprint;
  state.gmail_recent_page={anchor:state.history_id,policy,token:'resume',listed:100};
  openRecentGmailWindow(state,['queued'],policy,state.history_id,()=>true);
  state.gmail_recent_window.paged=true;
  f.setState(state);
  const calls=[];
  f.options={ingestDeadlineAt:NOW+60000,dailyRecent:true};
  f.messagePage=(_,{pageToken})=>{
    calls.push(pageToken);
    return pageToken?{ids:['older'],nextPageToken:null}:{ids:['today','queued'],nextPageToken:'unused'};
  };
  const run=await f.once();
  assert.ok(!run.error);
  assert.ok(calls.length>0&&f.reads.length>0);
  assert.equal(f.reads[0],'today');
  assert.equal(run.state.history_id,'prior');
  assert.deepEqual(f.reads,['today','queued','older']);
  assert.deepEqual(calls,[null,'resume']);
  assert.equal(f.remoteParts.size,3);
 });
});

import {listRecentGmailWindow} from '../operations/gmail-batch-window.mjs';
test('a delayed resume keeps both the fresh admission and the untouched mark on disk',async()=>{
 const policy='b'.repeat(64), state={history_id:'prior',gmail_recent_page:{anchor:'prior',policy,token:'parked',listed:50}};
 let disk,now=NOW,requests=0;
 const opts={state,policyFingerprint:policy,anchor:'prior',daily:true,now:()=>now,deadlineAt:NOW+10000,
   saved:id=>id==='known',unseen:id=>id!=='known',save:()=>{disk=structuredClone(state);},
   list:async token=>{
     requests++;now+=10000;
     return token?{ids:['behind'],nextPageToken:null}:{ids:['new','new','known'],nextPageToken:'head'};
   }};
 const first=await listRecentGmailWindow(opts);
 assert.equal(requests,1);
 assert.deepEqual(first.remaining_ids,['new']);
 assert.equal(disk.gmail_recent_page.token,'parked');
 const rest=await listRecentGmailWindow({...opts,state:disk,daily:false,deadlineAt:now+20000});
 assert.equal(requests,2);
 assert.deepEqual(rest.remaining_ids,['new','behind']);
 assert.equal(disk.history_id,'prior');
});
test('a refused resume does not duplicate the head or lose the far side',async()=>{
 const policy='a'.repeat(64),state={history_id:'prior',gmail_recent_page:{anchor:'prior',policy,token:'gone',listed:1}};
 const requests=[];
 const final=await listRecentGmailWindow({state,policyFingerprint:policy,anchor:'prior',daily:true,now:()=>NOW,
   deadlineAt:NOW+10000,saved:id=>id==='known',unseen:id=>id!=='known',save:()=>{},refused:e=>e.code==='expired',
   list:async token=>{
    requests.push(token);
    if(token==='gone')throw Object.assign(new Error('expired'),{code:'expired'});
    return token?{ids:['behind'],nextPageToken:null}:{ids:['new','known'],nextPageToken:'fresh'};
   }});
 assert.ok(requests.includes('gone'));
 assert.deepEqual(final.remaining_ids,['new','behind']);
 assert.equal(state.gmail_recent_page,undefined);
});
