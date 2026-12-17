import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as drive from '../connectors/google-drive.mjs';
import { runDriveIncremental, renderDriveIncrementalStatus } from '../operations/drive-incremental.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { requestDriveRepair } from '../operations/drive-repair.mjs';
import { loadState, saveState } from '../ingest/run.mjs';
import { activateSetupGoogleSources } from '../operations/installer-google-sources.mjs';
import { runSetupGoogleLoad } from '../operations/installer-google-load.mjs';

const folder = (id, parents = []) => ({id,parents,name:id,mimeType:drive.FOLDER_MIME,trashed:false});
const books = (parent, count = 50) => Array.from({length:count}, (_,i) => ({
  id:`${parent}_${i}`,parents:[parent],name:`Record ${i}.txt`,mimeType:'text/plain',trashed:false,
}));
const now = () => Date.parse('2026-12-06T12:00:00Z');

function fixture({roots = ['approved'], files = [folder('approved'), ...books('approved')],
  state = {}, stored = new Map(), changes = []} = {}) {
  let saved = structuredClone(state);
  const writes = [], calls = [], inventory = [];
  const api = async input => {
    const url = new URL(input);
    const id = decodeURIComponent(url.pathname.split('/').at(-1));
    const cursor = url.searchParams.get('pageToken');
    calls.push({id,cursor});
    if (id === 'startPageToken') return Response.json({startPageToken:'initial'});
    if (id === 'changes') return Response.json({changes:cursor === 'initial' ? changes : [],newStartPageToken:'live'});
    if (id === 'files') {
      const parent = url.searchParams.get('q').match(/^'([^']+)'/)[1];
      const start = Number(cursor?.slice(1) ?? 0);
      const children = files.filter(file => file.parents.includes(parent === 'root' ? 'approved' : parent));
      const end = start + Math.min(25, Number(url.searchParams.get('pageSize')));
      return Response.json({files:children.slice(start,end),...(end < children.length ? {nextPageToken:`p${end}`} : {})});
    }
    const file = files.find(file => file.id === (id === 'root' ? 'approved' : id));
    assert.ok(file, 'fixture metadata exists');
    return Response.json(file);
  };
  const opts = {fetchImpl:api,attempts:1};
  const connector = {
    ...drive,
    startPageToken:(token,more) => drive.startPageToken(token,{...more,...opts}),
    getFileMetadata:(token,id,more) => drive.getFileMetadata(token,id,{...more,...opts}),
    listChangePage:(token,cursor,more) => drive.listChangePage(token,cursor,{...more,...opts}),
    listFolderPage:(token,page) => drive.listFolderPage(token,{...page,opts:{...page.opts,...opts}}),
    listRootedFilesPreview:(token,more) => drive.listRootedFilesPreview(token,{...more,opts}),
    changeScope:(token,file,policy) => drive.changeScope(token,file,{...policy,opts:{...policy.opts,...opts}}),
  };
  const readStoredFamilies = async uids => {
    inventory.push(uids);
    return new Set(uids.filter(uid => stored.has(uid)));
  };
  const run = async ({policy = {}, process, persist, ...extra} = {}) => {
    const state = structuredClone(saved);
    return runDriveIncremental({drive:connector,getToken:async ()=>'synthetic',state,
      save:() => { persist?.(state); saved = structuredClone(state); },
      sourceName:'drive',policy:{rootFolderIds:roots,...policy},policyFingerprint:'synthetic',now,
      processFile:async file => {
        process?.(file);
        const uid = `drive:${file.id}`;
        writes.push(uid);
        const existing = stored.has(uid);
        stored.set(uid,'fixture new text');
        state.done[uid] = 'fixture revision';
        return existing ? {updated:1} : {created:1};
      },
      readStoredFamilies,firstLoadInventory:readStoredFamilies,
      readStoredPage:async () => ({families:new Set(),nextCursor:null}),
      ...extra,
    });
  };
  return {run,writes,calls,stored,inventory,connector,checkpoint:() => saved};
}

