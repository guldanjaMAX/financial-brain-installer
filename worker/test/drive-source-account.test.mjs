import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdLoad } from '../../brain.mjs';
import { bindLocalDriveSource } from '../../operations/drive-source-account.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';

const base = 'https://brain.example.invalid';
const source = 'drive';
const identity = { account_id: 'fixture-drive-account', grant_generation: 1 };
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const receipts = f => f.rows('SELECT * FROM commit_receipts ORDER BY revision_order');

async function fixture(t) {
  const f = await createProductFixture();
  t.after(() => f.close());
  const request = (url, init) => f.worker.fetch(new Request(url, init), f.env, {});
  const bind = (grant = identity) => bindLocalDriveSource({
    base, adminKey: f.env.ADMIN_KEY, source, identity: grant, request,
  });
  return Object.assign(f, { request, bind });
}

function seedOldReceipt(f) {
  const randomId = randomUUID();
  f.raw('INSERT INTO commit_receipts VALUES (?,?,?,?)',
    digest(['ingest', randomId]), digest(['ingest', 'drive-account', source]), 1,
    digest(['ingest', 'drive-account', source, randomId, 1]));
}

test('first bind commits once and the exact repeat reads back without a batch', async t => {
  const f = await fixture(t);
  const batch = t.mock.method(f.env.DB, 'batch');
  assert.equal((await f.bind()).bound, true);
  const saved = receipts(f);
  assert.equal(saved.length, 1);
  assert.equal((await f.bind()).bound, true);
  assert.equal(batch.mock.callCount(), 1);
  assert.deepEqual(receipts(f), saved);
});

test('a legacy random order-1 receipt survives exact repeat and a higher generation', async t => {
  const f = await fixture(t);
  f.raw('INSERT INTO drive_source_accounts VALUES (?,?,?)', source, identity.account_id, 1);
  seedOldReceipt(f);
  const old = receipts(f);
  const batch = t.mock.method(f.env.DB, 'batch');
  assert.equal((await f.bind()).bound, true);
  await assert.rejects(f.bind({ ...identity, account_id: 'fixture-other-account' }), { code: 'drive_account_mismatch' });
  assert.equal(batch.mock.callCount(), 0);
  assert.deepEqual(receipts(f), old);
  assert.equal(f.first('SELECT account_id FROM drive_source_accounts').account_id, identity.account_id);
  assert.equal((await f.bind({ ...identity, grant_generation: 2 })).bound, true);
  assert.deepEqual(receipts(f).map(row => row.revision_order), [1, 2]);
  assert.deepEqual(receipts(f)[0], old[0]);
  await assert.rejects(f.bind(), { code: 'drive_binding_revision_conflict' });
  assert.equal(f.first('SELECT grant_generation FROM drive_source_accounts').grant_generation, 2);
  assert.equal(batch.mock.callCount(), 1);
});

test('simultaneous first binds of the same account converge on one receipt', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.bind(), f.bind()]);
  assert.ok(results.every(result => result.bound));
  assert.equal(receipts(f).length, 1);
});

test('retry verifies the binding after an unconfirmed batch response', async t => {
  const f = await fixture(t);
  const batch = f.env.DB.batch.bind(f.env.DB);
  const wrapped = t.mock.method(f.env.DB, 'batch', async statements => {
    await batch(statements);
    return [];
  });
  await assert.rejects(f.bind(), { code: 'drive_binding_storage' });
  assert.equal(receipts(f).length, 1);
  assert.equal((await f.bind()).bound, true);
  assert.equal(wrapped.mock.callCount(), 1);
});

