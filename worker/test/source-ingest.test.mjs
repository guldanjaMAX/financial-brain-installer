import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture } from './product-contract-fixture.mjs';
import { hashToken } from '../src/lib/grants.js';
import { cmdGrant } from '../../brain.mjs';
import { readFileSync } from 'node:fs';

const ROUTE = '/api/agent/brain/ingest/batch';
const BINDING = { source_type: 'report_fixture', source_id_prefix: 'company-a/', client_label: 'Synthetic Client', entity_slug: 'synthetic-entity' };
const document = (extra = {}) => ({ source_type: BINDING.source_type, source_id: 'company-a/report-1', content: 'Synthetic report evidence, unreconciled.', metadata: { client_name: BINDING.client_label, entity_slug: BINDING.entity_slug }, text_source: 'native', text_reliable: false, date_reliable: false, ...extra });
const headers = token => ({ 'X-Admin-Key': token });
const mutations = f => f.seen.sql.filter(sql => /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
const lookedUp = f => f.seen.sql.some(sql => /FROM grant_credentials/.test(sql));
const NOW = Date.parse('2026-01-01T00:00:00Z');
test.before(() => { Date.now = () => NOW; });
const realNow = Date.now;
test.after(() => { Date.now = realNow; });
async function fixture(t) {
  const f = await createProductFixture(); t.after(f.close);
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES (?, 'custom_api', '2026-01-01T00:00:00Z')", BINDING.source_type);
  return f;
}
async function issue(f, extra = {}) {
  const response = await f.post('/api/admin/auth/grants', { display_name: 'Synthetic local agent', capabilities: ['source_ingest'], source_ingest: BINDING, expires_at: 4102444800000, ...extra }, headers(f.env.ADMIN_KEY));
  assert.equal(response.status, 200, 'owner can issue a bounded source grant');
  const grant = await response.json();
  assert.equal(typeof grant.token, 'string');
  assert.equal(f.first('SELECT token_hash FROM grant_credentials WHERE grant_id=?', grant.grant_id).token_hash, await hashToken(grant.token));
  return grant;
}
async function deliver(f, grant, docs = [document()]) {
  return f.post(ROUTE, { docs }, headers(grant.token));
}

test('source grant uses real D1 upsert, unchanged replay, correction and scoped receipts', async t => {
  const f = await fixture(t), grant = await issue(f);
  for (const [docs, expected] of [[[document()], 'created'], [[document()], 'unchanged'], [[document({ content: 'Synthetic corrected report evidence.' })], 'updated']]) {
    const response = await deliver(f, grant, docs); assert.equal(response.status, 200);
    const result = await response.json(); assert.equal(result[expected], 1); assert.equal(result.results[0].status, expected);
    assert.equal(result.results[0].source_id, docs[0].source_id);
    assert.ok(!JSON.stringify(result).includes('content'));
  }
  assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 1);
  assert.ok(f.first('SELECT count(*) AS n FROM vector_outbox').n > 0);
  assert.equal(f.first('SELECT count(*) AS n FROM fin_transactions').n, 0);
});

test('mixed batches reach credential/source checks and reject every scope or envelope error before any write', async t => {
  const f = await fixture(t), grant = await issue(f);
  const badDocs = [
    document({ source_type: 'another_source' }), document({ source_id: 'company-ab/report-1' }),
    document({ source_id: ' company-a/report-1' }), document({ source_id: 'company-a/' }),
    document({ metadata: { client_name: 'Different Client', entity_slug: BINDING.entity_slug } }),
    document({ metadata: { client_name: BINDING.client_label, entity_slug: 'different-entity' } }),
    document({ content: 5 }), document({ text_reliable: true }), document({ source_original_receipt: {} }),
  ];
  for (const bad of badDocs) {
    f.seen.sql.length = 0;
    const response = await deliver(f, grant, [document(), bad]);
    assert.equal(response.status, 403);
    assert.ok(lookedUp(f), 'real credential decision reached');
    assert.ok(f.seen.sql.some(sql => /SELECT kind FROM sources/.test(sql)), 'scoped route reached source admission before inspecting the batch');
    assert.equal(mutations(f).length, 0, 'entire batch authorization precedes mutations');
    assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 0);
  }
  assert.equal((await deliver(f, grant)).status, 200, 'positive control reaches store');
});