for (const trashChild of [false, true]) test('daily Drive resumes 2 of 11 selections' +
  (trashChild ? ' after a queued child is trashed' : ' alongside additions repair'), async t => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-resume-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const path = join(dir, '.brain-ingest-drive.json');
  const roots = Array.from({length:11}, (_, i) => 'approved' + i);
  const child = folder('child', [roots[2]]);
  const prefix = books(roots[2], 27);
  const rest = [...books('sibling', 27), ...roots.slice(3).flatMap(id => books(id, 2))];
  const files = [...roots.map(id => folder(id)), ...prefix, child, folder('sibling', [roots[2]]),
    ...books('child', 1), ...rest];
  const changes = books('outside', 38).map(file => ({fileId:file.id, file:{...file, parents:[]}}));
  const stored = new Map(prefix.slice(0,23).map(file => ['drive:' + file.id, 'prior']));
  const h = fixture({roots, files, stored, changes, state:{sync_token:'initial',
    drive_first_load:roots.slice(0,2).map(id => ({id, shallow:false, checked:980}))}});
  const first = await h.run();
  assert.deepEqual(first.first_load, {complete:2, total:11, checked:1989});
  assert.equal(first.created, 4);
  assert.equal(first.scanned, 38 + 4 + 2);
  const initial = h.checkpoint();
  assert.equal(initial.drive_first_load[2].walk.folders[0].id, child.id);
  if (!trashChild) requestDriveRepair(initial, 'synthetic');
  saveState(path, initial);
  child.trashed = trashChild;

  const source = {key:'google_drive', run_key:'google_drive', source_names:['drive'],
    class:'machine-pull', owner:'daily-task', status:'ready'};
  const plan = {ready:true, enabled:true, identity:{id:'fixture-daily'}, sources:[source],
    manifest_path:join(dir,'manifest.json'), max_runtime_minutes:1};
  writeFileSync(plan.manifest_path, '{}');
  const completed = [2];
  let last;
  for (let day = 1; day <= 15 && !last?.complete; day++) {
    let clock = now() + day * 86400000;
    // Each daily gets one bounded window and starts from disk, including
    // any unfinished folder page. Do not retain an in-memory walk.
    const daily = await runDailyRefresh({plan, now:() => new Date(clock),
      acquireLock:() => ({assertOwned() {},release() {}}),
      readFreshness:() => last?.complete ? {drive:{last_successful_run_at:new Date(clock).toISOString()}} : {},
      runSource:async (_source, lease) => {
        const next = fixture({roots, files, stored, state:loadState(path, {strict:true})});
        last = await next.run({deadlineAt:lease.deadlineAt, now:() => clock,
          processFile:async file => {
            const uid = 'drive:' + file.id;
            if (stored.has(uid)) return {unchanged:1};
            stored.set(uid, 'added');
            return {created:1};
          }});
        saveState(path, next.checkpoint());
        completed.push(last.first_load.complete);
        clock = lease.deadlineAt;
        return {loaded:1, more_history:last.more_history, failed:!!last.first_load_error};
      }});
    if (last?.more_history) {
      assert.equal(daily.sources[0].freshness_advanced, false);
      assert.equal(daily.sources[0].reason_code, 'drive_continuation_budget');
    }
  }
  t.diagnostic('Completed selections by day: ' + completed.join(', '));
  assert.equal(last?.first_load.complete, 11);
  assert.equal(last.complete, true);
  assert.equal(last.more_history, false);
  assert.deepEqual([...new Set(completed)], [2,3,4,5,6,7,8,9,10,11]);
  assert.equal(last.first_load.checked, 1989 + rest.length + Number(!trashChild));
  for (const file of rest) assert.ok(stored.has('drive:' + file.id));
  assert.equal(stored.has('drive:child_0'), !trashChild);
  assert.equal(stored.get('drive:approved2_0'), 'prior');
});

