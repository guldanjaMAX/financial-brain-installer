import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {importGranolaExport} from '../connectors/granola-export.mjs';
const start=Date.UTC(2026,0,1);
function sample(t){
  const root=mkdtempSync(join(tmpdir(),'meetings-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const config={source:'granola',enabled:true,transport:'file-export',format:'granola.meeting.v1',owner_email:'fixture@example.invalid',export_path:root};
  const record={owner_email:config.owner_email,id:'one',title:'Discussion',meeting_at:'2025-12-01T12:00:00Z',
    exported_at:'2025-12-02T12:00:00Z',attendees:[],transcript:null,notes:'The agenda covers upcoming milestones for the upcoming year.'};
  const files=['first.json','second.json'].map(n=>join(root,n));
  writeFileSync(files[1],JSON.stringify(record));
  const calls=[];
  const request=async(path,body)=>{
    calls.push(path);
    return Response.json(path.endsWith('register')?{source:'granola',kind:'granola',registered:false}:
      {total:body.docs.length,results:body.docs.map(({source_id,source_type})=>({source_id,source_type,doc_uid:source_type+':'+source_id,status:'created'}))});
  };
  return {files,record,calls,load:(now,retries)=>importGranolaExport({files,config,now:()=>now,retries},{request})};
}
test('an invalid supervised export leaves a private retry receipt and permits its valid sibling',async t=>{
  const {files,record,calls,load}=sample(t);
  writeFileSync(files[0],'{');
  const r=await load(start);
  assert.equal(calls.length,2);
  assert.equal(r.created,1);
  assert.equal(r.complete,false);
  assert.equal(r.retries.length,1);
  assert.equal(r.notice,'1 meeting export could not be read yet. Include it in the next import.');
  const retry=r.retries[0];
  assert.equal(retry.reason,'GRANOLA_EXPORT_INVALID');
  assert.ok(!JSON.stringify(retry).includes('first.json'));
  assert.ok(retry.retry_at>start);
  const again=await load(retry.retry_at,r.retries);
  assert.ok(again.retries[0].retry_at-retry.retry_at>retry.retry_at-start);
  writeFileSync(files[0],JSON.stringify({...record,id:'two'}));
  assert.equal((await load(again.retries[0].retry_at,again.retries)).created,2);
});
test('different owner binding still closes the whole selection before registration',async t=>{
  const {files,record,calls,load}=sample(t);
  writeFileSync(files[0],JSON.stringify({...record,owner_email:'other@example.invalid'}));
  await assert.rejects(load(start),{code:'GRANOLA_ACCOUNT_MISMATCH'});
  assert.equal(calls.length,0);
});
