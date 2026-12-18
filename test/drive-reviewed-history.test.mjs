import test from 'node:test';
import assert from 'node:assert/strict';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { driveVersion, folderPathFor, exclusionReason, FOLDER_MIME } from '../connectors/google-drive.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';

const at = Date.parse('2026-12-01T15:00:00Z');
const fingerprint = 'd'.repeat(64);
const database = { instance:'a'.repeat(32), nonce:'b'.repeat(32), generation:1 };
const file = { id:'doc', name:'example.txt', mimeType:'text/plain', size:'100',
  modifiedTime:new Date(at - 60000).toISOString(), parents:['child'], trashed:false };

async function run(mode, liveFixture) {
  const calls = [], receipts = [], lines = [];
  const roots = ['one','two'];
  const version = driveVersion(file, 'one/child');
  const saved = { revision:version, policy_fingerprint:fingerprint, database, geometry:{size:1000,overlap:100},
    parts:[{source_id:'doc',content_hash:'c'.repeat(64),chunk_count:1}] };
  const state = { drive_account_id:'fixture', drive_grant_generation:1, sync_token:'before', done:{'drive:doc':version}, drive_accepted_parts:{'drive:doc':saved},
    credential_scanner_fingerprint:'scanner', drive_first_load:roots.map(id=>({id,shallow:false,checked:1})) };
  if (mode === 'unbound') delete state.drive_account_id;
  if (mode === 'scan') state.credential_scanner_fingerprint = 'old';
  if (mode === 'review') state.drive_pending_removals = { 'drive:other':{ id:'other',reason:'legacy_owner_review' } };
  const folder = id => ({id, name:id, mimeType:FOLDER_MIME, trashed:false, parents:id === 'child' ? ['one'] : []});
  const drive = { FOLDER_MIME, driveVersion, folderPathFor, exclusionReason,
    getFileMetadata: async (_,id) => {
      calls.push('get:'+id);
      if (mode === 'root' && id === 'two' && calls.filter(c=>c==='get:two').length > 1) throw Error('unavailable');
      return id === file.id ? file : folder(id);
    },
    listChangePage: async (_,token) => {
      calls.push('feed:'+token);
      const changes = mode === 'changed' && token === 'current' ? [{fileId:'other'}] : [];
      return {terminal:true,changes,nextToken:token === 'before' ? 'current' : 'later'};
    },
    listFolderPage: async (_, {folderId,pageToken}) => {
      calls.push('page:'+folderId+(pageToken || ''));
      if (folderId === 'one') return {files:[folder('child')],nextToken:null};
      if (folderId === 'two') return {files:[],nextToken:null};
      if (!pageToken) return {files:[],nextToken:'next'};
      if (mode === 'page') throw Error('incomplete search');
      if (mode === 'loop') return {files:[],nextToken:'next'};
      const observed = mode === 'revision' ? {...file, size:'101'} : file;
      return {files:[observed],nextToken:null};
    },
    changeScope: async (_, item) => ({ inScope:true, parentId:item.parents[0],
      folders:{one:folder('one'), child:folder('child')} }),
  };
  const result = await driveIncrementalCommand({drive, state, sourceName:'drive', policy:{rootFolderIds:roots},
    policyFingerprint:fingerprint, scannerFingerprint:'scanner', flags:mode === 'normal' ? {} : {'verify-drive-history':true},
    now:()=>at, save(){}, display:String, write:line=>lines.push(line), assertOwned(){},
    firstLoadInventory:async()=>new Set(), receipt:async row=>receipts.push(row),
    readStoredInventory:async()=>{
      calls.push('inventory');
      return {families:new Set(mode === 'extra' ? ['drive:doc','drive:extra'] : ['drive:doc']), malformedIdentities:new Set()};
    },
    readDriveFamily:async({id})=>{calls.push('family:'+id); return mode !== 'split';},
    readCurrentParts:async ({proof})=>{
      calls.push('parts');
      if (mode === 'restore' && calls.includes('page:childnext')) return {...proof,database:{...database,generation:2}};
      if (mode === 'missing' && calls.includes('page:childnext')) return {...proof,parts:[]};
      return proof;
    },
    ...liveFixture,
  });
  assert.equal(result.complete,true,'the actual incremental check finished');
  assert.equal(receipts.length,2);
  assert.equal((liveFixture?.state || state).sync_token,'current','verification must never advance the feed');
  return {row:receipts.at(-1), calls, lines};
}

