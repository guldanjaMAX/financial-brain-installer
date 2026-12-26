import assert from 'node:assert/strict';
import test from 'node:test';
import {createGmailProposalReader,transitionGmailProposal,gmailRefreshCursor,gmailDigest} from '../worker/src/lib/gmail-refresh-protocol.js';
import {createGmailRefreshAdapter} from '../worker/src/lib/gmail-refresh.js';
import {initialHistoryCursor,transitionHistory,HISTORY_CURSOR_FORMAT,HISTORY_BRIDGE_VERSION} from '../worker/src/lib/gmail-history-protocol.js';
import {createLocalHistoryReader,runHistoryLoadSlice} from '../operations/history-load-run.mjs';
import {preparedPayloadDigest} from '../worker/src/lib/commit-boundary.js';

const start=Date.UTC(2026,0,1);
const binding=JSON.stringify({v:1,source:'gmail',installation:await gmailDigest(JSON.stringify(['x','y'])),consent:'a'.repeat(43),mailbox:'b'.repeat(64),since:null});
const files={index:0,total:2,part:0,parts:0,bytes:0,count:0,revision:'d'.repeat(64)};
function pending(attachment){
  const cursor=JSON.parse(gmailRefreshCursor('1'));
  return JSON.stringify({...cursor,active:true,sequence:2,run:{id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',startedAt:start,sequence:1},
    pending:{ids:['bad','good'],nextPageToken:null,endHistory:'2',observedAt:start,...(attachment?{attachments:files}:{})}});
}
const context={descriptor:{mimeType:'text/plain',filename:'test.txt',size:5,attachmentId:'one',mimePartPath:'1.1'},delivery:{}};
for(const attachment of [false,true]){
  test('managed Gmail checkpoints a bad '+(attachment?'attachment':'message')+' without an accepted document',async()=>{
    const cursor=pending(attachment),calls=[];
    const reader=createGmailProposalReader({binding,sourceName:'gmail',verifyMailbox:false,
      deps:()=>({accessToken:'fixture',transport:async url=>{calls.push(url);return Response.json({})}})});
    const proposal=await reader({cursor,budget:{},context:attachment?context:null});
    assert.equal(calls.length,1);
    const env={DB:{prepare:sql=>({bind(){return this},first:async()=>sql.includes('install_state')?{client_slug:'x',installed_at:'y'}:null})}};
    const unit=await createGmailRefreshAdapter({env,row:{source:'gmail',kind:'gmail',mode:'laptop',binding}}).fromLaptop(proposal,{cursor});
    assert.equal(unit.item,undefined);
    assert.ok(unit.guards.length>=4 && await preparedPayloadDigest(unit.guards));
    const after=JSON.parse(unit.nextCursor).pending;
    if(attachment)assert.equal(after.attachments.index,1);
    else assert.deepEqual(after.ids,['good']);
    assert.equal(transitionGmailProposal(proposal,cursor).nextCursor,unit.nextCursor);
  });
}
test('Gmail 429 leaves the checkpoint untouched',async()=>{
  let calls=0;
  const reader=createGmailProposalReader({binding,sourceName:'gmail',verifyMailbox:false,
    deps:()=>({accessToken:'fixture',transport:async()=>{calls++;return new Response(null,{status:429})}})});
  await assert.rejects(reader({cursor:pending(false),budget:{}}),{sourceIssueCode:'RATE_LIMITED'});
  assert.equal(calls,1);
});
test('a missing label does not block a sibling or certify the last history position',async()=>{
  const reader=createGmailProposalReader({binding,sourceName:'gmail',verifyMailbox:false,
    deps:()=>({accessToken:'fixture',transport:async()=>Response.json({id:'bad',internalDate:String(start)})})});
  const cursor=pending(false);
  const proposal=await reader({cursor,budget:{}});
  assert.equal(proposal.type,'defer');
  const after=JSON.parse(transitionGmailProposal(proposal,cursor).nextCursor);
  assert.deepEqual(after.pending.ids,['good']);
  assert.equal(after.history,'1');
  const last=JSON.parse(cursor);
  last.pending.ids=['bad'];
  await assert.rejects(reader({cursor:JSON.stringify(last),budget:{}}),{progressHold:'unreadable'});
});
test('first history read reaches the next id after an invalid message',async()=>{
  const state={mode:'laptop',binding,source:'gmail',cursorFormat:HISTORY_CURSOR_FORMAT,bridgeVersion:HISTORY_BRIDGE_VERSION,
    cursor:JSON.stringify({...JSON.parse(initialHistoryCursor()),phase:'inventory',anchor:'1',history:'1',pending:{ids:['bad','good'],nextPageToken:null}})};
  const visited=[],covered=[];
  const client={read:async()=>state,claimLaptop:async()=>state,historyProgress:async()=>({}),finishLaptop:async()=>{},
    coverLaptop:async(_,o,p)=>{covered.push(p);return {cursor:transitionHistory(p,p.from).nextCursor}}};
  const read=createLocalHistoryReader({tokenProvider:async()=>'fixture',now:()=>start});
  await runHistoryLoadSlice({client,now:()=>start,maxUnits:2,read:async args=>{
    visited.push(args.id);return args.id==='bad'?read(args):{policy_skip:true};
  },transport:async()=>Response.json({})});
  assert.deepEqual(visited,['bad','good']);
  assert.equal(covered[0].type,'defer');
});
test('a single-message server error is recoverable while service and rate-limit holds preserve the cursor',async()=>{
  const cursor=pending(false),calls=[];
  const read=(status,headers={})=>createGmailProposalReader({binding,sourceName:'gmail',verifyMailbox:false,
    deps:()=>({accessToken:'fixture',transport:async url=>{calls.push(url);return new Response(null,{status,headers});}})})({cursor,budget:{}});
  const proposal=await read(500);
  assert.equal(proposal.type,'defer');
  assert.deepEqual(JSON.parse(transitionGmailProposal(proposal,cursor).nextCursor).pending.ids,['good']);
  await assert.rejects(read(500,{'Retry-After':'30'}));
  await assert.rejects(read(503));
  assert.equal(calls.length,3);
  assert.ok(calls.every(url=>new URL(url).pathname.endsWith('/messages/bad')));
});