test('a missing or mismatched child and a trashed approved root still hold the walk', async () => {
  const files = [folder('approved'), folder('child',['approved']), ...books('child',1)];
  const h = fixture({files});
  await h.run({limits:{maxPages:1}});
  const expected = h.checkpoint().drive_first_load;
  for (const response of [null, {...folder('different'), trashed:true}]) {
    const adapter = {...h.connector, getFileMetadata:(get,id,opts) => id === 'child'
      ? response : h.connector.getFileMetadata(get,id,opts)};
    const run = await h.run({drive:adapter});
    assert.ok(run.first_load_error);
    assert.deepEqual(h.checkpoint().drive_first_load, expected);
  }
  await h.run();
  assert.deepEqual(h.writes, ['drive:child_0']);
  const root = fixture({files:[{...folder('approved'),trashed:true}]});
  await assert.rejects(root.run(), /folder is unavailable/);
  assert.equal(root.checkpoint().drive_first_load[0].walk.folders[0].id, 'approved');
});

test('PC begins a 50-file history at connection and resumes it from the saved provider page', async () => {
  const h = fixture();
  const limits = {maxPages:1,maxFiles:50};
  const first = await h.run({limits});
  const firstCount = h.stored.size;
  const second = await h.run({limits});
  console.log(`PC new approved root: ${firstCount}/50 then ${h.stored.size}/50`);
  assert.equal(firstCount,25);
  assert.equal(h.stored.size,50);
  assert.equal(first.seeded,true);
  assert.equal(second.complete,true);
  assert.equal(h.calls.filter(call => call.id === 'startPageToken').length,1);
  assert.deepEqual(h.calls.filter(call => call.id === 'files').map(call => call.cursor),[null,'p25']);
  assert.match(renderDriveIncrementalStatus(h.checkpoint()), /first load 1 of 1 approved folder selections checked/);
  assert.deepEqual(h.checkpoint().drive_pending_removals,{});
});

