import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalHistoryReader } from '../operations/history-load-run.mjs';
import { createRefreshBudget } from '../worker/src/lib/refresh-runner.js';
import { gmailDigest } from '../worker/src/lib/gmail-refresh-protocol.js';
const NOW=Date.parse('2026-12-03T12:00:00Z');
test('local reader uses real raw MIME extraction, exact mailbox scope and bounded production Gmail response shapes',async()=>{
 const calls=[];
 const transport=async(url,opts)=>{
  const u=new URL(url);calls.push(u);assert.equal(new Headers(opts.headers).get('authorization'),'Bearer fixture-token');
  if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'100'});
  if(u.pathname.endsWith('/messages')) {assert.equal(u.searchParams.get('maxResults'),'100');return Response.json({messages:[{id:'m1',threadId:'t1'}],resultSizeEstimate:999});}
  if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[]});
  if(u.searchParams.get('format')==='full')return Response.json({id:'m1',labelIds:['INBOX'],internalDate:String(NOW),
   payload:{mimeType:'text/plain',body:{data:Buffer.from('Synthetic service cost is USD 42 for December 2026.').toString('base64url')}}});
  assert.equal(u.searchParams.get('format'),'raw');
  return Response.json({id:'m1',threadId:'t1',labelIds:['INBOX'],historyId:'110',internalDate:String(NOW),
   raw:Buffer.from('From: fixture@example.invalid\r\nTo: other@example.invalid\r\nSubject: Synthetic evidence\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic service cost is USD 42 for December 2026.\r\n').toString('base64url')});
 };
 const budget=createRefreshBudget({transport,now:()=>0}),sourceBudget=budget.source(['https://gmail.googleapis.com']);
 const binding={v:1,source:'gmail',installation:'a'.repeat(64),consent:'a'.repeat(43),mailbox:await gmailDigest('fixture@example.invalid'),since:null};
 const state={source:'gmail',binding:JSON.stringify(binding)};
 let tokenCalls=0;const reader=createLocalHistoryReader({tokenProvider:async()=>{tokenCalls++;return 'fixture-token';},now:()=>NOW});
 try {
  assert.equal((await reader({state,operation:'profile',budget:sourceBudget})).historyId,'100');
  const page=await reader({state,operation:'inventory',pageToken:null,budget:sourceBudget});assert.deepEqual(page.ids,['m1']);
  const result=await reader({state,operation:'message',id:'m1',budget:sourceBudget});assert.equal(result.envelope.source_id,'m1');
  assert.match(result.envelope.content,/USD 42/);assert.equal(result.envelope.text_reliable,true);
  const history=await reader({state,operation:'history',history:'100',continuation:null,budget:sourceBudget});assert.equal(history.historyId,'200');
  assert.equal(calls.filter(u=>u.searchParams.get('format')==='full').length,1,'the structured attachment inventory is reached before ordinary raw fallback');
  assert.equal(calls.filter(u=>u.searchParams.get('format')==='raw').length,1,'ordinary raw extraction is preserved');
  assert.equal(calls.length,5);assert.equal(tokenCalls,5);
 } finally {budget.close();}
});
