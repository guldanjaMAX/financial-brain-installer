// Same-name re-create after a cleanup. Synthetic control plane only: no socket,
// no Cloudflare call, no credential store. The fixture's deleted-name state is the
// one observed on real Windows runs on 2026-12-09 (create accepted, then the
// metadata list answers HTTP 410 / provider code 40027).
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {creationFixture} from './helpers/setup-creation-fixture.mjs';
import {createHash} from 'node:crypto';
import {freshVectorizeIndexName, installerVectorizeIndexMatches} from '../operations/vectorize-index-name.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'index-name-'));
after(() => rmSync(scratch, {recursive:true, force:true}));
let sequence = 0;
// Re-anchored reference assertions: Astra hashes the exact D1 ID into 24 hex characters.
const expectedName = (slug, id) => `${`${slug}-brain`.slice(0,38)}-${createHash('sha256').update(id).digest('hex').slice(0,24)}`;
const FIRST_DB = '11111111-2222-4333-8444-555555555555', SECOND_DB = '99999999-2222-4333-8444-555555555555';
function fixture({databaseId, deletedIndexNames = [], cloudflare = {}} = {}) {
  const manifest = join(scratch, `manifest-${sequence}.json`), provider = join(scratch, `provider-${sequence++}.json`);
  writeFileSync(manifest, JSON.stringify({client:{slug:'synthetic',display_name:'Synthetic'},
    brain:{worker_name:'synthetic-brain',domain:'synthetic.example.invalid'},
    infrastructure:{cloudflare:{account_id:'a'.repeat(32),d1_database_name:'synthetic-brain',storage:'d1',...cloudflare}}}));
  writeFileSync(provider, JSON.stringify({created:[],metadata:[],databaseId,deletedIndexNames}));
  return {manifest,provider};
}
const saved = f => JSON.parse(readFileSync(f.manifest,'utf8')).infrastructure.cloudflare;
const indexCreates = result => result.calls.filter(c => c.method === 'POST' && c.path.endsWith('/vectorize/v2/indexes'));
const metadataPaths = result => [...new Set(result.calls.filter(c => c.path.includes('/metadata_index/')).map(c => c.path.split('/').at(-3)))];

test('the name is per database, stable across retries, and within the provider name shape', () => {
  assert.equal(freshVectorizeIndexName('acme', FIRST_DB), expectedName('acme', FIRST_DB));
  assert.equal(freshVectorizeIndexName('acme', FIRST_DB), freshVectorizeIndexName('acme', FIRST_DB));
  assert.notEqual(freshVectorizeIndexName('acme', FIRST_DB), freshVectorizeIndexName('acme', SECOND_DB));
  assert.notEqual(freshVectorizeIndexName('acme', 'ABCDEF01-2345'), freshVectorizeIndexName('acme', 'abcdef01-2345'), 'D1 identities are exact');
  assert.throws(() => freshVectorizeIndexName('acme', undefined), /D1 creation identity required/);
  const longest = freshVectorizeIndexName(`a${'b'.repeat(40)}`, FIRST_DB);
  assert.ok(longest.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(longest), 'longest Setup slug stays a valid index name');
  assert.equal(installerVectorizeIndexMatches(expectedName('acme', FIRST_DB), 'acme', FIRST_DB), true);
  assert.equal(installerVectorizeIndexMatches('acme-brain', 'acme', null), true);
});

test('control: an index created under a recently deleted name reproduces the field stop', async () => {
  // The manifest names the old plain index, as builds before this rule did.
  const f = fixture({databaseId:SECOND_DB, deletedIndexNames:['synthetic-brain'], cloudflare:{vectorize_index:'synthetic-brain'}});
  await assert.rejects(creationFixture(f.manifest, f.provider), error => {
    assert.match(error.message, /never became active/);
    assert.deepEqual(indexCreates(error.fixture).length, 1, 'the create itself was accepted');
    assert.ok(error.fixture.calls.some(call => call.status===410 && call.code===40027),
      'the exact provider pair from the field trace was reached');
    return true;
  });
});