test('source grant cannot read, file elsewhere, diagnose, drain, change registry, administer or delete', async t => {
  const f = await fixture(t), grant = await issue(f);
  for (const path of ['/api/rag/unified', '/api/rag/think', '/api/admin/brain/document-read', '/api/admin/brain/money-query', '/api/admin/brain/money-overview', '/api/admin/brain/ingest', '/api/admin/brain/ingest/batch', '/api/admin/brain/freshness', '/api/admin/brain/diagnose', '/api/admin/brain/drain', '/api/admin/brain/reindex', '/api/admin/brain/forget', '/api/admin/brain/source-register', '/api/admin/brain/source-receipt', '/api/admin/auth/grants', '/mcp']) {
    f.seen.sql.length = 0;
    const response = await f.post(path, { docs: [document()], ...document() }, headers(grant.token));
    assert.ok([401, 403].includes(response.status), path);
    // Owner-only and OAuth routes decide before hashed credential lookup.
    if (!['/api/admin/brain/money-query', '/api/admin/brain/money-overview', '/mcp'].includes(path)) assert.ok(lookedUp(f), path);
    assert.equal(mutations(f).length, 0, path);
  }
  assert.equal((await deliver(f, grant)).status, 200);
});

test('revocation, expiry, missing/corrupt constraints, failed reads and another database deny admission', async t => {
  const f = await fixture(t), grant = await issue(f);
  const saved = f.first('SELECT source_ingest FROM grants WHERE grant_id=?', grant.grant_id).source_ingest;
  for (const value of [null, '{}', '{', JSON.stringify({ ...BINDING, source_id_prefix: 'company-a' })]) {
    f.raw('UPDATE grants SET source_ingest=? WHERE grant_id=?', value, grant.grant_id); f.seen.sql.length = 0;
    assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  }
  f.raw('UPDATE grants SET source_ingest=? WHERE grant_id=?', saved, grant.grant_id);
  f.control.failOn = /FROM grant_credentials/; f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0); f.control.failOn = null;
  f.raw('UPDATE grants SET expires_at=1 WHERE grant_id=?', grant.grant_id);
  f.seen.sql.length = 0; assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f));
  f.raw('UPDATE grants SET expires_at=4102444800000 WHERE grant_id=?', grant.grant_id);
  assert.equal((await deliver(f, grant)).status, 200);
  const revoked = await f.post('/api/admin/auth/grants/revoke', { grant_id: grant.grant_id }, headers(f.env.ADMIN_KEY)); assert.equal((await revoked.json()).revoked, true);
  f.seen.sql.length = 0; assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  const other = await fixture(t); other.seen.sql.length = 0;
  assert.equal((await deliver(other, grant)).status, 401); assert.ok(lookedUp(other));
});

test('owner issuance validates bounds, source kind, capability isolation and mandatory expiry', async t => {
  const f = await fixture(t);
  for (const extra of [{ source_ingest: null }, { expires_at: null }, { capabilities: ['source_ingest', 'ask'] }, { source_ingest: { ...BINDING, source_id_prefix: 'company-a' } }, { source_ingest: { ...BINDING, source_type: 'missing_source' } }]) {
    f.seen.sql.length = 0;
    const response = await f.post('/api/admin/auth/grants', { display_name: 'Synthetic agent', capabilities: ['source_ingest'], source_ingest: BINDING, expires_at: 4102444800000, ...extra }, headers(f.env.ADMIN_KEY));
    assert.equal(response.status, 400); assert.equal(mutations(f).length, 0);
  }
  f.raw("UPDATE sources SET kind='quickbooks' WHERE name=?", BINDING.source_type);
  assert.equal((await f.post('/api/admin/auth/grants', { display_name: 'Synthetic agent', capabilities: ['source_ingest'], source_ingest: BINDING, expires_at: 4102444800000 }, headers(f.env.ADMIN_KEY))).status, 400);
  f.raw("UPDATE sources SET kind='custom_api' WHERE name=?", BINDING.source_type);
  const grant = await issue(f);
  f.raw("UPDATE sources SET kind='quickbooks' WHERE name=?", BINDING.source_type); f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant)).status, 403); assert.ok(f.seen.sql.some(sql => /FROM sources/.test(sql))); assert.equal(mutations(f).length, 0);
});

test('new route honors complete-body/count limits, write pause and credential scanning', async t => {
  const f = await fixture(t), grant = await issue(f);
  for (const [docs, status] of [[[], 400], [Array.from({ length: 51 }, () => document()), 413], [[document({ metadata: { ...document().metadata, extra: 'x'.repeat(1100000) } })], 413]]) {
    f.seen.sql.length = 0; assert.equal((await deliver(f, grant, docs)).status, status); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  }
  f.env.VECTOR_DRAIN_MODE = 'paused-for-upgrade'; f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant)).status, 503); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0); delete f.env.VECTOR_DRAIN_MODE;
  const response = await deliver(f, grant, [document({ content: `aws_access_key_id = ${'AKIA'}${'A'.repeat(16)}` })]);
  assert.equal((await response.json()).refused, 1); assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 0);
  assert.equal((await deliver(f, grant)).status, 200);
});

