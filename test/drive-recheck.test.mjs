import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordUnreadInput } from '../ingest/unread-inputs.mjs';
import { cmdLoad } from '../brain.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveIncrementalCommand, runDriveIncremental } from '../operations/drive-incremental.mjs';
import { pendingDriveDecisionChecks, requestDriveRepair, syncDriveFirstLoad } from '../operations/drive-repair.mjs';

const start = Date.parse('2026-12-20T16:20:40Z');
const policy = { rootFolderIds: Array.from({length:11}, (_,i) => 'root-' + i) };
const ids = (prefix,n) => Array.from({length:n}, (_,i) => prefix + String(i).padStart(4,'0'));
const mapIds = (prefix,n,fn) => Object.fromEntries(ids(prefix,n).map(id => ['drive:' + id, fn(id)]));
function fixture() {
  const state = {
    version:1, sync_token:'saved', drive_incremental_started_at:'2026-11-17T18:21:52Z',
    drive_change_token_at:'2026-12-07T14:23:35Z', drive_change_feed_position:'2026-12-04T20:50:00Z',
    drive_retry_feed_pending:false, drive_retry_single_turn:'retry', drive_retry_after:'drive:restore-0002',
    drive_repair_feed_turn:false, drive_policy_fingerprint:'fixture',
    drive_removal_recheck_error:'Earlier inventory was incomplete', drive_removal_recheck_after:'drive:legacy_owner_review0001',
    drive_change_page:{token:'saved', nextToken:'later', terminal:false, offset:17,
      changes:ids('change-',50).map((fileId,i) => ({fileId,removed:i<17,time:'2026-12-04T20:51:01Z'}))},
    drive_removal_review:{schema_version:7, issue_code:'SAFETY_REVIEW_REQUIRED', counts:{
      unresolved_absences:104, unresolved_access:0, present_in_scope:0, unresolved_transient:0,
      unresolved_not_returned:80, label_unavailable:24, pending_source_deletions:376 }},
    drive_first_load: [109,282].map((checked,i) => ({id:policy.rootFolderIds[i],shallow:false,checked})),
    drive_progress_recheck:{complete:false,after:'drive:proof-0005'},
    drive_accepted_parts:mapIds('proof-',1115,id => ({revision:'old',policy_fingerprint:'fixture',parts:[{source_id:id}]})),
    done:mapIds('proof-',1115,() => 'old'), drive_pending_removals:{}, drive_failures:{},
    drive_restore_pending:mapIds('restore-',325,id => ({id,reason:'current_database_unconfirmed'})),
  };
  // Independent unread observations need not have a matching failure.
  for (const uid of ids('drive:partial-',6)) recordUnreadInput(state,uid,'prior',{incomplete:true},start);
  syncDriveFirstLoad(state,policy,()=>{});
  state.drive_first_load[2].walk.scanned = 2863;
  requestDriveRepair(state,'fixture');
  const uids = ids('drive:held-',1000);
  Object.assign(state.drive_repair,{held_cursor:'drive:earlier',held_page:{uids,offset:295,next_cursor:uids.at(-1)},
    pending_folders:ids('drive:folder_change_needs_descendant_review',619)});
  for (const [reason,n,kept] of [['legacy_owner_review',32566,32566],['left_configured_roots',3188,2042],
    ['folder_change_needs_descendant_review',623,0],['removed_or_access_lost',9,0],
    ['replacement_family_needs_review',3,0],['source_policy',2,0]]) {
    ids(reason,n).forEach((id,i) => { state.drive_pending_removals['drive:'+id] = {
      id,reason,observed_at:'2026-12-19T00:00:00Z', ...(i<kept ? {resolution:'keep'} : {}) }; });
  }
  // Six media exclusions and one scanner refusal below finish the histogram.
  for (const [code,n] of Object.entries({non_text_media:4925,unsupported_extension:1801,download_limit:467,
    quality_refused:65,credential_refused:54,extraction_refused:25,shortcut_not_followed:11,
    file_unavailable:4,unread_input_held:1})) {
    ids(code,n).forEach((id,i) => {
      // One possible overlap. A non-retryable failure excludes one queued restore.
      if (code === 'extraction_refused' && i === 0) id = 'restore-0000';
      state.drive_failures['drive:'+id] = {id,code,version:'old',retryable:false,
        ...(code === 'extraction_refused' ? {failure_class:i<9?'parse':'no_text_layer'} : {})};
    });
  }
  return state;
}

