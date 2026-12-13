import test from 'node:test';
import assert from 'node:assert/strict';
import { answerResponseContractDiagnostic } from '../acceptance.mjs';
import { runDirect, runRoute, DOC_NOW } from '../worker/test/fixtures/doc-high-provenance-1114/harness.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import { connectorDocumentAnswer } from '../worker/src/lib/connector-answer.js';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

test.beforeEach(t => t.mock.method(Date, 'now', () => DOC_NOW));

const parts = ['The monthly rent is USD 2,000.', 'Status: signed and current.',
  'Amendments checked through: 2026-11-12.', 'Subject: unit 2 lease.', 'Measure: rent.',
  'Rate basis: monthly.', 'Scale: units.', 'Currency: USD.', 'Covered dates: 2026-01-01 through 2026-12-31.'];
const question = 'What is the monthly rent under the unit 2 lease for March 2026?';
const probe = { id: 'connector-complete', question, docs: ['a', 'b', 'c'].map(key => ({ key, source: `records-${key}`,
  title: 'lease', content: parts.join(' '), occurred_at: '2026-11-11T19:00:00Z' })),
  draft: parts.map(part => `${part.slice(0, -1)} {a}{b}{c}.`).join(' ') };
const localMcp = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const five = value => assert.match(value, /USD 2,000.*Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);

test('JOB06 complete document truth earns High through the real router without exposing the assessment', async () => {
  const direct = runDirect(probe), route = await runRoute(probe);
  assert.ok(route.stages.includes('draft') && route.stages.includes('verifier'));
  assert.ok(route.full_reads > 0, 'whole stored record reads reached');
  assert.ok(direct.percent >= 90); assert.ok(route.percent >= 90);
  five(direct.answer); five(route.answer);
  assert.match(route.remote_text, /^The monthly rent is USD 2,000 \[1\]\[2\]\[3\]/);
  assert.equal(route.remote_confidence, null);
  assert.equal(route.remote_has_prose, true);
});