test('real owner CLI grant action delivers the exact binding to real router without credential discovery', async t => {
  const f = await fixture(t); let posted = 0;
  const grant = await cmdGrant('synthetic.manifest.json', {
    name: 'Synthetic local agent', can: 'source_ingest', source: BINDING.source_type,
    'id-prefix': BINDING.source_id_prefix, 'client-label': BINDING.client_label, entity: BINDING.entity_slug, until: '2030-01-01',
  }, {
    loadManifest: () => ({ m: { brain: { domain: 'brain.invalid' } } }), now: () => NOW,
    resolveBaseUrl: async () => 'https://brain.invalid', resolveAdminKey: () => f.env.ADMIN_KEY,
    http: async (url, init) => { posted++; assert.equal(new URL(url).pathname, '/api/admin/auth/grants'); return f.post(new URL(url).pathname, JSON.parse(init.body), init.headers); },
    ok() {}, write() {}, say() {},
  });
  assert.equal(posted, 1); assert.deepEqual(grant.source_ingest, BINDING);
  assert.equal((await deliver(f, grant)).status, 200);
});

test('content policy denial prevents every write in a scoped report batch', async t => {
  const f = await fixture(t), grant = await issue(f);
  const control = document({ source_id: 'company-a/allowed' });
  assert.equal((await (await deliver(f, grant, [control])).json()).created, 1);

  const flagged = document({
    source_id: 'company-a/flagged',
    content: `aws_access_key_id = ${'AKIA'}${'A'.repeat(16)}`,
  });
  f.seen.sql.length = 0;
  const response = await deliver(f, grant, [document(), flagged]);
  assert.ok(lookedUp(f));
  assert.ok(f.seen.sql.some(sql => /FROM documents/.test(sql)), 'reached scoped preflight');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.refused, 2);
  assert.equal(body.created, 0);
  assert.equal(mutations(f).length, 0);
  assert.equal(f.first('SELECT count(*) AS n FROM documents').n, 1);
  assert.deepEqual(body.results[0].labels, ['batch_admission_denied']);
  assert.ok(body.results[1].labels.length > 0, 'content policy decision reports a safe label');
  assert.ok(!JSON.stringify(body).includes(flagged.content), 'receipt does not expose the rejected content');
});

test('zone assignment never widens source grants; constraint and registry read failures write nothing', async t => {
  const f = await fixture(t), grant = await issue(f);
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES ('sibling_source','custom_api','2026-01-01T00:00:00Z')");
  f.raw("UPDATE sources SET zone='shared' WHERE name IN ('sibling_source',?)", BINDING.source_type);
  f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant, [document(), document({ source_type: 'sibling_source' })])).status, 403);
  assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  for (const [pattern, status] of [[/SELECT source_ingest FROM grants/, 401], [/SELECT kind FROM sources/, 503]]) {
    f.control.failOn = pattern; f.seen.sql.length = 0;
    assert.equal((await deliver(f, grant)).status, status); assert.ok(f.seen.sql.some(sql => pattern.test(sql))); assert.equal(mutations(f).length, 0);
    f.control.failOn = null;
  }
  assert.equal((await deliver(f, grant)).status, 200);
  f.raw('UPDATE grant_credentials SET revoked_at=1 WHERE grant_id=?', grant.grant_id); f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
});

test('agent cannot issue grants, spoof evidence authority or leak storage errors; replay recovers a staged failure', async t => {
  const f = await fixture(t), grant = await issue(f);
  f.seen.sql.length = 0;
  assert.equal((await f.post('/api/admin/auth/grants', { capabilities: ['source_ingest'], source_ingest: BINDING }, headers(grant.token))).status, 401);
  assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  for (const key of ['evidence_lineage','provenance_receipt','family_of','part_of']) {
    f.seen.sql.length = 0;
    assert.equal((await deliver(f, grant, [document(), document({ metadata: { ...document().metadata, [key]: {} } })])).status, 403);
    assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  }
  f.control.failOn = /INSERT INTO chunks/;
  const failed = await deliver(f, grant); assert.equal(failed.status, 200);
  const failedBody = await failed.json(); assert.equal(failedBody.failed, 1);
  assert.ok(f.seen.sql.some(sql => /INSERT INTO chunks/.test(sql)), 'failure reached actual staged write');
  assert.ok(!JSON.stringify(failedBody).includes('fixture database unavailable'));
  f.control.failOn = null;
  const recovered = await (await deliver(f, grant)).json(); assert.equal(recovered.failed, 0);
  const replay = await (await deliver(f, grant)).json(); assert.equal(replay.unchanged, 1);
  const stored = f.first('SELECT text_reliable, date_reliable FROM documents');
  assert.equal(stored.text_reliable, 0); assert.equal(stored.date_reliable, 0);
});

