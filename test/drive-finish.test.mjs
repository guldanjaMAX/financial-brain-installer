import test from 'node:test';
import assert from 'node:assert/strict';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';

const DAY = 86400_000;
const start = Date.parse('2026-12-01T12:00:00Z');
const database = { instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 };
const uid = 'drive:sample';
function fixture() {
  let clock = start, pages = 0;
  const state = { version:1, sync_token:'initial', done:{}, skipped:{}, credential_scanner_fingerprint:'scanner',
    drive_first_load:[{id:'root1',shallow:false,checked:1}] };
  const reads = [], sent = [], receipts = [], lines = [], saves = [];
  const file = {id:'sample',name:'sample.png',mimeType:'image/png',parents:['root1'],version:'one'};
  const h = {state,file,reads,sent,receipts,lines,saves, changes:['sample'], pages:()=>pages};
  const drive = { FOLDER_MIME:'folder', isPermanentFileFailure:()=>false,
    listChangePage: async () => ({changes:h.changes.map(fileId=>({fileId})),nextToken:'t'+(++pages),terminal:true}),
    getFileMetadata: async (_,id) => ['root1','root2'].includes(id) ? {id,mimeType:'folder',parents:[]} : {...file,id},
    changeScope: async () => ({inScope:true,folders:{},rootIds:['root1']}),
    exclusionReason:()=>null,folderPathFor:()=>'',driveVersion:f=>f.version,
    toEnvelope: async (_,f) => {
      reads.push(f.id);
      if (h.error) throw h.error();
      return {version:f.version,envelope:{source_type:'drive',source_id:f.id,content:'Sample text for this file.',metadata:{}}};
    } };
  const args = { drive,state,sourceName:'drive',policy:{rootFolderIds:['root1']},policyFingerprint:'settings',
    now:()=>clock, save:()=>saves.push(structuredClone(state)), scannerOn:true, scannerFingerprint:'scanner',
    write:s=>lines.push(s),display:String,sanitize:e=>e,refusalOf:()=>null,batchStream,splitOversized,
    receipt:async r=>{receipts.push(r);}, acknowledgeOcr:async()=>{},readDriveFamily:async()=>true,
    rememberAccepted:(s,p)=>{s.done[p.stateKey]=p.hash;},rememberFamily:()=>{},
    readCurrentParts:async ({envelopes,proof})=>({parts:(envelopes||proof.parts).map(({source_id})=>({source_id})),database}),
    sendBatches:async ({groups,onResult})=>{
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item,{status:'created'}); }
      return {created:groups.flat().length};
    }};
  return Object.assign(h,{args,run(day,flags={}) {
    clock=start+day*DAY;
    return driveIncrementalCommand({...args,flags,deadlineAt:clock+60_000});
  }});
}

const timeout = () => Object.assign(Error('scan timeout'), {photo_scan_timeout:true,code:'NETWORK_UNREACHABLE'});
for (const retry of ['edit','reset']) test('three distinct scan days set aside one revision until '+retry, async()=>{
  const h=fixture();
  h.error=timeout;
  for (const day of [0,0,0,1]) assert.equal((await h.run(day)).complete,false);
  assert.ok(h.reads.length>=4);
  assert.equal(h.state.drive_failures[uid].retryable,true);
  const third=await h.run(2);
  assert.equal(third.complete,true);
  assert.equal(third.set_aside,1);
  assert.equal(h.receipts.at(-1).docs_failed,0);
  assert.equal(h.receipts.at(-1).docs_refused,1);
  assert.match(h.lines.at(-1),/sample.png.*three days/i);
  assert.doesNotMatch(JSON.stringify(h.receipts),/sample.png/);
  const count=h.reads.length, pages=h.pages();
  assert.equal((await h.run(3)).complete,true);
  assert.ok(h.pages()>pages);
  assert.equal(h.reads.length,count);
  h.error=null;
  if(retry==='edit') h.file.version='two';
  else h.changes=[];
  assert.equal((await h.run(4,{reset:retry==='reset'})).complete,true);
  assert.deepEqual(h.sent,['sample']);
  assert.equal(h.state.drive_failures[uid],undefined);
});

test('a changed revision restarts the scan count and other outages never settle',async()=>{
  const h=fixture();
  h.error=timeout;
  await h.run(0); await h.run(1);
  h.file.version='two';
  assert.equal((await h.run(2)).complete,false);
  h.error=()=>Object.assign(Error('connection lost'),{code:'NETWORK_UNREACHABLE'});
  for(const day of [3,4,5]) await assert.rejects(h.run(day),/connection lost/);
  assert.ok(h.reads.length>=6);
  assert.equal(h.state.drive_failures[uid].retryable,true);
});

for(const retry of ['edit','reset']) test('an exhausted unread revision is listed, keeps the saved copy and retries on '+retry,async()=>{
  const h=fixture();
  h.changes=[];
  h.state.done[uid]='earlier';
  h.state.drive_failures={[uid]:{id:'sample',name:'sample.pdf',version:'one',retryable:false,
    observed_at:new Date(start-9*DAY).toISOString(),code:'unread_input_held'}};
  h.state.unread_inputs={version:1,items:{[uid]:{reason:'extraction_failed',attempts:3,original_available:true,
    recovery:'bounded_retry',coverage:{complete:false},revision:JSON.stringify(['one','settings',false,null]),
    status:'review',first_seen_at:start-9*DAY,last_attempt_at:start-DAY,next_retry_at:null}}};
  const result=await h.run(0);
  assert.ok(h.pages()>0);
  assert.equal(result.complete,true);
  assert.equal(result.set_aside,1);
  assert.equal(result.unread_inputs.review,1);
  assert.equal(h.receipts.at(-1).docs_failed,0);
  assert.equal(h.state.done[uid],'earlier');
  assert.match(h.lines.at(-1),/sample.pdf.*three tries/i);
  h.changes=['sample'];
  assert.equal((await h.run(1)).complete,true);
  assert.equal(h.reads.length,0);
  if(retry==='edit') h.file.version='two';
  else h.changes=[];
  assert.equal((await h.run(2,{reset:retry==='reset'})).complete,true);
  assert.deepEqual(h.sent,['sample']);
  assert.equal(h.state.unread_inputs.items[uid],undefined);
});

