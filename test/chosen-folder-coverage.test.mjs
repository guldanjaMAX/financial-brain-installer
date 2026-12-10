import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/src/index.js';
import { computeAnswerConfidence } from '../worker/src/lib/confidence.js';
import { sourceInventory, coverageGapReport } from '../worker/src/lib/store-d1.js';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { documentAnswerHasRefusal } from '../worker/src/lib/document-answer-reading.js';

const before = '2026-12-09T20:00:00.000Z', at = '2026-12-09T21:00:00.000Z';
globalThis.fetch = () => assert.fail('the coverage proof uses only the in-memory Worker');
test('a chosen-root hold preserves accepted history, names the missing source, and cannot keep a High answer', async t => {
  const store = ingestPlanStore(); t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: 'synthetic-receipt-key', SESSION_SIGNING_KEY: 'synthetic-proof' };
  const post = body => worker.fetch(new Request('https://synthetic.invalid/api/admin/brain/source-receipt', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY },
    body: JSON.stringify({ source: 'chosen-synthetic', kind: 'upload', lane: 'manual', files_seen: 1,
      docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, ...body }),
  }), env, { waitUntil() {} });
  assert.equal((await post({ status: 'ready', run_id: 'prior-selected', started_at: before, completed_at: before,
    complete_sweep: true, walk_complete: true, docs_added: 1 })).status, 200);
  const approvedDocs = ['one', 'two', 'three'].map(ref => ({ ref, source: 'chosen-synthetic', ts: before,
    date_reliable: true, text_reliable: true, text_source: 'native', snippet: 'Synthetic checked evidence.',
    lineage: { status: 'known', family_tokens: [`synthetic-${ref}`] } }));
  assert.equal(computeAnswerConfidence({ approvedDocs }).band, 'High', 'the positive complete-data scoring decision was reached');
  assert.equal((await post({ status: 'error', run_id: 'root-held', started_at: at, completed_at: at,
    complete_sweep: false, walk_complete: false, files_seen: 0, docs_failed: 0, issue_code: 'INPUT_REFUSED', error: 'INPUT_REFUSED' })).status, 200);
  const inventory = (await sourceInventory(env, { now: Date.parse(at) })).rows.find(row => row.name === 'chosen-synthetic');
  assert.equal(inventory.receipt.last_successful_run_at, before, 'a hold cannot restamp the prior accepted history');
  const coverage = await coverageGapReport(env, { now: Date.parse(at), allowedSources: ['chosen-synthetic'] });
  assert.equal(coverage.unavailable, false);
  assert.ok(coverage.gaps.some(gap => gap.source === 'chosen-synthetic'), 'the source omission reaches the actual answer coverage path');
  assert.ok(computeAnswerConfidence({ approvedDocs, gaps: coverage.gaps }).percent < 90,
    'a changed selected root must not retain a High data-derived score');
});

test('an owner still receives the five-part retained-record answer with omissions and no confidence display after a folder hold', async t => {
  t.mock.method(Date, 'now', () => Date.parse(at));
  const f = await createProductFixture(); t.after(() => f.close());
  const admin = { 'X-Admin-Key': f.env.ADMIN_KEY }, source = `chosen-${'a'.repeat(24)}`;
  const receipt = extra => f.post('/api/admin/brain/source-receipt', { source, kind: 'upload', lane: 'manual',
    files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, ...extra }, admin);
  assert.equal((await receipt({ status: 'indexing', run_id: 'initial', started_at: before })).status, 200);
  assert.equal((await f.post('/api/admin/brain/ingest', { source_type: source, source_id: 'memo', title: 'Synthetic service memo',
    content: 'Synthetic service cost is USD 42 for December 2026.', occurred_at: '2026-12-01', text_source: 'native', text_reliable: true,
    metadata: { evidence_lineage: { version: 1, kind: 'source_record' } } }, admin)).status, 200);
  assert.equal((await receipt({ status: 'ready', run_id: 'initial', started_at: before, completed_at: before,
    files_seen: 1, docs_added: 1, complete_sweep: true, walk_complete: true })).status, 200);
  assert.equal((await receipt({ status: 'error', run_id: 'held', started_at: at, completed_at: at,
    docs_failed: 0, issue_code: 'INPUT_REFUSED', complete_sweep: false, walk_complete: false, error: 'INPUT_REFUSED' })).status, 200);
  const question = { q: 'What does the synthetic service memo say about December service cost?' };
  const internal = await f.post('/api/rag/think', question, admin), inside = await internal.json();
  assert.ok(Number.isInteger(inside.confidence.percent), 'the real answer computed its internal evidence score');
  assert.ok(inside.confidence.percent < 90);
  const response = await f.post('/api/rag/think', question, { ...await f.ownerHeaders(), Origin: 'https://brain.invalid' });
  const answer = await response.json();
  assert.equal(response.status, 200); assert.ok(answer.answer_contract);
  assert.ok(answer.results.length > 0 && answer.citations.length > 0, 'retained source text remains answerable');
  assert.equal(documentAnswerHasRefusal(answer.answer), false); assert.match(answer.answer, /42/u);
  for (const part of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(answer.answer.includes(part));
  assert.ok(answer.gaps.some(gap => gap.source === source), 'the missing folder is disclosed in answer evidence');
  assert.equal(Object.hasOwn(answer, 'confidence'), false); assert.equal(Object.hasOwn(answer, 'confidence_text'), false);
  assert.doesNotMatch(answer.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/u);
});
