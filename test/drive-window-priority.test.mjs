import assert from 'node:assert/strict';
import test from 'node:test';
import { runDriveIncremental } from '../operations/drive-incremental.mjs';
import { requestDriveRepair, syncDriveFirstLoad } from '../operations/drive-repair.mjs';

function fixture() {
  const policy = {rootFolderIds:['approved']};
  const state = {sync_token:'start', drive_pending_removals:{'d:check':{id:'check',reason:'trashed'}},
    drive_restore_pending:{'d:restore':{id:'restore'}}, drive_failures:{'d:prior':{id:'prior',retryable:true}}};
  requestDriveRepair(state,'scope');
  syncDriveFirstLoad(state,policy,()=>{});
  const calls=[];
  let clock=0;
  const tick=ms=>{clock+=ms;};
  const file=id=>({id,parents:['approved'],mimeType:'text/plain'});
  const drive={
    FOLDER_MIME:'folder',folderPathFor:()=>'',changeScope:()=>({inScope:true}),exclusionReason:()=>null,
    driveVersion:()=> 'v1',isPermanentFileFailure:()=>false,
    getFileMetadata:(_,id)=>id==='approved'?{id,mimeType:'folder'}:file(id),
    listChangePage:(_,token)=>({changes:token==='start'?['a','b','c'].map(fileId=>({fileId})):[],
      nextToken:'end',terminal:true}),
    listFolderPage:()=>({files:[file('old'),file('later')],nextToken:'next'}),
  };
  const args={state,drive,sourceName:'d',policy,policyFingerprint:'scope',now:()=>clock,save(){},
    processFile(f){
      calls.push(f.id);
      state.drive_accepted_parts??={};
      state.drive_accepted_parts['d:'+f.id]={revision:'v1'};
      tick(f.id==='old'||f.id==='later'?30000:60000);
      return {created:1};
    },
    firstLoadInventory:()=>new Set(),
    readStoredFamilies(uids){calls.push('decisions');tick(31000);return new Set(uids);},
    readStoredPage:()=>({families:new Set(['d:held']),nextCursor:null})};
  return {args,calls,tick,run:extra=>runDriveIncremental({...args,...extra})};
}

for(const dailyRecent of [false,true]) test('ongoing changes and slow history both advance across restarts, daily='+dailyRecent,async()=>{
  const h=fixture();
  const state=h.args.state;
  const offsets=[];
  for(let i=0;i<5;i++){
    const result=await h.run({state,dailyRecent:dailyRecent && !i});
    offsets.push(state.drive_change_page?.offset);
    assert.equal(result.complete,false);
    assert.equal(result.drive_feed_checked,false);
    assert.ok(result.more_history);
    // Reopen all persisted fields while keeping the writer bound to this object.
    Object.assign(state,structuredClone(state));
  }
  assert.deepEqual(offsets,[1,1,2,2,undefined]);
  assert.deepEqual(h.calls,['a','old','decisions','b','later','decisions','c']);
  assert.equal(state.sync_token,'end');
  assert.equal(state.drive_first_load[0].walk.scanned,2);
  assert.ok(state.drive_restore_pending['d:restore']);
  assert.ok(state.drive_failures['d:prior']);
  assert.ok(state.drive_pending_removals['d:check']);
});

for(const [code,status] of [['owner_upload_ocr_unavailable',502],['owner_upload_ocr_retry_later',425]])
  test('late OCR '+status+' checkpoints a retry and releases the next window',async()=>{
    const h=fixture(), {state}=h.args;
    state.drive_history_turn=true;
    const result=await h.run({processFile(){h.tick(61000);throw Object.assign(new Error('photo'),
      {code,status,system_evidence:true,retryable:true});}});
    assert.equal(state.drive_first_load[0].walk.page.offset,1);
    assert.equal(state.drive_failures['d:old'].retryable,true);
    assert.equal(result.failed,1);
    assert.equal(result.more_history,true);
    assert.equal(result.complete,false);
    await h.run();
    assert.equal(state.drive_change_page.offset,1);
    assert.ok(state.drive_failures['d:old']);
  });

test('coalesce only consecutive indexed files and roll back a failed save',async()=>{
  const h=fixture(), {state,drive}=h.args;
  drive.listChangePage=()=>({changes:[],nextToken:'end',terminal:true});
  drive.listFolderPage=()=>({files:['one','two','missing','four'].map(id=>({id,parents:['approved']}))});
  const walk=state.drive_first_load[0].walk;
  const firstLoadInventory=uids=>new Set(uids.filter(uid=>uid!=='d:missing'));
  await assert.rejects(h.run({firstLoadInventory,save(){
    if(walk.page?.offset===2)throw new Error('disk');
  }}),/disk/);
  assert.equal(walk.page.offset,0);
  assert.equal(walk.scanned,0);
  const resumed=await h.run({firstLoadInventory});
  assert.equal(resumed.first_load.checked,3);
  assert.deepEqual(h.calls,['missing']);
  assert.equal(walk.prepared,3);
});

test('a one-slot walk cannot keep an unchanged empty page parked forever',async()=>{
  const h=fixture(), {state,drive}=h.args;
  delete state.drive_repair;
  drive.listChangePage=()=>({changes:[],nextToken:'start',terminal:true});
  const limits={maxFiles:1};
  const one=await h.run({limits});
  assert.equal(one.first_load.checked,1);
  assert.equal(one.pages,0);
  const two=await h.run({limits});
  assert.equal(two.feed_caught_up,true);
  assert.equal(two.complete,false);
  assert.ok(state.drive_restore_pending['d:restore']);
});

test('priority never crosses a failed proof or loses an accepted prefix',async()=>{
  const h=fixture(), {state,drive}=h.args;
  drive.listChangePage=()=>({changes:[{fileId:'new'}],nextToken:'end',terminal:true});
  await assert.rejects(h.run({validateProgress(){throw new Error('proof failed');}}),/proof failed/);
  assert.deepEqual(h.calls,['new']);
  assert.equal(state.drive_change_page.offset,1);
  assert.equal(state.sync_token,'start');
  assert.equal(state.drive_change_token_at,undefined);
  const retry=await h.run({dailyRecent:true});
  assert.equal(retry.feed_caught_up,true);
  assert.equal(state.sync_token,'end');
  assert.equal(h.calls.filter(id=>id==='new').length,1);
  assert.ok(state.drive_failures['d:prior']);
});