test('an extraction error reaches its existing retry limit and settles without hiding access failures',async()=>{
  const h=fixture();
  h.error=()=>Error('cannot read');
  h.args.dailyRecent=false;
  for (const day of [0,1]) assert.equal((await h.run(day)).complete,false);
  const last=await h.run(2);
  assert.equal(h.reads.length,3);
  assert.equal(last.complete,true);
  h.changes=[];
  h.state.drive_failures[uid]={...h.state.drive_failures[uid],code:'file_unavailable',retryable:false};
  assert.equal((await h.run(3)).complete,false);
  assert.equal(h.receipts.at(-1).docs_failed,1);
});

test('an exclusion edit updates only those files, keeps other removals and survives a restart',async()=>{
  const {drivePolicyFingerprint}=await import('../brain.mjs');
  const {exclusionReason}=await import('../connectors/google-drive.mjs');
  const h=fixture();
  const {state,args}=h;
  args.drive.exclusionReason=exclusionReason;
  args.policyFingerprintForIds=ids=>drivePolicyFingerprint({...args.policy,excludeFileIds:ids});
  const set=ids=>{
    args.policy.excludeFileIds=ids;
    args.policyFingerprint=args.policyFingerprintForIds(ids);
  };
  set([]);
  h.changes=['sample','second','third'];
  await h.run(0);
  assert.deepEqual(h.sent,h.changes);
  const original=state.drive_accepted_parts['drive:second'];
  delete state.drive_file_exclusions; // prior release with an empty exclusion list
  const removal={id:'kept',name:'old',reason:'trashed',observed_at:new Date(start).toISOString()};
  state.drive_pending_removals['drive:kept']=removal;
  state.done['drive:kept']='old';
  h.changes=[];
  set(['sample']);
  await h.run(1);
  assert.ok(h.pages()>=2);
  assert.equal(state.drive_accepted_parts[uid],undefined);
  assert.equal(state.drive_pending_removals[uid].reason,'source_policy');
  assert.equal(state.done[uid],'one');
  assert.equal(state.drive_scanned_versions[uid],undefined);
  assert.deepEqual(state.drive_accepted_parts['drive:second'],original);
  assert.deepEqual(state.drive_pending_removals['drive:kept'],removal);
  assert.deepEqual(h.reads,['sample','second','third']);
  assert.deepEqual(h.sent,h.reads);
  Object.assign(state,structuredClone(h.saves.at(-1)));
  set(['third']);
  for(let i=0;i<3;i++) await h.run(2+i);
  assert.deepEqual(h.reads,['sample','second','third','sample']);
  assert.deepEqual(h.sent,h.reads);
  assert.ok(state.drive_accepted_parts[uid]);
  assert.equal(state.drive_accepted_parts['drive:third'],undefined);
  assert.equal(state.drive_pending_removals['drive:third'].reason,'source_policy');
  assert.ok(state.drive_pending_removals['drive:kept']);
  args.policy.rootFolderIds.push('root2');
  set(['third']);
  await h.run(5);
  assert.ok(state.drive_restore_pending['drive:second'] || h.reads.filter(id=>id==='second').length>1);
});

test('a first exclusion edit after upgrade reuses only a provable earlier list',async()=>{
  const {drivePolicyFingerprint}=await import('../brain.mjs');
  const {exclusionReason}=await import('../connectors/google-drive.mjs');
  const h=fixture(),{args,state}=h;
  const policy=ids=>drivePolicyFingerprint({...args.policy,excludeFileIds:ids});
  args.drive.exclusionReason=exclusionReason;
  args.policyFingerprintForIds=policy;
  const first=policy(['skipped']);
  state.drive_policy_fingerprint=first;
  state.skipped['drive:skipped']='excluded by reviewed file-id policy';
  state.done['drive:other']='one';
  state.drive_accepted_parts={'drive:other':{revision:'one',policy_fingerprint:first,parts:[{source_id:'other'}],database}};
  const seen=[],metadata=args.drive.getFileMetadata;
  args.drive.getFileMetadata=(get,id)=>{seen.push(id);return metadata(get,id);};
  args.policy.excludeFileIds=['skipped','sample'];
  args.policyFingerprint=policy(args.policy.excludeFileIds);
  h.changes=[];
  await h.run(0);
  assert.ok(h.pages()>0);
  assert.ok(seen.includes('sample'));
  assert.ok(!seen.includes('skipped'));
  assert.equal(state.drive_accepted_parts['drive:other'].policy_fingerprint,policy([]));
  assert.deepEqual(h.reads,[]);
  assert.deepEqual(h.sent,[]);
  // The skip record alone cannot hide a reader or scope change.
  delete state.drive_file_exclusions;
  state.drive_accepted_parts['drive:other'].policy_fingerprint=args.policyFingerprint;
  args.policy.rootFolderIds.push('root2');
  args.policyFingerprint=policy(args.policy.excludeFileIds);
  await h.run(1);
  assert.ok(state.drive_restore_pending['drive:other'] || h.reads.includes('other'));
});