test('JOB06 actual model outage and partial retrieval keep the independently known document figure', async t => {
  t.mock.method(Date, 'now', () => DOC_NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  let outage = false, modelFailures = 0, drafts = 0, retrievalFailures = 0;
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC', AI: { async run(model, input) {
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    if (outage) { modelFailures++; throw new Error('synthetic private model outage'); }
    const prompt = JSON.stringify(input.messages);
    if (prompt.includes('verify a proposed answer')) return { response: { supported: true, complete: true, evidence: [1] } };
    drafts++; return { response: 'The monthly rent is USD 2,000 [1].' };
  } } } });
  t.after(() => f.close());
  f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds)
    VALUES ('records','upload','ready',?,?,?,86400)`, new Date(DOC_NOW).toISOString(), new Date(DOC_NOW).toISOString(), new Date(DOC_NOW).toISOString());
  const response = await f.post('/api/admin/brain/ingest/batch', { docs: [{ source_type: 'records', source_id: 'lease',
    title: 'lease', content: parts.join(' '), occurred_at: '2026-11-11T19:00:00Z', date_source: 'fixture:recorded_at',
    date_reliable: true, text_source: 'native', text_reliable: true, metadata: { evidence_lineage: { version: 1, kind: 'source_record' } } }] },
  { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  f.raw('DELETE FROM vector_outbox');
  const count = f.first('SELECT COUNT(*) AS n FROM chunks').n;
  f.raw("UPDATE install_state SET vector_projection_status='verified',vector_projection_bootstrap_base_count=? WHERE id=1", count);
  f.env.VECTORIZE.describe = async () => ({ vectorCount: count, processedUpToMutation: null });
  f.env.VECTORIZE.query = async () => ({ matches: f.rows('SELECT chunk_uid AS id FROM chunks').map(r => ({ id: r.id })) });
  async function read() {
    const response = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  }
  const control = await read(); five(control.answer); assert.ok(drafts > 0, 'healthy model control reached');
  assert.doesNotMatch(control.answer, /could not finish checking/i);
  for (const partial of [false, true]) {
    outage = true;
    if (partial) f.env.VECTORIZE.query = async () => { retrievalFailures++; throw new Error('synthetic private retrieval outage'); };
    const before = modelFailures, readStart = f.seen.sql.length, body = await read();
    assert.ok(modelFailures > before, 'actual model outage decision reached');
    if (partial) assert.ok(retrievalFailures > 0, 'actual retrieval failure decision reached');
    assert.ok(f.seen.sql.slice(readStart).some(sql => sql.includes('LIMIT 501')), 'real stored document reading reached');
    five(body.answer); assert.ok(body.confidence.percent < 90);
    assert.ok(body.confidence.missing.length > 0);
    const url = new URL('https://fixture.invalid/mcp');
    const remote = await (await handleMcp({}, new Request(url, { method: 'POST', body: JSON.stringify({ id: 1, method: 'tools/call',
      params: { name: 'ask', arguments: { question } } }) }), url, { think: async () => body })).json();
    const ownerText = remote.result.content[0].text;
    assert.equal(remote.result.structuredContent.answer, ownerText);
    assert.ok(ownerText.startsWith(body.answer));
    assert.equal(remote.result.structuredContent.confidence.percent, body.confidence.percent);
    let localReads = 0;
    const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => { localReads++; return body; } },
      `runTool('brain_think', ${JSON.stringify({ q: question })})`);
    const local = await result; assert.equal(localReads, 1);
    assert.equal(local.answer, body.answer);
    const [lead, check] = local.answer.split('\n');
    assert.equal(lead, `As of 2026-11-11, the record "lease" says: "${parts.join(' ')}" [1].`);
    assert.equal(check, 'I could not finish checking the answer against the source records.');
    assert.equal(answerResponseContractDiagnostic(body), null);
    assert.notEqual(answerResponseContractDiagnostic({ ...body, answer: body.answer.replace('USD 2,000', 'USD 9,000') }), null);
    assert.equal(ownerText.split('\n').filter(line => line === check).length, 1);
    assert.match(ownerText, /\[1\] lease .*2026-11-11/);
    for (const result of [body, local, remote.result.structuredContent]) assert.equal(result.answer_status, undefined);
    assert.match(local.results[0].snippet, /USD 2,000/);
    assert.equal(local.confidence.percent, body.confidence.percent);
    assert.doesNotMatch(ownerText, /answers are unavailable|none was shown|synthetic private|confidence:|\b(?:High|Medium|Low)\s*\(\d+%\)|strongest evidence is T1/i);
  }
});

test('JOB06 an outage without a readable source states what is missing', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = await createProductFixture({ env: { AI: { run() { throw new Error('synthetic model outage'); } } } });
  t.after(() => f.close());
  const response = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const legacy = connectorDocumentAnswer({ answer: null, answer_error: 'unavailable', results: [] }, question);
  for (const body of [await response.json(), legacy]) {
    assert.deepEqual(body.citations, []);
    assert.equal(body.answer_contract.read_count, 0);
    assert.match(body.answer, /no readable matching statement/i);
    assert.match(body.answer, /How to check: Complete the source search and read the matching originals/);
    assert.doesNotMatch(body.answer, /USD|\[1\]|\$0\b/);
  }
});

test('JOB06 partial stored reading retains the figure but cannot inherit a complete-reading assessment', () => {
  const docs = [{ n: 1, source: 'records', title: 'lease', snippet: parts.join(' '), ts: '2026-11-11', date_reliable: true,
    text_source: 'native', text_reliable: true, read_coverage: { kind: 'excerpt', stored_text_complete: false, source_complete: false } }];
  const body = connectorDocumentAnswer({ answer: null, answer_error: 'unavailable', results: docs }, question);
  five(body.answer); assert.ok(body.confidence.percent < 90);
  assert.doesNotMatch(body.answer, /answers are unavailable|none was shown/i);
  assert.equal(body.answer_contract.read_coverage[0].stored_text_complete, false);
  assert.ok(body.confidence.missing.some(value => /read|page|complete/i.test(value)));
});
