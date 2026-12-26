import test from 'node:test';
import assert from 'node:assert/strict';
import {syncCalendar} from '../connectors/google-calendar.mjs';
const start=Date.UTC(2026,0,1);
const event=id=>({id,summary:'example',start:{date:'2026-02-01'},end:{date:'2026-02-02'},updated:'2026-01-01T00:00:00Z'});
const series={...event('repeat'),recurrence:['RRULE:FREQ=WEEKLY']};
function run(events,{state={sync_token:'old'},now=start,status=500,calls=[]}={}){
  return syncCalendar({getAccessToken:async()=> 'fixture',calendar:{id:'primary',key:'primary'},config:{maxRetries:0},state,now:()=>now,
    fetchImpl:async url=>{
      const path=new URL(url).pathname;
      calls.push(path);
      if(path.endsWith('/events'))return Response.json({items:events,nextSyncToken:'new'});
      if(path.endsWith('/instances'))return Response.json({items:[]},{status});
      return Response.json(path.endsWith('/repeat')?series:event('x'));
    }});
}
test('calendar keeps an unreadable series out of the saved events and returns for it after a quiet delta',async()=>{
  const calls=[];
  const first=await run([series,event('good')],{calls});
  assert.equal(calls.length,2);
  assert.equal(first.documents.length,1);
  assert.match(first.documents[0].source_id,/good/);
  assert.equal(first.state.sync_token,'new');
  assert.equal(first.authoritative_snapshot,false);
  const held=first.state.event_retries[0];
  assert.equal(held.id,'repeat');
  assert.ok(held.retry_at>start);
  const waiting=await run([],{state:first.state,now:start+1,calls});
  assert.equal(calls.length,3);
  assert.deepEqual(waiting.state.event_retries,[held]);
  const second=await run([],{state:waiting.state,now:held.retry_at});
  const later=second.state.event_retries[0].retry_at;
  assert.ok(later-held.retry_at>held.retry_at-start);
  const fixed=await run([],{state:second.state,now:later,status:200});
  assert.equal(fixed.documents.length,1);
  assert.match(fixed.documents[0].source_id,/repeat/);
  assert.equal(fixed.state.event_retries,undefined);
  assert.equal(fixed.authoritative_snapshot,true);
});
test('conflicting revisions cannot cancel or replace an event until a direct read resolves them',async()=>{
  const first=await run([event('x'),{...event('x'),status:'cancelled'},event('good')]);
  assert.equal(first.events_seen,3);
  assert.equal(first.documents.length,1);
  assert.match(first.documents[0].source_id,/good/);
  assert.equal(first.deletions.length,0);
  const next=await run([],{state:first.state,now:first.state.event_retries[0].retry_at});
  assert.equal(next.documents.length,1);
  assert.match(next.documents[0].source_id,/x/);
});
test('calendar throttle preserves the prior checkpoint',async()=>{
  const calls=[];
  const first=await run([series,event('good')],{status:429,calls});
  assert.equal(calls.length,2);
  assert.equal(first.ok,false);
  assert.equal(first.state.sync_token,'old');
  assert.equal(first.error.issue_code,'RATE_LIMITED');
});
