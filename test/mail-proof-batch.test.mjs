import test from 'node:test';
import assert from 'node:assert/strict';
import {runGmailAttachmentBackfill} from '../operations/gmail-attachments.mjs';
import {csv,read} from './helpers/gmail-attachment-fixtures.mjs';
const policy='a'.repeat(64);
const start=Date.parse('2026-12-01T12:00:00Z');
function make(n=16){
 const state={history_id:'unchanged',done:{},gmail_attachment_messages:{},gmail_attachment_accepted_parts:{}};
 const ids=Array.from({length:n},(_,i)=>'id'+i), database={instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1};
 const geometry={size:1500,overlap:300}, remote=new Map();
 const calls={removed:[],proof:[],read:[],sent:[],saved:0};
 for(const id of ids){
  const part={source_id:id+'#mime1.2',chunk_count:1,content_hash:'c'.repeat(64)};
  remote.set(part.source_id,part);
  state.gmail_attachment_messages['gmail:'+id]={version:1,revision:'r',pending:false,outcomes:[{path:'1.2',status:'extracted'}]};
  state.gmail_attachment_accepted_parts['gmail:'+id]={policy_fingerprint:policy,revision:'r',geometry,database,parts:[part]};
 }
 const removed=new Set();
 const ownersRemoved=async group=>{calls.removed.push(group);return new Set(group.filter(id=>removed.has(id)))};
 const options={state,sourceName:'gmail',policyFingerprint:policy,now:()=>start,query:'-in:trash',
   ownersRemoved,isOwnerRemoved:async id=>(await ownersRemoved([id])).has(id),
   save:()=>calls.saved++,list:async()=>({ids,nextPageToken:null}),
   read:async id=>{calls.read.push(id);return read([csv],{id})},
   deliver:async batch=>{for(const {source_id} of batch){
    calls.sent.push(source_id);
    remote.set(source_id,{source_id,chunk_count:1,content_hash:'d'.repeat(64)});
   }},
   readCurrentParts:async({envelopes,proof})=>{
    const group=(envelopes||proof.parts).map(p=>p.source_id);
    calls.proof.push(group);
    return {database,geometry,parts:group.flatMap(id=>remote.has(id)?[remote.get(id)]:[])};
   }};
 return {options,remote,removed,calls};
}
test('two bounded removal checks and two current proofs cross 16 already saved files',async()=>{
 const {options,calls}=make();
 const result=await runGmailAttachmentBackfill(options);
 assert.equal(result.processed,16);
 assert.equal(calls.removed.flat().length,16);
 assert.equal(calls.proof.flat().length,16);
 assert.equal(calls.sent.length+calls.read.length,0);
 assert.equal(calls.removed.length,2);
 assert.equal(calls.proof.length,2);
 assert.equal(options.state.history_id,'unchanged');
});
test('a missing file in the middle is repaired, a removed one stays removed',async()=>{
 const {options,remote,removed,calls}=make();
 removed.add('id1');
 remote.delete('id1#mime1.2');
 remote.delete('id3#mime1.2');
 assert.ok((await runGmailAttachmentBackfill(options)).complete);
 assert.ok(calls.removed.flat().includes('id1'));
 assert.ok(!calls.proof.flat().includes('id1#mime1.2'));
 assert.deepEqual(calls.read,['id3']);
 assert.deepEqual(calls.sent,['id3#mime1.2']);
 assert.equal(options.state.gmail_attachment_backfill.excluded,1);
});
test('the audit honors its message bound, stops on a deadline and restarts at the exact ID',async()=>{
 const {options,calls}=make();
 options.maxMessages=5;
 const reader=options.readCurrentParts;
 options.readCurrentParts=async input=>{
  await reader(input);
  throw Object.assign(new Error('deadline'),{reason:'requestDeadline'});
 };
 await assert.rejects(runGmailAttachmentBackfill(options),e=>e.reason==='requestDeadline');
 assert.ok(calls.proof.length);
 assert.equal(options.state.gmail_attachment_backfill.remaining_ids.length,16);
 options.readCurrentParts=reader;
 assert.equal((await runGmailAttachmentBackfill(options)).processed,5);
 assert.equal(options.state.gmail_attachment_backfill.remaining_ids[0],'id5');
 assert.equal(calls.read.length,0);
});
test('different geometry and policy are never certified by adjacent proofs',async()=>{
 const {options,calls}=make(8);
 const proofs=options.state.gmail_attachment_accepted_parts;
 proofs['gmail:id3'].geometry={size:1000,overlap:200};
 proofs['gmail:id5'].policy_fingerprint='b'.repeat(64);
 const reader=options.readCurrentParts;
 options.readCurrentParts=async input=>{
  const result=await reader(input);
  if(input.proof?.geometry.size===1000){
   assert.equal(input.proof.parts.length,1);
   return {...result,parts:[]};
  }
  return result;
 };
 assert.ok((await runGmailAttachmentBackfill(options)).complete);
 assert.deepEqual(calls.read,['id3','id5']);
 assert.equal(calls.sent.length,0,'current storage matches after re-extraction');
});
