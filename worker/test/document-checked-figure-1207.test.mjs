import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { finalizeDocumentAnswer } from '../src/lib/document-answer.js';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { computeAnswerConfidence } from '../src/lib/confidence.js';

const NOW = Date.parse('2026-12-07T08:00:00Z');
const QUESTION = 'What is the policy number and aggregate limit in the insurance policy declarations, and when does the policy period end?';
const clauses = [
  'The policy number is ZX-4200123-01.',
  'The aggregate limit is USD 1,250,000.',
  'The policy period ends on August 23, 2027 at 12:01 AM.',
];
const draft = `${clauses[0].slice(0, -1)} [1].\n${clauses[1].slice(0, -1)} [1].\nThe policy period concludes on August 23, 2027 at 12:01 AM [1].`;
const claims = draft.split('\n').map((text, i) => ({ text, evidence: [{ n: 1, quote: clauses[i] }] }));
const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));

async function fixture(t, { answer = draft, sourceClaims = claims, supported = true, complete = true,
  extra = '', kind = 'source_record', textSource = 'native', reliable = true } = {}) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const calls = { answer: 0, check: 0 };
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC', AI: { async run(model, input) {
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    const prompt = input.messages.map(m => m.content).join('\n');
    if (prompt.includes('verify a proposed answer')) {
      calls.check++;
      return { response: { supported, complete, evidence: [1], claims: sourceClaims, reason: 'synthetic checked declarations' } };
    }
    calls.answer++;
    return { response: answer };
  } } } });
  t.after(() => f.close());
  const stamp = new Date(NOW).toISOString();
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('records','upload','ready',?,?,?,86400)", stamp, stamp, stamp);
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{
    source_type: 'records', source_id: 'policy', title: 'Insurance policy declarations',
    content: `${clauses.join('\n')}\nThe insurance policy declarations include routine contact details. ${extra}`,
    occurred_at: '2026-10-15', date_source: 'fixture:recorded_at', date_reliable: true,
    text_source: textSource, text_reliable: reliable,
    metadata: { evidence_lineage: { version: 1, kind } },
  }] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).results[0].status, 'created');
  const response = await f.post('/api/rag/think', { q: QUESTION, source: 'records' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(calls.answer > 0 && calls.check > 0, 'the real route reached drafting and checking');
  assert.equal(body.results.length, 1, 'the ingested primary record was retrieved');
  assert.match(body.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(body.answer, /Confidence\s*:|\b(?:High|Medium|Low)\s*\(\d+%\)/i);
  assert.equal(answerResponseContractDiagnostic(body), null);
  return { body, calls };
}

test('checked single-record figures lead without promoting the five unproved High slots', async t => {
  const { body } = await fixture(t);
  assert.equal(body.evidence_gate.supported, true);
  assert.equal(body.evidence_gate.complete, true);
  const checks = body.answer_contract.provenance.checks;
  assert.deepEqual(checks, ['governing', 'subject', 'basis', 'units', 'coverage'].map(check => ({ check, proven: false })));
  t.diagnostic(JSON.stringify({ rung: body.answer_contract.rung, written: body.answer_contract.written,
    checks, lineage: body.results[0].lineage, percent: body.confidence.percent }));
  assert.equal(body.answer_contract.written, true);
  assert.equal(body.answer.split('\n\nCoverage:')[0], draft);
  assert.ok(body.confidence.percent <= 69, 'presentation cannot raise the old rung-3 data ceiling');
  for (const missing of body.confidence.missing) assert.ok(body.answer.includes(missing));
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => body },
    `runTool('brain_think', ${JSON.stringify({ q: QUESTION })})`);
  const local = await result;
  assert.equal(local.answer, body.answer);
  assert.match(local.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.notEqual(local.answer_kind, 'source_excerpts');
  const url = new URL('https://fixture.invalid/mcp');
  let remoteCalls = 0;
  const remote = (await (await handleMcp({}, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { question: QUESTION } },
  }) }), url, { grant: { profile: 'librarian' }, think: async () => { remoteCalls++; return body; } })).json()).result;
  assert.equal(remoteCalls, 1);
  assert.ok(remote.content[0].text.startsWith(draft + '\n'));
  assert.notEqual(remote.structuredContent.answer_kind, 'source_excerpts');
});

test('all six false requires an actual exclusive conflict, even inside one record', async t => {
  const { body } = await fixture(t, { extra: 'The sole policy holder is Entity A. The sole policy holder is Entity B.' });
  assert.equal(body.evidence_gate.supported, true);
  assert.equal(body.evidence_gate.complete, true);
  assert.deepEqual(body.answer_contract.provenance.checks,
    ['governing', 'subject', 'basis', 'units', 'coverage', 'exclusive_consistency'].map(check => ({ check, proven: false })));
  assert.notEqual(body.answer_contract.written, true, 'a positive checker cannot resolve conflicting source claims');
  assert.equal(body.answer_contract.rung, 3, 'exclusive conflicts keep the original provisional rung');
  assert.ok(body.confidence.percent < 90);
  assert.match(body.answer, /Entity A.*Entity B/s);
});

