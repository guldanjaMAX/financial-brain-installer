import test from 'node:test';
import assert from 'node:assert/strict';
import {calendarRefreshRegistration} from '../worker/src/lib/calendar-refresh.js';
import {initialCalendarCursor,readCalendarProposal} from '../worker/src/lib/calendar-refresh-protocol.js';
import {gmailDigest} from '../worker/src/lib/gmail-refresh-protocol.js';
import {preparedPayloadDigest} from '../worker/src/lib/commit-boundary.js';

const scope={id:'primary',key:'primary',account:'fixture@example.invalid',since:'2026-01-01T00:00:00.000Z'};
const binding=JSON.stringify({v:1,installation:await gmailDigest(JSON.stringify(['x','y'])),consent:'a'.repeat(43),scope});
const from=initialCalendarCursor();
const proposal={calendar:scope.id,from,expired:false,page:'p',sync:null,event:{id:'bad',status:'confirmed'}};
const start=Date.UTC(2026,1,1);
function fixture(){
  const calls=[];
  const env={DB:{prepare(sql){
    calls.push(sql);
    return {bind(){return this},first:async()=>sql.includes('SELECT scope')?{scope:JSON.stringify(scope)}:
      sql.includes('FROM install_state')?{client_slug:'x',installed_at:'y'}:null,all:async()=>({results:[{item_id:'bad'}]})};
  }}};
  return {calls,adapter:calendarRefreshRegistration({now:()=>start})({env,row:{source:'calendar',kind:'calendar',binding,mode:'laptop'}})};
}
test('an event missing a start date retains its obligation alongside the next page',async()=>{
  const {adapter,calls}=fixture();
  const unit=await adapter.fromLaptop(proposal,{cursor:from});
  assert.ok(calls.some(sql=>sql.includes('owner_removals')));
  assert.equal(unit.item,undefined);
  assert.equal(JSON.parse(unit.nextCursor).page,'p');
  assert.ok(unit.guards.length>=5 && await preparedPayloadDigest(unit.guards));
});
test('a calendar retry re-reads one approved event without changing either provider token',async()=>{
  const {adapter}=fixture();
  let calls=0;
  const retry=await readCalendarProposal({scope,cursor:from,retryId:'bad',accessToken:'fixture',
    budget:{page(){},request:async url=>{calls++;assert.ok(url.endsWith('/events/bad'));return Response.json(proposal.event)}}});
  assert.equal(calls,1);
  const unit=await adapter.fromLaptop(retry,{cursor:from});
  const c=JSON.parse(unit.nextCursor);
  assert.deepEqual([c.sync,c.page,c.seq],[null,null,1]);
  await assert.rejects(adapter.fromLaptop({...retry,event:{id:'unlisted'}},{cursor:from}));
});
test('a recurring single-event 500 keeps its own clock and leaves the next list read available',async()=>{
  const {adapter}=fixture();
  let calls=0;
  const context=await adapter.proposalContext();
  const retry=await readCalendarProposal({scope,cursor:from,...context,accessToken:'fixture',
    budget:{request:async()=>{calls++;return new Response(null,{status:500});}}});
  assert.equal(calls,1);
  const unit=await adapter.fromLaptop(retry,{cursor:from});
  assert.ok(unit.guards.length>=3 && !unit.item);
  assert.equal(await adapter.proposalContext(),null);
  for(const status of [401,403,429,503]){
    await assert.rejects(readCalendarProposal({scope,cursor:from,...context,accessToken:'fixture',
      budget:{request:async()=>{calls++;return new Response(null,{status,headers:{'Retry-After':'60'}});}}}));
  }
  assert.equal(calls,5);
});
test('one event with ill-typed fields leaves a retry instead of throwing during rendering',async()=>{
  const {adapter,calls}=fixture();
  const unit=await adapter.fromLaptop({...proposal,event:{id:'bad',summary:42,start:{date:'2026-01-01'}}},{cursor:from});
  assert.ok(calls.some(sql=>sql.includes('refresh_history_items')));
  assert.equal(JSON.parse(unit.nextCursor).page,'p');
  assert.ok(unit.guards.length>=3 && !unit.item);
});
