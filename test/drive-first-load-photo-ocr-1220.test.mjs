import assert from 'node:assert/strict';
import test from 'node:test';
import * as drive from '../connectors/google-drive.mjs';
import { runDriveIncremental } from '../operations/drive-incremental.mjs';

// Founder Brain 12-20: one photo whose private OCR model call failed (HTTP 502,
// thrown by ingest/folder-photo.mjs as fatal + retryable + system_evidence)
// ended the whole Drive run and pinned the first-load walk on that file.
const folder = id => ({id,parents:[],name:id,mimeType:drive.FOLDER_MIME,trashed:false});
const now = () => Date.parse('2026-12-20T12:00:00Z');
const photoOcrFailure = (status = 502) => Object.assign(new Error('private image OCR did not complete'),
  {code:'owner_upload_ocr_unavailable',status,fatal:true,retryable:true,system_evidence:true});

function harness(failing, status) {
  const files = [folder('approved'), ...Array.from({length:5}, (_,i) => ({id:`f${i}`,parents:['approved'],
    name:i === 2 ? 'd_myth_08.png' : `Record ${i}.txt`,mimeType:i === 2 ? 'image/png' : 'text/plain',trashed:false}))];
  let saved = {sync_token:'initial'};
  const api = async input => {
    const url = new URL(input);
    const id = decodeURIComponent(url.pathname.split('/').at(-1));
    if (id === 'changes') return Response.json({changes:[],newStartPageToken:'live'});
    if (id === 'files') return Response.json({files:files.filter(file => file.parents.includes('approved'))});
    return Response.json(files.find(file => file.id === (id === 'root' ? 'approved' : id)));
  };
  const opts = {fetchImpl:api,attempts:1};
  const connector = {...drive,
    getFileMetadata:(token,id,more) => drive.getFileMetadata(token,id,{...more,...opts}),
    listChangePage:(token,cursor,more) => drive.listChangePage(token,cursor,{...more,...opts}),
    listFolderPage:(token,page) => drive.listFolderPage(token,{...page,opts:{...page.opts,...opts}}),
    changeScope:(token,file,policy) => drive.changeScope(token,file,{...policy,opts:{...policy.opts,...opts}})};
  const none = async () => new Set();
  const run = async () => {
    const state = structuredClone(saved);
    try {
      return await runDriveIncremental({drive:connector,getToken:async ()=>'synthetic',state,
        save:() => { saved = structuredClone(state); },sourceName:'drive',policy:{rootFolderIds:['approved']},
        policyFingerprint:'synthetic',now,
        processFile:async file => {
          if (file.id === 'f2' && failing()) throw photoOcrFailure(status);
          state.done[`drive:${file.id}`] = 'fixture revision';
          return {created:1};
        },
        readStoredFamilies:none,firstLoadInventory:none,readStoredPage:async () => ({families:new Set(),nextCursor:null})});
    } finally { saved = structuredClone(state); }
  };
  return {run,checkpoint:() => saved};
}

test('one failed photo OCR call does not stop the Drive first load or the run', async () => {
  let broken = true;
  const h = harness(() => broken);
  const first = await h.run(); // before the fix: rejects with "private image OCR did not complete"
  assert.equal(first.first_load_error, undefined);
  assert.deepEqual(first.first_load, {complete:1,total:1,checked:5});
  assert.equal(first.created, 4);
  const held = h.checkpoint().drive_failures['drive:f2'];
  assert.equal(held.retryable, true);
  assert.equal(held.retry_class, 'retry');
  assert.equal(first.complete, false, 'the unread photo still blocks a complete check');
  broken = false;
  const second = await h.run();
  assert.equal(second.created, 1, 'the photo is read on a later run');
  assert.equal(h.checkpoint().drive_failures['drive:f2'], undefined);
});

test('an OCR outage that is not about one page still stops the run', async () => {
  const h = harness(() => true, 503);
  await assert.rejects(h.run(), /private image OCR did not complete/);
  assert.equal(h.checkpoint().drive_first_load[0].walk.page.offset, 2, 'the walk stays on the unread photo');
});
