import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialScannerFingerprint } from '../brain.mjs';
import { loadState, saveState } from '../ingest/run.mjs';
import { canonicalSourceIngestStatePath } from '../operations/source-ingest-lock.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';

test('old photo cleanup stays off in the shipped Worker', async () => {
  const photo = await import('../worker/src/lib/folder-photo-original.js');
  assert.equal(photo.PHOTO_CLEANUP_ENABLED, false);
  await photo.reclaimPhotoCopies({ get DB() { assert.fail('cleanup touched storage'); } });
});

test('300 changes with 60 photos survive a killed Drive command without copies or duplicate writes', async t => {
  const db = await createProductFixture();
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-storage-')));
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true, maxRetries:3 }); });
  const manifestPath = join(dir, 'manifest.json'), stamp = Date.now();
  writeFileSync(manifestPath, JSON.stringify({ brain:{ domain:'brain.invalid' },
    corpora:{ google_drive:{ enabled:true, root_folder_ids:['root0'] } },
    safety:{ ocr:{ enabled:true }, credential_scanner:{ enabled:true } } }));
  writeFileSync(join(dir, '.brain-admin-key'), randomBytes(32).toString('hex'), { mode:0o600 });
  const path = canonicalSourceIngestStatePath({ manifestPath, sourceName:'drive' });
  saveState(path, { version:1, sync_token:'c0', done:{}, skipped:{},
    credential_scanner_fingerprint:credentialScannerFingerprint(true),
    drive_incremental_started_at:new Date(stamp - 600000).toISOString(),
    drive_first_load:[{ id:'root0', shallow:false, checked:0 }] });
  db.raw("INSERT INTO source_original_id_key_state VALUES ('primary', lower(hex(randomblob(32))))");
  let scans = 0;
  db.env.AI.run = async model => model.includes('bge') ? { data:[[0.1,0.2,0.3]] } :
    { response:'Synthetic photo ' + (++scans) + ' has a receipt for office supplies and delivery.' };
  const writes = [], photos = new Set();
  const run = async interrupt => {
    const child = fork(new URL('./fixtures/drive-storage-child.mjs', import.meta.url), [manifestPath, String(stamp)],
      { execArgv:[], windowsHide:true });
    let stopped = false, failure, queue = Promise.resolve();
    child.on('message', ({ id, route, body }) => {
      // Serialize the fake transport so no further request can be delivered
      // between the 150th durable commit and the kill, before its reply.
      queue = queue.then(async () => {
        if (stopped) return;
        const response = await db.post(route, body, { 'X-Admin-Key':db.env.ADMIN_KEY });
        const text = await response.text();
        assert.ok(response.ok, route + ' ' + response.status);
        if (route.endsWith('/ingest/batch')) {
          for (const doc of body.docs) {
            if (Number(doc.source_id.slice(4)) % 5 !== 0) continue;
            assert.equal(doc.photo_original?.reference?.source_id, doc.source_id);
            assert.equal(doc.photo_original.reference.size_bytes, 72);
            assert.ok(!Object.hasOwn(doc.photo_original, 'content_base64'));
            photos.add(doc.source_id);
          }
          for (const row of JSON.parse(text).results) {
            assert.ok(['created','unchanged'].includes(row.status), row.status);
            if (row.status === 'created') writes.push(row.source_id);
          }
          if (interrupt && writes.length === 150) {
            stopped = true;
            child.kill('SIGKILL');
            return;
          }
        }
        child.send({ id, status:response.status, text });
      }).catch(error => { failure = error; stopped = true; child.kill('SIGKILL'); });
    });
    const [code] = await once(child, 'exit');
    await queue;
    if (failure) throw failure;
    assert.equal(stopped, interrupt);
    if (!interrupt) assert.equal(code, 0);
  };
  await run(true);
  assert.equal(writes.length, 150);
  assert.ok(existsSync(path + '.journal'));
  const mid = loadState(path, { strict:true });
  assert.notEqual(mid.sync_token, 'c300');
  assert.ok(Object.keys(mid.drive_photo_queue).length > 0);
  await run(false);
  const state = loadState(path, { strict:true });
  const expected = new Set(Array.from({ length:300 }, (_, i) => 'item' + i));
  assert.equal(writes.length, 300);
  assert.deepEqual(new Set(writes), expected);
  assert.equal(photos.size, 60);
  assert.equal(db.first("SELECT count(*) n FROM documents WHERE source='drive' AND deleted_at IS NULL").n, 300);
  assert.equal(db.first('SELECT count(*) n FROM folder_photo_originals').n, 0);
  assert.equal(Object.keys(state.done).length, 300);
  assert.deepEqual(state.drive_failures, {});
  assert.deepEqual(state.drive_photo_queue, {});
  assert.equal(state.sync_token, 'c300');
  assert.equal(state.drive_change_feed_position, new Date(stamp - 1000).toISOString());
  assert.equal(state.drive_change_page, undefined);
  assert.equal(existsSync(path + '.journal'), false);
});
