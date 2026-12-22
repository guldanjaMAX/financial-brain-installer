import test from 'node:test';
import assert from 'node:assert/strict';
import {driveIncrementalCommand} from '../operations/drive-incremental.mjs';
import {batchStream,splitOversized} from '../ingest/run.mjs';
const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAY = 86400_000;
const iso = ms => new Date(ms).toISOString();
globalThis.fetch = async () => { throw new Error('network forbidden'); };

function fixture({ age = 0, poison = false, failure = null, repeatRemoval = true } = {}) {
  let clock = NOW;
  const state = { version: 1, sync_token: 'before', done: { 'drive:held': 'accepted-old' },
    drive_pending_removals: { 'drive:held': { id: 'held', name:'Kept sample', reason: 'removed_or_access_lost', observed_at: iso(NOW - age) } } };
  const calls = [], saved = [], receipts = [], sent = [];
  const files = [...(poison ? ['poison'] : []), 'first', 'second'];
  const args = { state, sourceName: 'drive', policy: { rootFolderIds: ['approved'] }, policyFingerprint: 'synthetic-policy',
    save: () => saved.push(structuredClone(state)), now: () => clock, deadlineAt: NOW + 60_000,
    flags: {}, display: String, write(line) { calls.push(line); }, getToken: async () => 'synthetic',
    scannerOn: true, scannerFingerprint: 'synthetic-scanner', sanitize: value => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; },
    readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    drive: { FOLDER_MIME: 'folder',
      listChangePage: async () => {
        calls.push('page');
        if (failure) throw Object.assign(new Error('synthetic feed stop'), failure);
        return { changes: files.map(id => ({ fileId: id })).concat(repeatRemoval ? [{ fileId: 'held', removed: true }] : []),
          nextToken: state.sync_token === 'before' ? 'after' : `${state.sync_token}-next`, terminal: true };
      },
      getFileMetadata: async (_get, id) => { calls.push(`metadata:${id}`); return { id, name: id, mimeType: id === 'approved' ? 'folder' : 'text/plain', parents: ['approved'] }; },
      changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => `version-${file.id}`,
      isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => {
        calls.push(`extract:${file.id}`);
        if (file.id === 'poison') throw new Error('synthetic unreadable item');
        return { version: `version-${file.id}`, envelope: { source_type: 'drive', source_id: file.id,
          title: 'Synthetic record', content: 'A synthetic approved record with enough text for the normal batching boundary.', metadata: {} } };
      },
    },
    receipt: async value => receipts.push(value),
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item, { status: 'created' }); }
      return { created: groups.flat().length };
    },
  };
  return { state, saved, receipts, sent, calls, args, advance: ms => { clock += ms; args.deadlineAt = clock + 60_000; },
    run: () => driveIncrementalCommand(args) };
}
test('a confirmed KEEP stands alone beside a current feed and names the retained copy locally',async()=>{
  const h=fixture({age:8*DAY,repeatRemoval:false});
  const r=await h.run();
  assert.ok(h.calls.includes('page') && h.sent.length===2 && r.drive_feed_checked);
  assert.equal(h.state.drive_pending_removals['drive:held'].resolution,'keep');
  assert.equal(r.complete,true);
  assert.equal(r.retained_removals,1);
  assert.ok(h.calls.some(line=>line.includes('Kept sample')));
  assert.doesNotMatch(JSON.stringify(h.receipts),/Kept sample/);
});
for (const retryable of [false,true]) test('a named unreadable file only settles after retries, retryable='+retryable,async()=>{
  const h=fixture({repeatRemoval:false});
  delete h.state.drive_pending_removals['drive:held'];
  h.state.drive_failures={'drive:unreadable':{id:'unreadable',name:'Unreadable sample',reason:'Cannot be read',
    code:'extraction_refused',failure_class:'parse',version:'fixed',observed_at:iso(NOW-DAY),retryable}};
  h.args.drive.getFileMetadata=async(_get,id)=>{
    h.calls.push('metadata:'+id);
    if(id==='unreadable') throw Object.assign(Error('temporary'),{status:503,driveItemFailure:true});
    return {id,name:id,mimeType:id==='approved'?'folder':'text/plain',parents:['approved']};
  };
  const r=await h.run();
  assert.ok(h.calls.includes('page') && h.sent.length===2);
  assert.equal(r.complete,!retryable);
  assert.equal(h.receipts.at(-1).walk_complete,!retryable);
  if(!retryable) {
    assert.ok(h.calls.some(line=>line.includes('Unreadable sample')));
    assert.equal(h.receipts.at(-1).docs_refused,1);
    assert.equal(h.receipts.at(-1).docs_failed,0);
    assert.equal(h.receipts.at(-1).status,'ready');
    assert.doesNotMatch(JSON.stringify(h.receipts),/Unreadable sample/);
  } else assert.ok(h.calls.includes('metadata:unreadable'));
});

test('KEEP without evidence of a stored copy leaves the source incomplete',async()=>{
  const h=fixture({age:8*DAY,repeatRemoval:false});
  delete h.state.done['drive:held'];
  const r=await h.run();
  assert.ok(h.calls.includes('page') && h.sent.length===2);
  assert.equal(h.state.drive_pending_removals['drive:held'].resolution,'keep');
  assert.equal(r.complete,false);
  assert.equal(h.receipts.at(-1).walk_complete,false);
});

test('a standalone KEEP needs a displayable name before the daily check can clear',async()=>{
  const h=fixture({age:8*DAY});
  delete h.state.drive_pending_removals['drive:held'].name;
  const r=await h.run();
  assert.ok(h.calls.includes('page') && h.sent.length===2 && r.drive_feed_checked);
  assert.equal(h.state.drive_pending_removals['drive:held'].resolution,'keep');
  assert.equal(h.state.done['drive:held'],'accepted-old');
  assert.equal(r.complete,false);
  assert.equal(h.receipts.at(-1).walk_complete,false);
});