test('Setup after a cleanup of the same Brain name never reuses the deleted index name', async () => {
  // First creation.
  const first = fixture({databaseId:FIRST_DB});
  const one = await creationFixture(first.manifest, first.provider);
  assert.deepEqual(one.state.created, ['d1','vectorize']);
  const firstName = saved(first).vectorize_index;
  assert.equal(firstName, expectedName('synthetic', FIRST_DB));
  assert.equal(one.state.indexName, firstName, 'the provider was asked for the recorded name');

  // Cleanup deleted everything; both the old per-creation name and the plain
  // name are in the provider's recently-deleted state. Same Brain name, new PC folder.
  const second = fixture({databaseId:SECOND_DB, deletedIndexNames:[firstName,'synthetic-brain']});
  const two = await creationFixture(second.manifest, second.provider);
  assert.deepEqual(two.state.created, ['d1','vectorize'], 'creation finished without owner work');
  const secondName = saved(second).vectorize_index;
  assert.equal(secondName, expectedName('synthetic', SECOND_DB));
  assert.notEqual(secondName, firstName);
  assert.equal(two.state.indexName, secondName);
  assert.deepEqual(metadataPaths(two), [secondName], 'filters were requested and read on the new index only');
  assert.ok(!two.frames.some(line => / 410 /.test(line)), 'the deleted-name state was never reached');
  assert.equal(saved(second).d1_database_name, 'synthetic-brain', 'database name unchanged');
  assert.equal(JSON.parse(readFileSync(second.manifest,'utf8')).brain.worker_name, 'synthetic-brain', 'Brain address unchanged');
});

test('a stopped creation resumes on the name it recorded and never creates a second index', async () => {
  const f = fixture({databaseId:FIRST_DB});
  await assert.rejects(creationFixture(f.manifest, f.provider, {metadataVisibleAfterMs:Infinity}),
    error => { assert.ok(error.fixture.calls.some(call => call.path.endsWith('/metadata_index/create')), 'real readiness decision reached'); return /never became active/.test(error.message); });
  assert.equal(saved(f).vectorize_index, expectedName('synthetic', FIRST_DB), 'ownership recorded before the wait');
  const again = await creationFixture(f.manifest, f.provider);
  assert.equal(indexCreates(again).length, 0, 'recorded index adopted');
  assert.equal(saved(f).vectorize_index, expectedName('synthetic', FIRST_DB));
  assert.deepEqual(again.state.created, ['d1','vectorize']);
});

test('a lost create reply recomputes the same name on the rerun instead of creating another index', async () => {
  const f = fixture({databaseId:FIRST_DB});
  await assert.rejects(creationFixture(f.manifest, f.provider, {fault:'create-timeout-committed'}),
    error => { assert.equal(indexCreates(error.fixture).length, 1, 'create committed before lost reply'); return error.code === 'CREATE_REPLY_LOST'; });
  assert.equal(saved(f).vectorize_index, undefined, 'no ownership invented');
  const rerun = await creationFixture(f.manifest, f.provider);
  assert.equal(indexCreates(rerun).length, 0, 'the rerun found the same derived name and did not create a second index');
  assert.equal(rerun.state.indexName, expectedName('synthetic', FIRST_DB));
  assert.equal(saved(f).vectorize_index, expectedName('synthetic', FIRST_DB), 'the rerun records the index tied to its own database');
});

test('an index name already recorded by an existing Brain is used exactly as saved', async () => {
  const f = fixture({databaseId:FIRST_DB, cloudflare:{vectorize_index:'synthetic-brain'}});
  const state = JSON.parse(readFileSync(f.provider,'utf8'));
  // An existing Brain: database and plain-named index already exist and are recorded.
  Object.assign(state, {database:true, index:true, indexName:'synthetic-brain', created:['d1','vectorize']});
  writeFileSync(f.provider, JSON.stringify(state));
  const manifest = JSON.parse(readFileSync(f.manifest,'utf8'));
  manifest.infrastructure.cloudflare.d1_database_id = FIRST_DB;
  writeFileSync(f.manifest, JSON.stringify(manifest));
  const result = await creationFixture(f.manifest, f.provider);
  assert.equal(indexCreates(result).length, 0, 'no new index for an existing Brain');
  assert.equal(saved(f).vectorize_index, 'synthetic-brain', 'recorded name never rewritten');
  assert.deepEqual(metadataPaths(result), ['synthetic-brain']);
});
