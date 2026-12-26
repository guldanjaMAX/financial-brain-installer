import test from 'node:test';
import assert from 'node:assert/strict';
import {readMailAttachments} from '../connectors/microsoft-mail-attachments.mjs';
import {createOutlookFiles,startOutlookFiles} from '../worker/src/lib/outlook-attachments.js';

const start=Date.UTC(2026,0,1);
const files=['a','b'].map(id=>({id,name:id+'.txt',contentType:'text/plain',size:60,'@odata.type':'#microsoft.graph.fileAttachment'}));
function attempt(status,now,prior) {
  const calls=[];
  const fetchImpl=async url=>{
    const path=new URL(url).pathname;
    calls.push(path);
    if(path.endsWith('/attachments'))return Response.json({value:files});
    if(path.endsWith('/a/$value') && status!==200)return new Response(null,{status});
    return new Response('A made up file that contains some useful and readable words.');
  };
  return {calls,run:()=>readMailAttachments({messages:new Map([['m',{folderId:'inbox',message:{id:'m',hasAttachments:true}}]]),
    auth:{fetchImpl},removed:new Set(),folderIds:new Set(['inbox']),dateFor:()=>null,now:()=>now,prior})};
}
test('local Outlook reads later files of this same message after one file fails',async()=>{
  const first=attempt(500,start),r=await first.run();
  assert.ok(first.calls.some(x=>x.endsWith('/a/$value')));
  assert.deepEqual(r.documents.map(x=>x.metadata.attachment_id),['b']);
  assert.equal(r.pending.length,1);
  const due=r.pending[0].retries[0].retry_at;
  assert.ok(due>start);
  const wait=attempt(200,due-1,r.pending),waiting=await wait.run();
  assert.equal(wait.calls.length,0);
  const recover=attempt(200,due,waiting.pending),done=await recover.run();
  assert.deepEqual(done.documents.map(x=>x.metadata.attachment_id),['a']);
  assert.equal(done.pending.length,0);
});
test('Graph slow-down is never swallowed by a local attachment task',async()=>{
  const attempt1=attempt(429,start);
  await assert.rejects(attempt1.run(),{status:429});
  assert.equal(attempt1.calls.length,2);
});
test('cloud Outlook passes a third failing file without losing its retry or stopping the parent',async t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const next={files:{...startOutlookFiles(start),mails:['m'],misses:2}};
  const calls=[];
  const env={DB:{prepare:()=>({bind(){return this},first:async()=>({meta:JSON.stringify({attachments:files})}),all:async()=>({results:[]})})}};
  const step=createOutlookFiles({env,row:{},encode:JSON.stringify,receipt:()=>null});
  const unit=await step({next,reader:{file:async(_,id)=>{calls.push(id);throw Object.assign(new Error(),{code:'timeout'})}},
    budget:{requireBytes(){},requireStatements(){}},guards:[],first:false});
  assert.deepEqual(calls,['a']);
  assert.equal(JSON.parse(unit.nextCursor).files.at,1);
  assert.equal(unit.item,undefined);
  assert.ok(unit.guards.length>1);
});
