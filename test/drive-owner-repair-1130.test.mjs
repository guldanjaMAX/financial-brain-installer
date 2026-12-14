import assert from 'node:assert/strict';
import test from 'node:test';
import { runDriveIncremental } from '../operations/drive-incremental.mjs';
import { runDriveRepair, requestDriveRepair } from '../operations/drive-repair.mjs';
import { cmdIngestRemote } from '../brain.mjs';
import { loadState } from '../ingest/run.mjs';
import { mkdtempSync,writeFileSync,readFileSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const stamp = Date.parse('2026-11-30T12:00:00Z');
function fixture(decisions, held = {}) {
  const state = {sync_token:'saved',done:held,drive_pending_removals:structuredClone(decisions)};
  const reads = [], writes = [], saves = [];
  const args = {state, sourceName:'drive', policy:{rootFolderIds:[]},policyFingerprint:'synthetic-policy',
    getToken:async()=> 'synthetic', save:()=>saves.push(structuredClone(state)),now:()=>stamp,
    processFile:async f=>{writes.push(f.id);return {created:1};},
    readStoredFamilies:async uids=>{reads.push([...uids]);return new Set(uids.filter(uid=>uid==='drive:remote-held'));},
    drive:{listChangePage:async()=>({changes:[],nextToken:'saved',terminal:true})},
  };
  return {args,state,reads,writes,saves,run:()=>runDriveIncremental(args)};
}
test('quiet daily checks automatically settle every unheld removal reason after authoritative absence', async () => {
  const h=fixture(Object.fromEntries(['trashed','removed_or_access_lost','source_policy','left_configured_roots']
    .map((reason,i)=>[`drive:unheld-${i}`,{id:`unheld-${i}`,reason}])));
  const result=await h.run();
  assert.equal(h.reads.flat().length,4,'the exact Brain inventory decision was reached');
  assert.deepEqual(h.state.drive_pending_removals,{});
  assert.equal(result.pending_removals,0);
  assert.equal(h.writes.length,0);
  assert.ok(h.state.drive_repair,'a resumable additions-only history repair was scheduled');
});
test('held, remotely held, recovery and unknown inventory cannot be automatically approved away', async () => {
  for(const reason of ['trashed','left_configured_roots']){
    const h=fixture({'drive:held':{id:'held',reason},'drive:remote-held':{id:'remote-held',reason}},
      {'drive:held':'accepted'});
    const result=await h.run();
    assert.deepEqual(h.reads,[['drive:remote-held']]);
    assert.equal(result.pending_removals,2);
    assert.equal(result.review_required,true);
    assert.equal(h.writes.length,0);
  }
});

function repairFixture() {
  const state={done:{},drive_pending_removals:{}};
  requestDriveRepair(state,'policy');
  Object.assign(state.drive_repair,{phase:'walk',folders:[{id:'reviewed',shallow:false}],page:{
    files:[{id:'first',mimeType:'text/plain',parents:['reviewed']},{id:'second',mimeType:'text/plain',parents:['reviewed']}],
    nextToken:null,offset:0}});
  const writes=[],saves=[];
  const input={state,sourceName:'drive',policy:{rootFolderIds:['reviewed']},policyFingerprint:'policy',
    drive:{FOLDER_MIME:'folder'},getToken:()=> 'synthetic',now:()=>stamp,deadlineAt:stamp+60000,
    maxFiles:1,maxPages:2,process:async change=>{writes.push(change.fileId);return {prepared:true};},
    save:()=>saves.push(structuredClone(state)),readStoredPage:()=>assert.fail('walk phase must not inventory again')};
  return {state,writes,saves,input,run:()=>runDriveRepair(input)};
}

test('a failed repair offset save cannot be committed by the outer diagnostic save',async()=>{
  const h=repairFixture();let failed=false;
  h.input.save=()=>{if(!failed&&h.state.drive_repair.page?.offset===1){failed=true;throw new Error('synthetic checkpoint write failure');}};
  await assert.rejects(h.run(),/checkpoint write failure/);
  assert.deepEqual(h.writes,['first'],'accepted work reached the intended offset decision');
  assert.equal(h.state.drive_repair.page.offset,0,'uncertain offset must remain replayable');
  h.input.save=()=>{};await h.run();
  assert.deepEqual(h.writes,['first','first'],'replay reaches the same stable identity');
  assert.equal(h.state.drive_repair.page.offset,1);
});

test('a malformed saved repair page stops before any provider or document read',async()=>{
  const h=repairFixture();h.state.drive_repair.page.offset=-1;
  let reads=0;h.input.process=async()=>{reads++;};
  await assert.rejects(h.run(),/checkpoint.*invalid/i);
  assert.equal(reads,0);
  assert.equal(h.state.drive_repair.page.offset,-1);
});

test('restoration obligations and unavailable inventory retain decisions and the feed still reaches its check',async()=>{
  const state={sync_token:'saved',done:{},drive_restore_pending:{'drive:restore':{id:'restore'}},
    drive_pending_removals:{'drive:restore':{id:'restore',reason:'trashed'},'drive:unknown':{id:'unknown',reason:'trashed'}}};
  let decisions=0,feeds=0;
  const result=await runDriveIncremental({state,sourceName:'drive',policy:{rootFolderIds:[]},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,processFile:()=>assert.fail('no fixture content'),
    readStoredFamilies:async uids=>{decisions++;assert.deepEqual(uids,['drive:unknown']);throw new Error('synthetic inventory outage');},
    drive:{listChangePage:async()=>{feeds++;return {changes:[],nextToken:'saved',terminal:true};},
      getFileMetadata:async()=>{throw Object.assign(new Error('synthetic unavailable item'),{driveItemFailure:true});},
      isPermanentFileFailure:()=>false},
  });
  assert.equal(decisions,1);assert.equal(feeds,1);
  assert.equal(result.complete,false);
  assert.equal(Object.keys(state.drive_pending_removals).length,2);
  assert.ok(state.drive_restore_pending['drive:restore']);
});

test('the real strict checkpoint reader rejects damaged repair progress before credentials or provider calls',async()=>{
  const h=repairFixture();h.state.version=1;h.state.sync_token='saved';h.state.drive_repair.page.offset=-1;
  const root=mkdtempSync(join(tmpdir(),'drive-repair-invalid-')),path=join(root,'manifest.json'),checkpoint=join(root,'.brain-ingest-drive.json');
  const manifest={brain:{domain:'brain.invalid'},corpora:{google_drive:{enabled:true,root_folder_ids:['reviewed']}}};
  writeFileSync(path,JSON.stringify(manifest));writeFileSync(checkpoint,JSON.stringify(h.state));
  const before=readFileSync(checkpoint),calls={state:0,keys:0,provider:0};
  await assert.rejects(cmdIngestRemote(manifest,path,{from:'drive'},{
    withSourceIngestLock:async(_input,run)=>run({assertOwned(){}}),
    ingestLib:async()=>({loadState:(...args)=>{calls.state++;return loadState(...args);}}),
    resolveAdminKey:()=>{calls.keys++;assert.fail('credential path');},
    getAccessToken:()=>{calls.provider++;assert.fail('provider path');},
  }),error=>error.supportCode==='INGEST_FAILED'&&/checkpoint is invalid/.test(error.message));
  assert.deepEqual(calls,{state:1,keys:0,provider:0});assert.deepEqual(readFileSync(checkpoint),before);
});

test('a verified stored descendant keeps its real removal review while the repair accepts an independent addition',async()=>{
  const state={sync_token:'saved',done:{'drive:held':'accepted'},drive_pending_removals:{'drive:folder':{id:'folder',reason:'folder_change_needs_descendant_review'}}};
  let inventory=0,accepted=0;
  const result=await runDriveIncremental({state,sourceName:'drive',policy:{rootFolderIds:['reviewed']},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,readStoredFamilies:async()=>{inventory++;return new Set();},
    readStoredPage:async()=>({families:new Set(['drive:held']),nextCursor:null}),
    processFile:async()=>{accepted++;return {created:1};},
    drive:{FOLDER_MIME:'folder',
      getFileMetadata:async(_get,id)=>({id,name:id,mimeType:id==='reviewed'?'folder':'text/plain',parents:['reviewed'],trashed:id==='held'}),
      changeScope:async()=>({inScope:true,rootIds:['reviewed'],folders:new Map()}),folderPathFor:()=> 'reviewed',exclusionReason:()=>null,
      listFolderPage:async()=>({files:[{id:'new',mimeType:'text/plain',parents:['reviewed']}],nextToken:null}),
      listChangePage:async()=>({changes:[],nextToken:'saved',terminal:true}),isPermanentFileFailure:()=>false},
  });
  assert.equal(inventory,1);assert.equal(accepted,1);
  assert.equal(state.done['drive:held'],'accepted');
  assert.deepEqual(Object.keys(state.drive_pending_removals),['drive:held']);
  assert.equal(state.drive_pending_removals['drive:held'].reason,'trashed');
  assert.equal(result.review_required,true);assert.equal(result.complete,false);
});

test('a newly unsupported replacement cannot certify freshness for a held older document',async()=>{
  const state={sync_token:'saved',done:{'drive:held':'accepted-prior'}};
  let reached=0;
  const result=await runDriveIncremental({state,sourceName:'drive',policy:{rootFolderIds:[]},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,
    processFile:async file=>{reached++;return file.id==='held'?{skip:{code:'shortcut_not_followed',reason:'Drive shortcuts are not followed.',retryable:false},version:'replacement'}:{created:1};},
    drive:{FOLDER_MIME:'folder',listChangePage:async()=>({changes:[{fileId:'held'},{fileId:'new'}],nextToken:'after',terminal:true}),
      getFileMetadata:async(_get,id)=>({id,name:id,mimeType:'text/plain',parents:[]}),changeScope:async()=>({inScope:true,rootIds:[],folders:new Map()}),
      folderPathFor:()=>'',exclusionReason:()=>null,driveVersion:()=> 'replacement',isPermanentFileFailure:()=>false},
  });
  assert.equal(reached,2,'the unsupported replacement and later healthy addition were both attempted');
  assert.equal(result.created,1);assert.equal(state.done['drive:held'],'accepted-prior');
  assert.equal(result.complete,false,'a retained old revision is a live evidence gap');
  assert.equal(result.failures,1);assert.equal(result.pending_removals,0);
});

test('a new account-wide removal is verified and settled in the same window without an owner review',async()=>{
  const state={sync_token:'saved',done:{}};let inventory=0,accepted=0;
  const result=await runDriveIncremental({state,sourceName:'drive',policy:{rootFolderIds:[]},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,readStoredFamilies:async uids=>{inventory++;assert.deepEqual(uids,['drive:unheld']);return new Set();},
    processFile:async()=>{accepted++;return {created:1};},
    drive:{FOLDER_MIME:'folder',listChangePage:async()=>({changes:[{fileId:'unheld',removed:true},{fileId:'new'}],nextToken:'after',terminal:true}),
      getFileMetadata:async(_get,id)=>({id,name:id,mimeType:'text/plain',parents:[]}),changeScope:async()=>({inScope:true,rootIds:[],folders:new Map()}),
      folderPathFor:()=>'',exclusionReason:()=>null,isPermanentFileFailure:()=>false},
  });
  assert.equal(accepted,1);assert.equal(inventory,1);
  assert.equal(result.pending_removals,0);assert.equal(result.review_required,false);
  assert.equal(result.more_history,true);assert.ok(state.drive_repair);
});

test('an unheld folder waiting for its automatic descendant audit is a continuation, not an owner question',async()=>{
  const h=fixture({'drive:folder':{id:'folder',reason:'folder_change_needs_descendant_review'}});
  const result=await h.run();
  assert.deepEqual(h.reads,[['drive:folder']]);
  assert.equal(result.review_required,false);assert.equal(result.more_history,true);
  assert.deepEqual(h.state.drive_repair.pending_folders,['drive:folder']);
  assert.ok(h.state.drive_pending_removals['drive:folder'],'the decision is retained until descendants are audited');
});

for (const excludeFolder of [false,true]) test(excludeFolder
  ? 'a repair checks an excluded folder before listing its children'
  : 'a policy skip observed by the completed repair cannot start the same repair over again',async()=>{
  const state={sync_token:'saved',done:{}};requestDriveRepair(state,'policy');
  Object.assign(state.drive_repair,{phase:'walk',held_cursor:null,folders:[{id:'reviewed',shallow:false}]});
  let listing=0,inventory=0;const checked=[];
  const result=await runDriveIncremental({state,sourceName:'drive',policy:{rootFolderIds:['reviewed']},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,
    readStoredFamilies:async()=>{inventory++;return new Set();},readStoredPage:()=>assert.fail('completed held audit must not restart'),
    processFile:()=>assert.fail('policy exclusion must precede reading bytes'),
    drive:{FOLDER_MIME:'folder',getFileMetadata:async(_get,id)=>({id,name:id,mimeType:id==='reviewed'?'folder':'text/plain',parents:['reviewed']}),
      changeScope:async()=>({inScope:true,rootIds:['reviewed'],folders:new Map()}),folderPathFor:()=> 'reviewed',
      exclusionReason:file=>{
        checked.push(file.id);
        return file.id===(excludeFolder?'reviewed':'excluded')?'configured exclusion':null;
      },
      listFolderPage:async()=>{listing++;return {files:[{id:'excluded',mimeType:'text/plain',parents:['reviewed']}],nextToken:null};},
      listChangePage:async()=>({changes:[],nextToken:'saved',terminal:true}),isPermanentFileFailure:()=>false},
  });
  assert.deepEqual(checked,excludeFolder?['reviewed']:['reviewed','excluded']);
  assert.equal(listing,excludeFolder?0:1);assert.equal(inventory,excludeFolder?0:1);
  assert.deepEqual(state.drive_pending_removals,{});assert.equal(state.drive_repair.phase,'done');
  assert.equal(result.complete,true);assert.equal(result.more_history,false);
});

test('a folder moved outside scope queues the held audit and retains its genuinely moved descendant',async()=>{
  const state={sync_token:'saved',done:{'drive:child':'accepted'}};let childReads=0,inventory=0;
  const args={state,sourceName:'drive',policy:{rootFolderIds:[]},policyFingerprint:'policy',
    getToken:()=> 'synthetic',save(){},now:()=>stamp,readStoredFamilies:async()=>{inventory++;return new Set();},
    processFile:()=>assert.fail('out-of-scope content must never be read'),
    drive:{FOLDER_MIME:'folder',
      listChangePage:async(_get,token)=>({changes:token==='saved'?[{fileId:'moved-folder',file:{id:'moved-folder',name:'folder',mimeType:'folder',parents:['elsewhere']}}]:[],nextToken:'after',terminal:true}),
      getFileMetadata:async(_get,id)=>{assert.equal(id,'child');childReads++;return {id,mimeType:'text/plain',parents:['elsewhere']};},
      changeScope:async()=>({inScope:false,folders:new Map()}),isPermanentFileFailure:()=>false},
  };
  const first=await runDriveIncremental(args);
  assert.equal(inventory,1);assert.ok(state.drive_repair);assert.equal(first.review_required,false);assert.equal(first.more_history,true);
  const second=await runDriveIncremental({...args,readStoredPage:async()=>({families:new Set(['drive:child']),nextCursor:null})});
  assert.equal(childReads,1);assert.equal(state.done['drive:child'],'accepted');
  assert.equal(state.drive_pending_removals['drive:child'].reason,'left_configured_roots');
  assert.equal(state.drive_pending_removals['drive:moved-folder'],undefined);
  assert.equal(second.review_required,true);assert.equal(second.complete,false);
});

test('decision-inventory authentication, provider-wide and checkpoint failures reach the global stop, with a recovery control',async()=>{
  for(const fault of [{status:401},{status:503},{checkpointFailure:true}]){
    const h=fixture({'drive:unheld':{id:'unheld',reason:'trashed'}});let reached=0,feeds=0;
    const error=Object.assign(new Error('synthetic decision failure'),fault);
    h.args.readStoredFamilies=async()=>{reached++;throw error;};
    h.args.drive.listChangePage=async()=>{feeds++;return {changes:[],nextToken:'saved',terminal:true};};
    await assert.rejects(h.run(),failure=>failure===error);
    assert.equal(reached,1);assert.equal(feeds,0);assert.ok(h.state.drive_pending_removals['drive:unheld']);
    h.args.readStoredFamilies=async()=>{reached++;return new Set();};
    const control=await h.run();
    assert.equal(reached,2);assert.equal(feeds,1);assert.equal(control.feed_caught_up,true);
    assert.equal(control.pending_removals,0);assert.equal(control.review_required,false);
  }
});

test('an expired or invalid saved feed is rejected before any additive history walk, with a valid-feed control',async()=>{
  for(const expired of [true,false]){
    const h=fixture({'drive:unheld':{id:'unheld',reason:'trashed'}});let feeds=0,walks=0,writes=0;
    h.args.readStoredPage=async()=>{walks++;return {families:new Set(),nextCursor:null};};
    h.args.drive.listChangePage=async()=>{feeds++;if(expired)throw Object.assign(new Error('synthetic expired token'),{status:410});return {changes:[],nextToken:'',terminal:true};};
    await assert.rejects(h.run());
    assert.equal(feeds,1,'the actual saved-token provider decision was reached');
    assert.equal(walks,0,'no history work may precede a valid feed decision');assert.equal(h.state.sync_token,'saved');
    h.args.drive={...h.args.drive,FOLDER_MIME:'folder',
      listChangePage:async()=>{feeds++;return {changes:[{fileId:'new'}],nextToken:'after',terminal:true};},
      getFileMetadata:async(_get,id)=>({id,name:id,mimeType:'text/plain',parents:[]}),
      changeScope:async()=>({inScope:true,rootIds:[],folders:new Map()}),folderPathFor:()=>'',exclusionReason:()=>null,isPermanentFileFailure:()=>false};
    h.args.processFile=async()=>{writes++;return {created:1};};
    const control=await h.run();
    assert.equal(walks,1);assert.equal(writes,1);assert.equal(control.complete,true);
  }
});