test('Setup keeps the three-file starter and the regular PC runner loads the rest', async t => {
  const dir = mkdtempSync(join(tmpdir(),'drivefirst-setup-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const manifest = join(dir,'brain.manifest.json');
  writeFileSync(manifest,'{"corpora":{"google_drive":{"enabled":false}}}');
  const h = fixture({roots:['root']});
  const start = async (path,scopes) => {
    await runSetupGoogleLoad(path,scopes.join(','),{brain:{
    runCliCommandWithCredentialBoundary:async (_command, run) => run(),
    cmdLoad:async (_manifest,options) => {
      assert.equal(options.installerGoogleSample,true);
      await h.run({bootstrapLimit:Number(options.flags.limit)});
    },
    }});
    return {started:true};
  };
  await activateSetupGoogleSources(manifest,['drive'],'synthetic',{
    assertSameBrain(){},
    withLock:async run => run(),
    installDaily:async () => ({schedule:{installed:true,enabled:true,verified:true}}),
    writeManifest:(path,m) => writeFileSync(path,JSON.stringify(m)),
    startLoad:start,
  });
  const sampled = h.stored.size;
  await h.run();
  console.log(`PC Setup and daily: ${sampled}/50 then ${h.stored.size}/50`);
  assert.equal(sampled,3);
  assert.equal(h.stored.size,50);
  assert.equal(new Set(h.writes).size,h.writes.length);
});

test('PC expands only the new root and never rewrites a stored revision or restores a removed item', async () => {
  const documents = books('added');
  const old = new Map([['drive:old_0','accepted order'],['drive:added_0','accepted prior revision']]);
  const h = fixture({roots:['old','added'],files:[folder('old'),folder('added'),...books('old',1),...documents],
    state:{sync_token:'live',drive_first_load:[{id:'old',shallow:false}]},stored:old});
  const options = {limits:{maxPages:1,maxFiles:50},isOwnerRemoved:async uid=>uid==='drive:added_1'};
  await h.run(options);
  const first = h.writes.length;
  await h.run(options);
  console.log(`PC expansion: ${first} then ${h.writes.length} newly added with 2 retained and 1 owner removal`);
  assert.equal(first,23);
  assert.equal(h.writes.length,48);
  assert.equal(old.get('drive:added_0'),'accepted prior revision');
  assert.ok(!old.has('drive:added_1'));
  assert.ok(!h.calls.some(call => call.id === 'startPageToken'));
  assert.deepEqual(h.checkpoint().drive_pending_removals,{});
});

test('PC keeps the exact folder page and offset across an interrupted accepted write', async () => {
  const h = fixture();
  let failed = false;
  await assert.rejects(h.run({persist:state => {
    if (!failed && state.drive_first_load?.[0].walk?.page?.offset === 4) {
      failed = true;
      throw new Error('synthetic checkpoint write failure');
    }
  }}), /synthetic checkpoint write failure/);
  assert.equal(h.checkpoint().drive_first_load[0].walk.page.offset,3);
  assert.equal(h.stored.size,4);
  await h.run();
  assert.equal(h.stored.size,50);
  assert.equal(h.writes.length,50);
  assert.equal(h.calls.filter(call => call.id === 'files' && call.cursor === null).length,1);
});

test('a PC first-load deadline keeps its page work resumable without recording a file failure', async () => {
  const h = fixture();
  const stop = Object.assign(new Error('synthetic request deadline'),{reason:'requestDeadline'});
  const first = await h.run({process:file => { if (file.id === 'approved_3') throw stop; }});
  assert.equal(first.more_history,true);
  assert.equal(h.stored.size,3);
  assert.deepEqual(h.checkpoint().drive_failures,{});
  assert.match(renderDriveIncrementalStatus(h.checkpoint()), /first load 0 of 1.*3 entries checked/);
  await h.run();
  assert.equal(h.stored.size,50);
  assert.equal(h.writes.length,50);
});

test('an unproved PC child folder holds its page and resumes without removal review', async () => {
  const h = fixture({files:[folder('approved'),folder('child',['approved']),...books('child')]});
  let denial = true;
  const adapter = {...h.connector, changeScope:(get,file,policy) =>
    denial && file.id==='child' ? {unresolved:{reason:'Synthetic ancestor unavailable.'}} :
      h.connector.changeScope(get,file,policy)};
  await assert.rejects(h.run({drive:adapter}), /first-load folder scope could not be proved/);
  assert.equal(h.checkpoint().drive_first_load[0].walk.page.offset,0);
  assert.equal(h.stored.size,0);
  denial = false;
  await h.run({drive:adapter});
  await h.run({drive:adapter});
  assert.equal(h.stored.size,50);
  assert.deepEqual(h.checkpoint().drive_failures,{});
  assert.deepEqual(h.checkpoint().drive_pending_removals,{});
});

test('an older PC corpus keeps all 50 documents and the additions repair reacts to a folder event', async () => {
  const files = books('approved');
  const stored = new Map(files.map(file => [`drive:${file.id}`,'accepted prior revision']));
  const legacy = fixture({stored, state:{sync_token:'live'}});
  await legacy.run();
  const first = legacy.stored.size;
  await legacy.run();
  console.log(`PC older indexed owner: ${first}/50 then ${legacy.stored.size}/50 with ${legacy.writes.length} rewrites`);
  assert.equal(first,50);
  assert.equal(legacy.stored.size,50);
  assert.equal(legacy.writes.length,0);

  const moved = folder('changed',['approved']);
  const repair = fixture({files:[folder('approved'),moved,...files],
    state:{sync_token:'initial',drive_first_load:[{id:'approved',shallow:false}]},
    changes:[{fileId:moved.id,file:moved}]});
  await repair.run();
  const afterEvent = repair.stored.size;
  await repair.run();
  console.log(`PC folder-event additions repair: ${afterEvent}/50 then ${repair.stored.size}/50`);
  assert.equal(afterEvent,0);
  assert.ok(repair.stored.size > 0,'the event started the existing additive repair');
});

test('daily reads a change before resuming an unfinished folder and retains its next position', async () => {
  const files = [folder('approved'), ...books('approved', 80)];
  const h = fixture({files, state:{sync_token:'initial'},
    changes:[{fileId:files.at(-1).id, file:files.at(-1)}]});
  const recent = await h.run({dailyRecent:true, limits:{maxFiles:4}});
  assert.ok(h.writes.length > 0);
  assert.equal(h.writes[0], 'drive:approved_79');
  assert.equal(recent.feed_caught_up, true);
  assert.equal(recent.complete, false);
  assert.equal(h.checkpoint().sync_token, 'live');
  const resumed = await h.run({limits:{maxFiles:4}});
  assert.ok(resumed.first_load.checked > recent.first_load.checked);
  assert.equal(h.writes.filter(key => key === 'drive:approved_0').length, 1);
});