test('migration preserves existing file grants and owner writes on the previous schema', async t => {
  const f = await createProductFixture({ migrationThrough: 85 }); t.after(f.close);
  const response = await f.post('/api/admin/auth/grants', { display_name: 'Synthetic filer', capabilities: ['file'] }, headers(f.env.ADMIN_KEY));
  assert.equal(response.status, 200); const grant = await response.json();
  const filed = await f.post('/api/admin/brain/ingest/batch', { docs: [document()] }, headers(grant.token));
  assert.equal(filed.status, 200); assert.equal((await filed.json()).created, 1);
  const owner = await f.post('/api/admin/brain/ingest/batch', { docs: [document({ source_id: 'owner-document' })] }, headers(f.env.ADMIN_KEY));
  assert.equal(owner.status, 200); assert.equal((await owner.json()).created, 1);
});

test('duplicate owner writes keep both documents and share chunks only from schema 104', async t => {
  for (const migrationThrough of [85, 103, 104, 105, 106]) {
    const f = await createProductFixture({ migrationThrough }); t.after(f.close);
    for (const source_id of ['first', 'second']) {
      const response = await f.post('/api/admin/brain/ingest/batch', {
        docs: [document({ source_id })],
      }, headers(f.env.ADMIN_KEY));
      assert.equal(response.status, 200);
      const { created, failed } = await response.json();
      assert.deepEqual({ created, failed }, { created: 1, failed: 0 }, `schema ${migrationThrough}, ${source_id} write`);
    }
    const stored = f.rows(`SELECT doc_uid, source_id, json_extract(meta,'$.duplicate_of') AS duplicate_of,
      (SELECT count(*) FROM chunks WHERE doc_uid=documents.doc_uid) AS chunks
      FROM documents ORDER BY source_id`);
    assert.deepEqual(stored.map(row => row.source_id), ['first', 'second']);
    const [first, second] = stored;
    assert.equal(first.duplicate_of, null);
    assert.equal(first.chunks, 1);
    assert.equal(second.chunks, migrationThrough < 104 ? 1 : 0);
    assert.equal(second.duplicate_of, migrationThrough < 104 ? null : first.doc_uid);
  }
});

test('preflight cannot relabel an existing document or inherit its trusted evidence flags', async t => {
  const f = await fixture(t), grant = await issue(f);
  for (const extra of [
    { metadata: { client_name: 'Different Client', entity_slug: 'different-entity' } },
    { occurred_at: '2026-01-01', date_source: 'synthetic:verified_date', date_reliable: true, text_reliable: true },
  ]) {
    const prior = await f.post('/api/admin/brain/ingest/batch', { docs: [document(extra)] }, headers(f.env.ADMIN_KEY));
    assert.equal((await prior.json()).created, 1);
    f.seen.sql.length = 0;
    const response = await deliver(f, grant, [document({ source_id: 'company-a/new-document' }), document()]);
    assert.equal(response.status, 403); assert.ok(lookedUp(f));
    assert.ok(f.seen.sql.some(sql => /FROM documents/.test(sql)), 'existing-document binding decision reached');
    assert.equal(mutations(f).length, 0);
    f.raw('DELETE FROM documents');
  }
});

test('schema 86 upgrades existing grants without granting source authority', async t => {
  const f = await createProductFixture({ migrationThrough: 85 }); t.after(f.close);
  const issued = await f.post('/api/admin/auth/grants', { display_name: 'Synthetic filer', capabilities: ['file'] }, headers(f.env.ADMIN_KEY));
  assert.equal(issued.status, 200); const grant = await issued.json();
  const before = f.first('SELECT * FROM grants WHERE grant_id=?', grant.grant_id);
  for (const statement of f.splitStatements(readFileSync(new URL('../../migrations/d1/0086_source_ingest.sql', import.meta.url), 'utf8'))) f.sqlite.exec(statement);
  const after = f.first('SELECT * FROM grants WHERE grant_id=?', grant.grant_id);
  const { source_ingest, ...unchanged } = after;
  assert.equal(source_ingest, null); assert.deepEqual(unchanged, { ...before });
  f.seen.sql.length = 0;
  assert.equal((await deliver(f, grant)).status, 401); assert.ok(lookedUp(f)); assert.equal(mutations(f).length, 0);
  const owner = await f.post('/api/admin/brain/ingest/batch', { docs: [document()] }, headers(f.env.ADMIN_KEY));
  assert.equal((await owner.json()).created, 1);
});