for (const carried of [true,false]) test(carried
  ? 'spent recent window hands a carried decision error to ordinary Drive inventory'
  : 'same spent recent window without a carried decision error continues', async t => {
  const dir = mkdtempSync(join(tmpdir(),'drive-decision-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const manifest = join(dir,'manifest.json');
  writeFileSync(manifest,JSON.stringify({corpora:{google_drive:{enabled:true}}}));
  const state = fixture(), windows = [], reads = [], receipts = [], writes = [];
  if (!carried) delete state.drive_removal_recheck_error;
  const persist = () => writeFileSync(join(dir,'.brain-ingest-drive.json'),JSON.stringify(state));
  persist();
  const review = structuredClone(state.drive_removal_review);
  let clock = start, folderCalls = 0, saves = 0;
  const drive = {
    FOLDER_MIME:'folder', changeScope:()=>({inScope:true}), folderPathFor:()=>'', exclusionReason:()=>null,
    driveVersion:()=>'new', isPermanentFileFailure:()=>false,
    getFileMetadata(_,id) {
      if (id === 'change-0027') clock += 67000;
      return {id,name:id,mimeType:id.startsWith('root-')?'folder':'text/plain'};
    },
    listFolderPage() {
      folderCalls++;
      if (folderCalls > 1) {
        clock += 30000;
        throw Object.assign(new Error('folder slice spent'),{reason:'requestDeadline'});
      }
      return {files:[{id:'stored',parents:['root-2']}],nextToken:'next'};
    },
    toEnvelope:(_,file) => file.id >= 'change-0021' && file.id < 'change-0027'
      ? {skip:{code:'non_text_media',reason:'media'}}
      : {version:'new',envelope:{source_type:'drive',source_id:file.id,title:'Synthetic',
          content:'Synthetic text for the bounded writer.',metadata:{}}},
  };
  async function ingest(lease) {
    const result = await driveIncrementalCommand({
      drive,state,save(){saves++;},sourceName:'drive',policy,policyFingerprint:'fixture',flags:{},
      now:()=>clock,dailyRecent:lease.dailyRecent,deadlineAt:lease.deadlineAt,
      write(){},display:String,receipt:r=>receipts.push(r),firstLoadInventory:uids=>new Set(uids),
      readStoredFamilies(uids) {
        reads.push({window:windows.length+1,size:uids.length});
        clock = lease.deadlineAt;
        return new Set(uids);
      },
      batchStream,splitOversized,sanitize:v=>v,refusalOf:e=>e.source_id==='change-0027'?{reason:'scanner hold'}:null,
      acknowledgeOcr(){},rememberFamily(){},rememberAccepted(s,item){s.done[item.stateKey]=item.hash;},
      readDriveFamily:()=>true,readCurrentParts:({envelopes,proof})=>({parts:envelopes||proof.parts,
        database:{instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1}}),
      sendBatches({groups,onResult}) {
        const status = writes.length ? 'updated' : 'created';
        for (const item of groups.flat()) {writes.push(item.envelope.source_id);onResult(item,{status});}
        return {[status]:groups.flat().length};
      },
    });
    persist();
    windows.push({recent:lease.dailyRecent,last:state.drive_incremental_last_run,
      offset:state.drive_change_page?.offset,error:Boolean(state.drive_removal_recheck_error),
      pending:pendingDriveDecisionChecks(state,'drive').size,reads:reads.length,saves});
    return result;
  }
  const daily = await runDailyRefresh({
    plan:{ready:true,enabled:true,identity:{id:'fixture'},manifest_path:manifest,max_runtime_minutes:2,
      sources:[{key:'google_drive',run_key:'google_drive',source_names:['drive'],class:'machine-pull',owner:'daily-task',status:'ready'}]},
    scheduledInvocation:true,now:()=>new Date(clock),acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:()=>({}),
    runSource:(source,lease)=>cmdLoad(manifest,{flags:{only:source.run_key},lifecycleLockHeld:true,
      allowPartialRefresh:true,log(){},probes:{google_drive:()=>({connected:true})},commands:{ingestRemote:()=>ingest(lease)}}),
  });
  const [receipt] = daily.sources, first = windows[0];
  t.diagnostic(JSON.stringify({carried,windows,reads,status:receipt.status,reason:receipt.reason_code,issue:receipt.issue_code,
    progress:receipt.progress?.reason_code,queued:receipt.progress?.queued_work,
    ingest:receipts.filter(r=>r.status!=='indexing').map(r=>[r.status,r.issue_code])}));
  assert.ok(first.saves>0 && first.pending>0);
  assert.equal(first.error,carried);
  assert.equal(first.reads,0);
  assert.equal(first.offset,28);
  assert.equal(writes.length,4);
  assert.equal(state.sync_token,'saved');
  assert.equal(Object.keys(state.drive_restore_pending).length,325);
  assert.equal(Object.keys(state.drive_accepted_parts).length,1119);
  assert.equal(Object.keys(state.unread_inputs.items).length,7310);
  assert.equal(state.drive_retry_single_turn,'retry');
  assert.equal(state.drive_retry_feed_pending,false);
  assert.equal(state.drive_repair_feed_turn,false);
  assert.equal(state.drive_change_feed_position,'2026-12-04T20:51:01Z');
  assert.equal(state.drive_change_token_at,'2026-12-07T14:23:35Z');
  assert.equal(Object.keys(state.drive_pending_removals).length,36391);
  assert.deepEqual(state.drive_removal_review,review);
  assert.equal(state.drive_repair.held_page.offset,295);
  const expected = {created:1,updated:3,unchanged:0,refused:1,failed:0,scanned:11,skipped:7,complete:false,
    seeded:false,pages:0,recent_pass:true,progress_checked:false,pending_removals:1783,retained_removals:34608,
    failures:14,set_aside:7346,retryable_failures:0,recovery_pending:324,first_load:{complete:2,total:11,checked:3254},
    drive_feed_checked:false,review_required:false,started_at:new Date(start).toISOString(),completed_at:new Date(start+67000).toISOString()};
  for (const [key,value] of Object.entries(expected)) assert.deepEqual(first.last[key],value,key);
  assert.equal(Object.keys(first.last).length,24);
  assert.equal(receipt.progress.reason_code,'progress');
  assert.equal(receipt.progress.queued_work,9);
  assert.equal(receipt.progress.no_progress_count,0);
  assert.equal(receipt.progress.last_provider_check_at,null);
  assert.equal(first.last.more_history,true);
  assert.deepEqual(windows.map(w=>w.recent),[true,false]);
  assert.deepEqual(reads,[{window:2,size:97}]);
  assert.equal(windows[1].error,false);
  assert.equal(windows[1].last.first_load.checked,3255);
  assert.ok(windows.every(w=>w.last.more_history && !w.last.complete && !w.last.drive_feed_checked));
  assert.equal(receipts.filter(r=>r.status==='ready' && r.checkpoint_pending && !r.provider_check_complete).length,2);
  assert.equal(daily.status,'partial');
  assert.equal(receipt.status,'deferred');
  assert.equal(receipt.reason_code,'drive_continuation_budget');
  assert.equal(receipt.windows_completed,2);
  assert.equal(receipt.retry_policy,'next_scheduled_daily_run');
  assert.equal(receipt.more_history,true);
  assert.equal(receipt.freshness_advanced,false);
  assert.equal(receipt.issue_code,undefined);
});

for (const recent of [true,false]) test('decision veto survives ' + (recent?'a slow failed read after a write':'an expired ordinary window'), async () => {
  const state = {sync_token:'saved',drive_removal_recheck_error:'prior',
    drive_pending_removals:{'drive:check':{id:'check',reason:'removed_or_access_lost'}},
    drive_restore_pending:{'drive:restore':{id:'restore',reason:'current_database_unconfirmed'}}};
  let clock=start, reads=0, proofs=0;
  const result = await runDriveIncremental({state,sourceName:'drive',policy:{},dailyRecent:recent,save(){},
    now:()=>clock,validateProgress(){proofs++;if(!recent)clock+=67000;return false;},
    drive:{FOLDER_MIME:'folder',listChangePage:()=>({changes:[{fileId:'new'}],nextToken:'next',terminal:true}),
      getFileMetadata:(_,id)=>({id,mimeType:'text/plain'}),changeScope:()=>({inScope:true}),folderPathFor:()=>'',exclusionReason:()=>null},
    processFile:()=>({created:1}),readStoredFamilies(){reads++;clock+=67000;throw new Error('inventory failed');}});
  assert.equal(proofs,1);
  assert.equal(result.created,recent?1:0);
  assert.equal(reads,recent?1:0);
  assert.ok(state.drive_removal_recheck_error && pendingDriveDecisionChecks(state,'drive').size===1);
  assert.equal(result.more_history,false);
  assert.equal(result.drive_feed_checked,false);
  assert.equal(result.complete,false);
});

test('a quiet recent pass without measured movement cannot bypass a decision error', async () => {
  let clock=start, pages=0, proofs=0, reads=0;
  const state = {sync_token:'saved',drive_removal_recheck_error:'prior',
    drive_pending_removals:{'drive:check':{id:'check',reason:'removed_or_access_lost'}},
    drive_restore_pending:{'drive:restore':{id:'restore',reason:'current_database_unconfirmed'}}};
  const result = await runDriveIncremental({state,sourceName:'drive',policy:{},dailyRecent:true,save(){},
    now:()=>clock,validateProgress(){proofs++;clock+=67000;return false;},
    drive:{listChangePage(){pages++;return {changes:[],nextToken:'saved',terminal:true};}},
    readStoredFamilies(){reads++;return new Set();}});
  assert.equal(pages,1);
  assert.equal(proofs,1);
  assert.equal(reads,0);
  assert.equal(result.recovery_pending,1);
  assert.ok(state.drive_removal_recheck_error && pendingDriveDecisionChecks(state,'drive').size===1);
  assert.equal(result.more_history,false);
  assert.equal(result.complete,false);
  assert.equal(result.drive_feed_checked,false);
});
