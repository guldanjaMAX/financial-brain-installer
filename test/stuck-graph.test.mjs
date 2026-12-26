import test from 'node:test';
import assert from 'node:assert/strict';
import {createOutlookRefreshAdapter, initialOutlookCursor} from '../worker/src/lib/outlook-refresh.js';
import {createOutlookCalendarRefreshAdapter, initialOutlookCalendarCursor} from '../worker/src/lib/outlook-calendar-refresh.js';
import {preparedPayloadDigest} from '../worker/src/lib/commit-boundary.js';
import {ownerSourceStatus} from '../worker/src/lib/owner-source-status.js';

const start=Date.UTC(2026,0,1);
function reader(calendar, status){
  const calls=[];
  const factory=calendar?createOutlookCalendarRefreshAdapter:createOutlookRefreshAdapter;
  const binding=JSON.stringify({v:1,account:'one',tenant:'t',client:'c',installation:['x','y']});
  const source=calendar?'outlook-calendar':'outlook';
  const env={MICROSOFT_CLIENT_ID:'c',MICROSOFT_TENANT_ID:'t',CLOUD_MICROSOFT_ENABLED:'1',
    DB:{prepare(sql){return {bind(){return this},all:async()=>({results:[]}),first:async()=>
      sql.includes('FROM install_state')?{client_slug:'x',installed_at:'y'}:
      sql.includes('FROM microsoft_cloud_connections')?{token_sealed:true,state_hash:'s',account_id:'one',client_id:'c',scopes:'Calendars.Read'}:null}}}};
  const adapter=factory({env,row:{source,kind:'microsoft',mode:'cloud',binding},now:()=>start,accessToken:async()=>({accessToken:'test'}),
    transport:async url=>{
      calls.push(url);
      if(url.includes('/bad'))return new Response(null,{status,headers:{'Retry-After':'100'}});
      return Response.json({id:'ok',type:'seriesMaster'});
    }});
  const c=JSON.parse(calendar?initialOutlookCalendarCursor(start):initialOutlookCursor());
  if(!calendar)c.folderIds[0]='inbox';
  c.pending={items:['bad','ok'].map(id=>({id,removed:false,cancelled:false})),index:0,observedAt:start,next:null,
    delta:'https://graph.microsoft.com/v1.0/me/'+(calendar?'calendarView/delta':'mailFolders/inbox/messages/delta')+'?t=1'};
  return {calls,read:(cursor=JSON.stringify(c))=>adapter.next({cursor,budget:{page(){}}})};
}
for(const calendar of [false,true]){
  test((calendar?'Calendar':'Mail')+' checkpoints an isolated body failure under the source guards',async()=>{
    const r=reader(calendar,500);
    const result=await r.read();
    assert.equal(r.calls.length,1);
    assert.equal(JSON.parse(result.nextCursor).pending.index,1);
    assert.equal(result.item,undefined);
    assert.ok(result.guards.length>=3);
    assert.ok(await preparedPayloadDigest(result.guards));
    const later=await r.read(result.nextCursor);
    assert.ok(r.calls[1].includes('/ok'));
    assert.equal(JSON.parse(later.nextCursor).pending.index,2);
  });
  test((calendar?'Calendar':'Mail')+' does not advance on provider backoff',async()=>{
    for(const status of [429,503]){
      const r=reader(calendar,status);
      await assert.rejects(r.read(),err=>err.retryAt>0);
      assert.equal(r.calls.length,1);
    }
  });
}
test('owner sees a counted retry without provider details',()=>{
  const result=ownerSourceStatus({kind:'microsoft',state:'indexing',item_retries:3});
  assert.equal(result.tier,'catching_up');
  assert.match(result.sentence,/3 items could not be read yet/);
});