for (const [name, options] of [
  ['wrong amount', { answer: draft.replace('1,250,000', '1,750,000'),
    sourceClaims: claims.map(c => ({ ...c, text: c.text.replace('1,250,000', '1,750,000') })) }],
  ['wrong currency', { answer: draft.replace('USD', 'CAD'),
    sourceClaims: claims.map(c => ({ ...c, text: c.text.replace('USD', 'CAD') })) }],
  ['wrong date', { answer: draft.replace('2027', '2028'),
    sourceClaims: claims.map(c => ({ ...c, text: c.text.replace('2027', '2028') })) }],
  ['wrong field with same figure', { answer: draft.replace('aggregate limit', 'deductible'),
    sourceClaims: claims.map(c => ({ ...c, text: c.text.replace('aggregate limit', 'deductible') })) }],
  ['invented span', { sourceClaims: claims.map(c => ({ ...c, evidence: [{ n: 1, quote: 'The policy limit is USD 1,250,000.' }] })) }],
  ['no spans', { sourceClaims: null }],
  ['negative checker', { supported: false }],
  ['incomplete checker', { complete: false }],
  ['derived evidence', { kind: 'agent_derived' }],
  ['unreliable extraction', { reliable: false }],
  ['relative source date', { extra: 'The policy period ends tomorrow.' }],
  ['retracted claim', { extra: 'These statements are withdrawn.' }],
]) test(`numeric binding retains the attributed reading for ${name}`, async t => {
  const { body } = await fixture(t, options);
  assert.notEqual(body.answer_contract.written, true);
  assert.ok(body.confidence.percent < 90);
  if (name === 'wrong amount') assert.doesNotMatch(body.answer, /1,750,000/);
  if (name === 'wrong currency') assert.doesNotMatch(body.answer, /CAD/);
  if (name === 'wrong date') assert.doesNotMatch(body.answer, /2028/);
});

test('numeric presentation retains all prior data deductions', async t => {
  const { body } = await fixture(t);
  const docs = body.results.map((doc, i) => ({ ...doc, n: i + 1 }));
  const args = { question: QUESTION, draft, docs, approvedDocs: docs,
    checks: [body.evidence_gate], searchComplete: true, asOf: '2026-12-07' };
  const before = finalizeDocumentAnswer(args);
  const after = finalizeDocumentAnswer({ ...args, sourceClaims: claims });
  assert.equal(after.answer_contract.written, true);
  assert.ok(after.confidence.percent <= before.confidence.percent);
  assert.deepEqual(after.answer_contract.provenance, before.answer_contract.provenance);
  for (const reason of before.confidence.deductions) assert.ok(after.confidence.deductions.some(d =>
    d.reason === reason.reason && d.amount === reason.amount), 'prior deduction retained');
});

for (const [source, proposed] of [
  ['The pump capacity is 250 mW.', 'The pump capacity is 250 MW'],
  ['The dosage is 5 mg per mL.', 'The dosage is 5 mg per ML'],
  ['The aggregate limit is USD 1,250,000.', 'The aggregate limit is USD 1,750,000'],
]) test(`wrong-figure guards survive source spans and an otherwise High data rubric: ${source}`, () => {
  const docs = [1, 2, 3].map(n => ({ n, title: 'Specification', source: 'records', snippet: source,
    ts: '2026-12-06', date_reliable: true, text_source: 'native', text_reliable: true, read_complete: true,
    authority: { tier: 'T1', rank: 1, eligible: true, authoritative: true },
    lineage: { kind: 'source_record', status: 'known', derived: false, family_tokens: [`independent-${n}`] } }));
  assert.ok(computeAnswerConfidence({ approvedDocs: docs }).percent >= 90, 'the independent data rubric reached High');
  const answer = `${proposed} [1][2][3].`;
  const result = finalizeDocumentAnswer({ question: 'What does the specification state?', draft: answer,
    docs, approvedDocs: docs, checks: [{ supported: true, complete: true, evidence: [1, 2, 3] }],
    sourceClaims: [{ text: answer, evidence: docs.map(doc => ({ n: doc.n, quote: source })) }],
    searchComplete: true, asOf: '2026-12-07' });
  assert.notEqual(result.answer_contract.written, true);
  assert.ok(result.confidence.percent < 90);
  assert.ok(result.answer.includes(source), 'the original figure and units remain readable');
  assert.ok(!result.answer.includes(answer), 'the changed figure or unit is never presented as the answer');
});