test('only a requested, fully reconciled Drive walk earns a durable history date', async t => {
  const quiet = await run('normal');
  assert.ok(quiet.calls.includes('feed:before'));
  assert.equal(quiet.row.complete_sweep,false);
  assert.ok(!quiet.calls.some(c=>c.startsWith('page:')));
  const reviewed = await run('clean');
  for (const step of ['page:one','page:two','page:childnext','family:doc','inventory','feed:current'])
    assert.ok(reviewed.calls.includes(step),step);
  assert.equal(reviewed.row.complete_sweep,true);
  assert.equal(reviewed.row.docs_unchanged,1);
  assert.equal(reviewed.row.files_seen,1);
  const f = await createProductFixture();
  t.after(()=>f.close());
  for (const [id,check] of [['quiet',quiet],['reviewed',reviewed]]) {
    const response = await f.post('/api/admin/brain/source-receipt', {...check.row,run_id:id},
      {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status,200);
    const date = f.first("SELECT last_complete_sweep_at FROM sources WHERE name='drive'").last_complete_sweep_at;
    assert.equal(date, id === 'quiet' ? null : new Date(at).toISOString());
  }
});

for (const [mode,step] of [['root','get:two'],['page','page:childnext'],['loop','page:childnext'],
    ['revision','page:childnext'],['missing','page:childnext'],['extra','inventory'],['split','family:doc'],
    ['restore','page:childnext'],['scan','page:childnext'],['changed','feed:current'],['review','feed:before'],['unbound','feed:before']]) {
  test('Drive history stays unproven on '+mode, async () => {
    const {row,calls,lines} = await run(mode);
    assert.ok(calls.includes(step),step);
    if (mode === 'root') assert.equal(calls.filter(c=>c===step).length,2);
    if (['missing','restore'].includes(mode)) assert.ok(calls.lastIndexOf('parts') > calls.indexOf(step));
    assert.ok(lines.some(line=>line.includes('Drive history remains unverified')));
    assert.equal(row.complete_sweep,false);
    assert.equal(row.docs_unchanged,0);
    assert.equal(row.provider_check_complete,true);
  });
}

test('the reviewed walk uses actual Worker families and current readable parts', async t => {
  const { readCurrentIngestParts } = await import('../operations/ingest-part-proof.mjs');
  const { readDriveSingleFamily } = await import('../operations/drive-incremental.mjs');
  const f = await createProductFixture();
  t.after(()=>f.close());
  const header = {'X-Admin-Key':f.env.ADMIN_KEY};
  const record = {source_type:'drive',source_id:file.id,title:'Synthetic example',
    content:'This synthetic document has enough plain text for a verified stored revision.'};
  const sent = await f.post('/api/admin/brain/ingest', record, header);
  assert.equal(sent.status,200);
  const paths = [];
  const wire = {base:'https://brain.invalid',source:'drive',adminKey:f.env.ADMIN_KEY,
    request:async (url,init)=>{
      const path = new URL(url).pathname;
      paths.push(path);
      return f.post(path,JSON.parse(init.body),header);
    }};
  const proof = await readCurrentIngestParts({...wire,envelopes:[record]});
  assert.equal(proof.parts.length,1);
  const version = driveVersion(file,'one/child');
  const state = { drive_account_id:'fixture',drive_grant_generation:1,sync_token:'before',
    done:{'drive:doc':version},credential_scanner_fingerprint:'scanner',
    drive_first_load:['one','two'].map(id=>({id,shallow:false,checked:1})),
    drive_accepted_parts:{'drive:doc':{...proof,revision:version,policy_fingerprint:fingerprint}} };
  const {backfillSourceFamilyIndex} = await import('../worker/src/lib/source-family-index.js');
  const before = await f.post('/api/admin/brain/source-families',{source:'drive',limit:1000,require_index:true},header);
  assert.equal((await before.json()).code,'family_index_not_ready');
  assert.equal((await backfillSourceFamilyIndex(f.env)).complete,true);
  const verified = await run('clean',{state,...wire,readDriveFamily:readDriveSingleFamily,readCurrentParts:readCurrentIngestParts,
    readStoredInventory:async()=>{
      const response = await f.post('/api/admin/brain/source-families',{source:'drive',limit:1000,require_index:true},header);
      const body = await response.json();
      assert.equal(response.status,200);
      assert.equal(body.indexed,true);
      assert.equal(body.next_cursor,null);
      return {families:new Set(body.families),malformedIdentities:new Set()};
    }});
  assert.ok(paths.includes('/api/admin/brain/drive-family'));
  assert.ok(paths.filter(path=>path.endsWith('ingest-part-proof')).length >= 3);
  assert.equal(verified.row.complete_sweep,true);
});
