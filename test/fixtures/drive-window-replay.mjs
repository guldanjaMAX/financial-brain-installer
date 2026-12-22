// Offline. node test/fixtures/drive-window-replay.mjs bench|trace|recent|manual|days|last [saveMs decisionMs changes]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveState, loadState, batchStream, splitOversized } from '../../ingest/run.mjs';
import { requestDriveRepair, syncDriveFirstLoad } from '../../operations/drive-repair.mjs';
import { driveIncrementalCommand } from '../../operations/drive-incremental.mjs';
import { revalidateIngestProgress } from '../../operations/ingest-part-proof.mjs';
import { runDailyRefresh } from '../../operations/daily-refresh-run.mjs';
import { recordAcceptedDocumentState } from '../../brain.mjs';

globalThis.fetch = () => assert.fail('unexpected network');
const start = Date.parse('2026-12-21T16:21:00Z');
const array = (n, fn) => Array.from({length:n}, (_,i) => fn(i));
const policy = {rootFolderIds:array(11, i => 'root'+i)};
const database = { instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 };
const geometry = {size:1000,overlap:100};
const held = i => 'held'+String(i).padStart(6,'0');
const parts = id => [{source_id:id,content_hash:'a'.repeat(64),chunk_count:1}];
const mix = {non_text_media:4847,unsupported_extension:1805,download_limit:469,quality_refused:69,
  credential_refused:55,extraction_refused:25,shortcut_not_followed:11,file_unavailable:4,
  ingest_write_failed:4,unread_input_held:1};

async function snapshot() {
  const s = {sync_token:'p0',drive_change_token_at:'2026-12-07T14:23:35Z',
    drive_change_feed_position:'2026-12-04T20:51:22Z',drive_incremental_started_at:'2026-11-30T00:00:00Z',
    done:{},skipped:{},drive_folders:{},drive_accepted_parts:{},drive_pending_removals:{},drive_failures:{},
    credential_scanner_fingerprint:'scanner',drive_restore_pending:{},drive_retry_feed_pending:false,
    drive_first_load:policy.rootFolderIds.slice(0,2).map(id=>({id,shallow:false,checked:1627}))};
  syncDriveFirstLoad(s,policy,()=>{});
  const walk = s.drive_first_load[2].walk;
  walk.scanned=172;
  walk.folders[0].page_token='172';
  requestDriveRepair(s,'scope');
  const repair=s.drive_repair;
  repair.held_page={uids:array(1000,i=>'drive:'+held(i)),offset:543,next_cursor:'drive:'+held(999)};
  for(let i=0;i<50283;i++) {
    const id=held(i), uid='drive:'+id;
    s.done[uid]='v1';
    s.drive_accepted_parts[uid]={revision:'v1',policy_fingerprint:'scope',database,geometry,parts:parts(id)};
  }
  for(let i=0;i<8183;i++) s.drive_folders['folder'+i]={name:'Example '+i,parents:['root0']};
  for(let i=0;i<36391;i++) {
    const id='review'+i, uid='drive:'+id;
    s.drive_pending_removals[uid]={id,reason:i<623?'folder_change_needs_descendant_review':'trashed',
      observed_at:'2026-12-21T12:00:00Z'};
    if(i<623) repair.pending_folders.push(uid);
  }
  for(let i=0;i<325;i++) s.drive_restore_pending['drive:restore'+i]={id:'restore'+i,reason:'current_database_unconfirmed'};
  for(const [code,n] of Object.entries(mix)) for(let i=0;i<n;i++) {
    const id=code==='extraction_refused' && !i?'restore99':code+i;
    s.drive_failures['drive:'+id]={id,code,reason:code,version:'v1',retryable:code==='ingest_write_failed'};
    s.skipped['drive:'+id]=code;
  }
  assert.equal(Object.keys(s.drive_failures).length,7290);
  for(let i=7290;i<379472;i++) s.skipped['drive:skip'+i]='outside the watched folders';
  // Use the real fingerprint and a resumable one-part proof cursor.
  await revalidateIngestProgress({state:s,source:'drive',proofs:s.drive_accepted_parts,
    checkpointKey:'drive_progress_recheck',policyFingerprint:'scope',read:({proof})=>proof,save(){},maxEntries:100});
  // Spread synthetic name padding over the skip map for a 99.8 MB pretty-printed snapshot.
  const missing=99800000-Buffer.byteLength(JSON.stringify(s,null,2));
  const count=379472-7290;
  for(let i=0;i<count;i++) s.skipped['drive:skip'+(7290+i)]+='x'.repeat(Math.floor(missing/count)+Number(i<missing%count));
  return s;
}

