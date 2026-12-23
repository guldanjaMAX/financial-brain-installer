import test from 'node:test';
import assert from 'node:assert/strict';
import { openRecentGmailWindow, checkpointGmailBatch, listRecentGmailWindow } from '../operations/gmail-batch-window.mjs';

for (const mode of ['paused','cutoff','refused','finished','uninterrupted','ordinary']) test('look behind an old one-page mailbox after '+mode,async t=>{
  const anchor='321',policyFingerprint='a'.repeat(64),state={history_id:anchor};
  const messages=(prefix,count)=>Array.from({length:count},(_,i)=>prefix+i);
  const yesterday=messages('old',50), today=messages('new',50), gap=messages('receipt',4);
  const stored=new Set(['edge']), saved=id=>stored.has(id), unseen=id=>!saved(id);
  const checkpoint=ids=>{
    checkpointGmailBatch(state,ids.map(id=>'gmail:'+id),'gmail',()=>new Date(now).toISOString(),state.gmail_recent_window);
    for (const id of ids) stored.add(id);
  };
  let now=Date.parse('2026-12-21T12:00:00Z'), writes=0;
  // The previous release covered only the first page. One mail remains.
  openRecentGmailWindow(state,yesterday,policyFingerprint,anchor,unseen);
  checkpoint(yesterday.slice(0,49));
  assert.equal(state.gmail_recent_window.remaining_ids.length,1);
  if (mode==='ordinary') state.gmail_recent_window.paged=true;
  now+=86400000;
  const pages=[today,yesterday,mode==='ordinary'?['edge']:[...gap,'edge','outside']];
  let refused=false;
  const calls=[];
  const run=(daily,limit)=>listRecentGmailWindow({state,policyFingerprint,anchor,daily,saved,unseen,
    now:()=>now,deadlineAt:now+limit,save:()=>{writes++;},refused:e=>e.status===400,
    list:async token=>{
      now+=100;
      calls.push(token);
      if (mode==='refused' && token==='1' && !refused) {
        refused=true;
        throw Object.assign(new Error('old page'),{status:400});
      }
      const i=Number(token);
      return {ids:pages[i],nextPageToken:i===2?null:String(i+1)};
    }});
  let window=await run(true,mode==='uninterrupted'?2000:100);
  if (mode!=='uninterrupted') {
    assert.equal(state.gmail_recent_page.token,'1');
    assert.equal(window.ids.length,51);
    if (mode!=='cutoff') checkpoint(today);
    if (mode==='finished') {
      checkpoint(yesterday.slice(-1));
      assert.equal(window.remaining_ids.length,0);
      delete state.gmail_recent_window;
    }
    window=await run(false,2000);
  }
  const admitted=window?.ids ?? [];
  t.diagnostic('List calls = '+calls.length+', admitted receipt count = '+gap.filter(id=>admitted.includes(id)).length);
  assert.ok(writes>=2);
  if (mode==='cutoff') assert.equal(admitted.filter(id=>today.includes(id)).length,50);
  assert.equal(refused,mode==='refused');
  assert.equal(admitted.includes(yesterday.at(-1)),mode!=='finished');
  assert.equal(admitted.includes('outside'),false);
  assert.equal(new Set(admitted).size,admitted.length);
  assert.equal(state.history_id,anchor);
  assert.equal(state.gmail_recent_page,undefined);
  assert.equal(gap.filter(id=>admitted.includes(id)).length,mode==='ordinary'?0:4);
  assert.equal(calls.includes('2'),mode!=='ordinary');
});
