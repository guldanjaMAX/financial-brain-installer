import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdIngestLocal, credentialScannerFingerprint } from '../brain.mjs';
import * as local from '../ingest/run.mjs';
import { folderLoadCounts } from '../operations/folder-load.mjs';
import { readMailAttachments } from '../connectors/microsoft-mail-attachments.mjs';
import { syncMicrosoftGraph } from '../connectors/microsoft-graph.mjs';
import { toEnvelope } from '../connectors/google-drive.mjs';
import { virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const at = Date.parse('2026-12-22T05:00:00Z');
const message = 'Photos are left out, as you chose.';
function setup(first = false) {
  const clock = virtualClock(at);
  const state = { version:1, done:{}, skipped:{}, credential_scanner_fingerprint:'scanner',
    ...(!first && { drive_first_load:[{id:'root0',shallow:false,checked:0}], sync_token:'c0', drive_incremental_started_at:new Date(at).toISOString() }) };
  const w = world({clock,state});
  const run = (photos, extra = {}) => clock.run(() => w.run({...w.fast, photos, ...extra}));
  return {w,state,run};
}

for (const first of [true,false]) test('Drive excludes images before '+(first ? 'first load reads' : 'change downloads'), async () => {
  const {w,state,run} = setup(first);
  for (const id of ['note','scan','other']) {
    w.add(id,id === 'note' ? 'text' : 'photo');
    if (!first) w.change(id,at);
  }
  Object.assign(w.files.get('other'),{name:'other.WEBP',mimeType:'application/octet-stream'});
  const r = await run(false);
  assert.ok(w.seen[first ? 'folder' : 'list'] > 0);
  assert.equal(w.seen.download,1);
  assert.deepEqual([...w.stored.keys()],['note']);
  assert.equal(r.photos_off,2);
  assert.equal(r.failed + r.refused + r.failures,0);
  assert.equal(Object.keys(state.drive_photo_queue || {}).length,0);
  assert.equal(r.unread_inputs.count,0);
  assert.ok(w.lines.join('\n').includes(message));
  if (!first) assert.equal(r.complete,true);
});

test('a finished Drive keeps saved photos and its cursor across both choices', async () => {
  const {w,state,run} = setup();
  w.add('kept','photo'); w.change('kept',at);
  await run();
  assert.ok(w.stored.has('kept'));
  const revision = state.done['drive:kept'];
  w.add('hidden','photo'); w.change('hidden',at+1);
  w.change('kept',at+2);
  const excluded = await run(false);
  assert.equal(state.sync_token,'c3');
  assert.equal(excluded.photos_off,2);
  assert.equal(excluded.pending_removals,0);
  assert.equal(state.done['drive:kept'],revision);
  w.add('later','photo'); w.change('later',at+3);
  await run(true);
  assert.equal(state.sync_token,'c4');
  assert.deepEqual([...w.stored.keys()].sort(),['kept','later']);
  assert.equal(w.seen.scan,2);
  assert.equal(w.seen.folder || 0,0);
});

test('a saved photo queue is settled even during a storage hold', async () => {
  const {w,state,run} = setup();
  w.add('queued','photo'); w.change('queued',at);
  const receipt = async () => ({storage_percent:95});
  await run(true,{receipt});
  assert.ok(state.drive_photo_queue['drive:queued']);
  const result = await run(false,{receipt});
  assert.equal(result.photos_off,1);
  assert.deepEqual(state.drive_photo_queue,{});
  assert.equal(result.complete,true);
  assert.equal(w.seen.download || 0,0);
});

test('Drive reader rejects a MIME-only image before a body request', async () => {
  let calls = 0;
  const r = await toEnvelope(async ()=>'fixture',{name:'receipt',id:'a',mimeType:'image/jpeg',size:1},
    {photos:false},{fetchImpl:async()=>{calls++; return new Response('a');}});
  assert.equal(r.skip.code,'photos_off');
  assert.equal(calls,0);
});

test('folder keeps old copies, counts choices separately and still routes PDFs to the scan reader', async t => {
  const dir = mkdtempSync(join(tmpdir(),'photos-off-')), root = join(dir,'source'), path = join(dir,'manifest.json');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(root);
  const m = {brain:{domain:'brain.invalid'},safety:{ocr:{enabled:true,photos:false}}};
  writeFileSync(path,JSON.stringify(m));
  const names = ['kept.JpG','a.heic','b.webp','c.GIF','d.TIFF','e.png','f.avif','g.bmp'];
  for (const name of [...names,'scan.pdf']) writeFileSync(join(root,name),'fixture');
  const counts = folderLoadCounts(), reads = [], receipts = [], output = [];
  const state = {version:1,done:{'kept.JpG':'old'},skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint(true)};
  for (const key of ['log','warn','error']) t.mock.method(console,key,(...args)=>output.push(args.join(' ')));
  const run = () => cmdIngestLocal(m,path,{path:root,source:'upload'},{
    withSourceIngestLock:async (_,fn)=>fn({assertOwned(){}}),folderLoadCounts:counts,
    resolveBaseUrl:async ()=>'https://brain.invalid',resolveAdminKey:()=>'fixture',
    ingestNowMs:()=>at,
    ingestLib:async()=>({...local,walk:(root,options)=>{
      const result = local.walk(root,options);
      for (const file of result.files) {
        const ns = String((at + (file.name === 'later.png' ? 1000 : -1000))*1e6);
        file._localApproval = {identity:{ctimeNs:ns,mtimeNs:ns}};
      }
      return result;
    },loadState:()=>state,saveState(){},prepare:async(file,options)=>{
      reads.push([file.name,typeof options.ocr]);
      return {hash:'old',envelope:{source_id:file.rel,source_type:'upload',title:file.name,content:'Synthetic readable document.'}};
    }}),
    listStoredSourceFamilies:async()=>new Set(['upload:kept.JpG']),
    reportBacklog:async()=>{},postSourceReceipt:async (_base,_key,row)=>{receipts.push(row);return row;},
    sendBatches:async({groups,onResult})=>{
      for (const item of groups.flat()) onResult(item,{source_id:item.envelope.source_id,status:'created'});
      return {created:groups.flat().length,updated:0,failed:0,refused:0,unchanged:0};
    },
    removalPlanRequest:async({body})=>{
      assert.equal(body.action,'preview');
      return {marker:{instance:'fixture',nonce:'fixture',generation:1,runtime:'fixture'},targets:[],documents:0};
    },
  });
  const result = await run();
  assert.ok(reads.some(([name])=>name==='scan.pdf'));
  assert.deepEqual(reads,[['scan.pdf','function']]);
  assert.equal(result.photos_off,names.length);
  assert.equal(result.docs_refused,0);
  assert.equal(receipts.at(-1).complete_sweep,true);
  assert.equal(state.done['kept.JpG'],'old');
  assert.deepEqual(Object.keys(state.removed || {}),[]);
  assert.ok(counts.line().includes(message));
  assert.ok(output.join('\n').includes(message));
  m.safety.ocr.photos = true;
  writeFileSync(path,JSON.stringify(m));
  reads.length = 0;
  writeFileSync(join(root,'later.png'),'fixture');
  await run();
  assert.deepEqual(reads.map(([name])=>name).sort(),['later.png','scan.pdf']);
});

test('Microsoft keeps the delta and skips images before fetching a download URL', async () => {
  const requests = [], next = 'https://graph.microsoft.com/v1.0/drives/d/root/delta?delta=next';
  let downloads = 0;
  const run = (photos,cursor) => syncMicrosoftGraph({photos,cursor,accessToken:'fixture',driveIds:['d'],
    includePersonalDrive:false,includeCalendar:false,mailFolderIds:[],ocr:{photo:async()=>assert.fail('scan')},
    fetchImpl:async input=>{
      const url = new URL(input);
      if (url.hostname==='fixture.sharepoint.com') { downloads++; return new Response('fixture'); }
      requests.push(url.href);
      return Response.json({value:cursor ? [] : [['x','image/png'],['y.gif','application/octet-stream']].map(([name,mimeType])=>({
        id:name,name,file:{mimeType},'@microsoft.graph.downloadUrl':'https://fixture.sharepoint.com/file'})),'@odata.deltaLink':next});
    }});
  const result = await run(false);
  assert.equal(requests.length,1);
  assert.equal(downloads,0);
  assert.equal(result.photos_off,2);
  assert.equal(result.coverage_incomplete,false);
  assert.equal(result.provider_check_complete,true);
  assert.equal(result.skipped_count,0);
  assert.deepEqual(result.documents,[]);
  await run(true,result.proposed_cursor);
  assert.equal(requests[1],next);
});

test('Microsoft image attachments count separately from unreadable originals', async () => {
  let calls = 0;
  const result = await readMailAttachments({photos:false, messages:new Map([['m',{message:{hasAttachments:true},folderId:'f'}]]),
    removed:new Set(),folderIds:new Set(['f']),auth:{accessToken:'fixture',fetchImpl:async()=>{
      calls++;
      return Response.json({value:[{id:'x',name:'x.png',contentType:'image/png','@odata.type':'#microsoft.graph.fileAttachment'}]});
    }}});
  assert.equal(calls,1);
  assert.equal(result.photos_off,1);
  assert.equal(result.gaps.size,0);
  assert.deepEqual(result.pending,[]);
});