async function benchmark() {
  const dir=mkdtempSync(join(tmpdir(),'drive-save-')), file=join(dir,'example.json');
  try {
    const s=await snapshot(), ms=[];
    for(let i=0;i<9;i++) {
      const t=performance.now();
      saveState(file,s);
      ms.push(Math.round(performance.now()-t));
    }
    const bytes=statSync(file).size;
    assert.equal(bytes,99800000);
    const t=performance.now();
    const restored=loadState(file,{strict:true});
    assert.equal(restored.drive_repair.held_page.offset,543);
    console.log(JSON.stringify({node:process.version,os:process.platform,bytes,ms,
      medianMs:[...ms].sort((a,b)=>a-b)[4],loadMs:Math.round(performance.now()-t)}));
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

if(process.argv[2]==='bench') await benchmark();

const saveMs=Number(process.argv[3]??2068);
const decisionMs=Number(process.argv[4]??1200);
const changes=Number(process.argv[5]??140);
const callMs=400;
const file=id=>({id,name:id+'.txt',parents:['root2'],mimeType:'text/plain'});
const page=n=>({changes:array(Math.min(50,Math.max(0,changes-n)),i=>({fileId:'new'+(n+i),
  time:new Date(start-14*86400000+(n+i+1)*14*86400000/changes).toISOString()})),
  terminal:n+50>=changes,nextToken:'p'+Math.min(n+50,changes)});

async function model(mode) {
  const s=await snapshot();
  let clock=start, day=0, current=null, all=null, row, history=0, windows=0;
  const writes=new Set();
  const example=mode==='decision'||mode==='held';
  if(example){
    // Two possible last windows. No recorded request times were supplied.
    s.drive_change_page={token:'p0',...page(0),offset:0};
    s.drive_history_turn=true;
    const walk=s.drive_first_load[2].walk;
    walk.page={offset:0,nextToken:'200',files:[file('oldAdded'),...array(mode==='decision'?8:7,i=>file('oldGone'+i)),
      file('ingest_write_failed0'),file('oldLater')]};
  }
  const event=(kind,cost=callMs)=>{
    const last=row.steps.at(-1);
    if(last?.kind===kind){last.count++;last.ms+=cost;}
    else row.steps.push({kind,count:1,ms:cost});
    clock+=cost;
  };
  const save=()=>{row.saves++;clock+=saveMs;};
  let rootReads=0;
  const phase=id=>id.startsWith('new')?'change':id.startsWith('held')?'repair':
    id.startsWith('old')||example?'walk':'retry';
  const drive={
    FOLDER_MIME:'folder',changeScope:(_,f)=>({inScope:!f.id.startsWith('oldGone')}),exclusionReason:()=>null,folderPathFor:()=>'',
    driveVersion:()=> 'v1',isPermanentFileFailure:()=>false,
    listChangePage(_,token){event('listChanges');return page(Number(token.slice(1)));},
    getFileMetadata(_,id) {
      if(id.startsWith('root')){
        // The walk passes an individual folder before a listing. Root verification runs in fours.
        if(id==='root0') rootReads=0;
        if(id==='root0'||rootReads%11)
          event('root',rootReads++%4?0:callMs);
        else event('folder');
        return {id,mimeType:'folder'};
      }
      event(phase(id),mode==='held'&&id.startsWith('held')?20508:callMs);
      return file(id);
    },
    listFolderPage(_, {folderId,pageToken}){
      event('listFolder');
      const n=Number(pageToken??0), count=folderId==='root2'?3000:20;
      return {files:array(Math.min(count-n,50),i=>file('old'+folderId+'_'+(n+i))),
        nextToken:n+50<count?String(n+50):null};
    },
    toEnvelope(_,f){
      event(phase(f.id));
      if(example && f.id==='ingest_write_failed0')throw Object.assign(new Error('item read failed'),{code:'item'});
      return {version:'v1',envelope:{source_id:f.id,source_type:'drive',content:'Sample document.',metadata:{}}};
    },
  };
  const run=async lease=>{
    row={day,window:++windows,recent:lease.dailyRecent,saves:0,steps:[]};
    const before=clock, checked=history;
    save(); // account binding in cmdIngestRemote
    const result=await driveIncrementalCommand({
      drive,state:s,sourceName:'drive',policy,policyFingerprint:'scope',scannerFingerprint:'scanner',flags:{},
      save,now:()=>clock,deadlineAt:lease.deadlineAt,dailyRecent:lease.dailyRecent,
      write(line){
        if(!line.startsWith('Drive window'))return;
        row.line=line;
        if(mode==='manual')console.log(JSON.stringify({command:day,elapsed:clock-start,line,
          token:s.sync_token,offset:s.drive_change_page?.offset,checkedAt:s.drive_change_token_at}));
      },display:String,receipt(){},
      readStoredFamilies(uids){event('decisions',mode==='decision'?24576:decisionMs);return new Set(uids);},
      firstLoadInventory(uids){event('inventory');return new Set(example?[]:uids.filter(uid=>Number(uid.split('_')[1])%5!==0));},
      readStoredPage(cursor){
        event('heldPage');
        const n=Number(cursor.slice(-6))+1;
        const ids=array(Math.min(1000,50283-n),i=>'drive:'+held(n+i));
        return {families:new Set(ids),nextCursor:n+1000>=50283?null:ids.at(-1)};
      },
      isOwnerRemoved(uid){event(phase(uid.slice(6)));return false;},
      batchStream,splitOversized,sanitize:v=>v,refusalOf:()=>null,rememberFamily(){},acknowledgeOcr(){},
      rememberAccepted:recordAcceptedDocumentState,
      readDriveFamily({id}){event(phase(id));return true;},
      readCurrentParts({proof:prior,envelopes,deadlineAt}){
        const id=(prior?.parts||envelopes)[0].source_id;
        event(deadlineAt?'proof':phase(id));
        return {database,geometry,parts:parts(id)};
      },
      sendBatches({groups,onResult,saveState:persist}){
        for(const item of groups.flat()){
          const id=item.envelope.source_id;
          event(phase(id));
          assert.ok(!writes.has(id),'unexpected duplicate');
          writes.add(id);
          onResult(item,{status:'created'});
        }
        persist();
        return {created:1};
      },
    });
    if(result.feed_caught_up && !current)current=day;
    if(result.first_load.complete===11 && !all)all=day;
    history=result.first_load.checked;
    Object.assign(row,{elapsed:clock-before,reported:Date.parse(s.drive_incremental_last_run.completed_at)-
      Date.parse(s.drive_incremental_last_run.started_at),saveTime:saveMs*row.saves,added:result.created,
      failed:result.failed,skipped:result.skipped,retries:result.retryable_failures,
      scanned:result.scanned,pages:result.pages,token:s.sync_token,offset:s.drive_change_page?.offset,
      held:s.drive_repair.held_page?.offset,eligible:result.recovery_pending,more:result.more_history,
      proof:result.progress_checked,walked:history-checked,checked:history,complete:result.first_load.complete});
    if(mode==='manual')console.log(JSON.stringify({command:day,elapsed:clock-start,token:s.sync_token,
      offset:row.offset,saves:row.saves,retries:result.retryable_failures}));
    else if(mode!=='days'||windows<=5)console.log(JSON.stringify(row));
    assert.equal(result.complete,false);
    assert.equal(result.drive_feed_checked,false);
    if(example)assert.deepEqual([row.added,row.failed,row.scanned,row.skipped,row.pages,row.proof,row.more,
      row.eligible,row.retries,row.complete,row.reported],[1,1,10,1,0,false,false,324,4,2,69000]);
    else assert.equal(result.failed,0);
    return {more_history:result.more_history,entries:[{key:'google_drive',status:'partial',recent_pass:result.recent_pass}]};
  };
  history=3426;
  if(example)return run({dailyRecent:false,deadlineAt:clock+960000});
  if(mode==='manual'){
    while(s.drive_change_token_at==='2026-12-07T14:23:35Z' && day<10){
      day++;
      await run({dailyRecent:false,deadlineAt:Infinity});
    }
    assert.equal(s.sync_token,'p'+changes);
    return;
  }
  if(mode!=='days'){
    day=1;
    for(let i=0;i<5;i++)await run({dailyRecent:mode==='recent'&&!i,deadlineAt:clock+960000});
    return;
  }
  const source={key:'google_drive',run_key:'google_drive',source_names:['drive'],class:'machine-pull',owner:'daily-task',status:'ready'};
  const plan={ready:true,enabled:true,identity:{id:'simulation'},sources:[source],max_runtime_minutes:16};
  // Only positions changing in this fixture. No ID, file or wall-time data goes to a log.
  const checkpoint=()=>({checkpoint_revision:JSON.stringify([s.sync_token,s.drive_change_page?.offset,
    s.drive_repair.held_cursor,s.drive_repair.held_page?.offset,history,writes.size]),phase:'history',queued_work:9});
  while((!current||!all)&&day<100) {
    clock=start+day++*86400000;
    const prev=windows;
    await runDailyRefresh({plan,scheduledInvocation:true,now:()=>new Date(clock),
      acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:()=>({}),readCheckpoint:checkpoint,
      runSource:(_,lease)=>run(lease)});
    assert.ok(windows>prev);
    console.log(JSON.stringify({day,windows,current,all,history,token:s.sync_token,offset:s.drive_change_page?.offset,
      eligible:row.eligible,held:s.drive_repair.held_page?.offset}));
  }
  assert.equal(history,6414);
  assert.equal([...writes].filter(id=>id.startsWith('new')).length,changes);
  assert.equal([...writes].filter(id=>id.startsWith('old')).length,597);
  assert.ok(current&&all);
  console.log(JSON.stringify({saveMs,decisionMs,changes,windows,current,all}));
}
if(['days','trace','recent','manual'].includes(process.argv[2])) await model(process.argv[2]);
if(process.argv[2]==='last')for(const mode of ['decision','held'])await model(mode);