test('repeat readback checks source kind and refresh ownership', async t => {
  const f = await fixture(t);
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES('drive','drive','2026-12-01')");
  await f.bind();
  f.raw("UPDATE sources SET kind='upload' WHERE name='drive'");
  await assert.rejects(f.bind(), { code: 'drive_binding_readback_unverified' });
  f.raw("UPDATE sources SET kind='drive' WHERE name='drive'");
  f.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode)
    VALUES('drive','drive','fixture','fixture','fixture','fixture','laptop')`);
  await assert.rejects(f.bind(), { code: 'drive_binding_readback_unverified' });
  assert.equal(receipts(f).length, 1);
});

for (const [name, code, arrange] of [
  ['boundary revision conflict', 'drive_binding_revision_conflict', seedOldReceipt],
  ['deployment pause', 'drive_binding_write_paused', f => { f.env.VECTOR_DRAIN_MODE = 'paused-for-upgrade'; }],
  ['D1 write pause', 'drive_binding_write_paused', f => f.raw("UPDATE write_barrier SET state='paused'")],
  ['stale epoch', 'drive_binding_stale_epoch', (f, t) => {
    const batch = f.env.DB.batch.bind(f.env.DB);
    t.mock.method(f.env.DB, 'batch', statements => {
      f.raw('UPDATE write_barrier SET epoch=epoch+1');
      return batch(statements);
    });
  }],
  ['deadline', 'drive_binding_deadline', f => f.sqlite.function('unixepoch', _modifier => Date.now() / 1000 + 601)],
  ['database fault', 'drive_binding_storage', f => { f.control.failNextBatch = true; }],
]) {
  test(`binding preserves the closed reason for ${name}`, async t => {
    const f = await fixture(t);
    arrange(f, t);
    const before = receipts(f);
    await assert.rejects(f.bind(), error => {
      assert.equal(error.code, code);
      assert.deepEqual(error.driveCause, { issue_code: code, stage: 'account_binding' });
      assert.doesNotMatch(error.message, /fixture|SQL|JSON path|original Google account/i);
      return true;
    });
    assert.deepEqual(receipts(f), before);
    assert.equal(f.first('SELECT account_id FROM drive_source_accounts'), null);
  });
}

test('Drive load reports the binding reason code and fixed owner copy', async t => {
  const f = await fixture(t);
  f.control.failNextBatch = true;
  const root = mkdtempSync(join(tmpdir(), 'drive-binding-load-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    brain: { domain: new URL(base).hostname },
    corpora: { google_drive: { enabled: true, root_folder_ids: ['fixture-root'] } },
    safety: { ocr: { enabled: false } },
  }));
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(new URL(url).pathname, '/api/admin/brain/drive-account');
    return f.request(url, init);
  });
  const lines = [];
  await assert.rejects(cmdLoad(manifestPath, {
    flags: { only: 'google_drive' }, lifecycleLockHeld: true,
    probes: { google_drive: async () => ({ connected: true }) },
    resolveBaseUrl: async () => base, resolveAdminKey: () => f.env.ADMIN_KEY,
    getAccessToken: Object.assign(async () => 'synthetic', { driveIdentity: async () => identity }),
    withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
    verifyDriveIncrementalWorker: () => assert.fail('Drive reader reached before binding passed'),
    log: line => lines.push(line),
  }), error => {
    const cause = { issue_code: 'drive_binding_storage', stage: 'account_binding' };
    assert.deepEqual(error.driveCause, cause);
    assert.deepEqual(error.entry_failures[0].cause, cause);
    return true;
  });
  assert.match(lines.join('\n'), /Your Brain could not read or save the Drive binding/);
  assert.doesNotMatch(lines.join('\n'), /fixture database|fixture-drive-account|original Google account/);
});

test('client rejects unchecked replies without carrying response data into evidence', async t => {
  const f = await fixture(t);
  for (const response of [
    Response.json({ error: 'fixture-private-error', message: 'fixture-private-value' }, { status: 409 }),
    Response.json({ error: ['drive_binding_storage'] }, { status: 409 }),
    Response.json({ bound: true, source, ...identity, grant_generation: '1' }),
    new Response('{'),
  ]) {
    await assert.rejects(bindLocalDriveSource({
      base, adminKey: f.env.ADMIN_KEY, source, identity, request: async () => response,
    }), error => {
      assert.equal(error.code, 'drive_binding_readback_unverified');
      assert.doesNotMatch(error.message, /fixture|original Google account/);
      return true;
    });
  }
});

import { cmdIngestRemote, driveConnectorConfig, drivePolicyFingerprint, postSourceReceipt } from '../../brain.mjs';
test('the normal local Drive CLI carries policy scope through its ordinary measured receipt',async t=>{
 const f=await fixture(t),root=mkdtempSync(join(tmpdir(),'drive-scope-receipt-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const path=join(root,'manifest.json'),scope={root_folder_ids:['approved'],exclude_file_ids:[],include_my_drive_root_files:false,
  exclude_paths:[],exclude_name_parts:[],private_path_prefixes:[]};
 const manifest={brain:{domain:'brain.example.invalid'},corpora:{google_drive:{enabled:true,...scope}},safety:{ocr:{enabled:false}}};
 writeFileSync(path,JSON.stringify(manifest));
 f.raw("INSERT INTO sources(name,kind,status,created_at,scope) VALUES('drive','drive','error','2026-08-23',NULL)");
 const state={version:1,done:{},skipped:{},sync_token:'retained-local-position',drive_account_id:identity.account_id,drive_grant_generation:1,
  drive_policy_fingerprint:drivePolicyFingerprint(driveConnectorConfig(manifest,path),true,false),drive_first_load:[{id:'approved',shallow:false}]};
 let receipts=0,metadata=0;
 const token=Object.assign(async()=> 'synthetic',{driveIdentity:async()=>identity});
 const drive={FOLDER_MIME:'application/vnd.google-apps.folder',getFileMetadata:async(_get,id)=>{metadata++;return {id,mimeType:'application/vnd.google-apps.folder',trashed:false};},
  listChangePage:async()=>({changes:[],nextToken:'retained-local-position',terminal:true})};
 await cmdIngestRemote(manifest,path,{from:'drive'},{getAccessToken:token,drive,
  withSourceIngestLock:async(_args,run)=>run({assertOwned(){}}),
  ingestLib:async()=>({loadState:()=>state,saveState:()=>{},batchStream:()=>assert.fail('quiet check cannot ingest documents'),splitOversized:()=>assert.fail('quiet check cannot prepare documents'),prefetch:items=>items}),
  resolveBaseUrl:async()=>base,resolveAdminKey:()=>f.env.ADMIN_KEY,
  bindDriveSourceAccount:args=>bindLocalDriveSource({...args,request:f.request}),verifyDriveIncrementalWorker:async()=>{},
  listStoredSourceFamilies:async()=>new Set(),listOwnerRemovedFamilies:async()=>new Set(),
  postSourceReceipt:(_base,key,receipt)=>{receipts++;return postSourceReceipt(base,key,receipt,f.request,{attempts:1});},
  write:()=>{},driveNow:()=>Date.parse('2026-12-03T12:00:00Z')});
 assert.ok(receipts>=2,'indexing and measured terminal receipt reached');assert.ok(metadata>0,'approved root was checked');
 assert.equal(f.first("SELECT scope FROM sources WHERE name='drive'").scope,JSON.stringify(scope));
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive'").n,0);
});
