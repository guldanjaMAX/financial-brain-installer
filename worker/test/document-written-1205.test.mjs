import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { finalizeDocumentAnswer } from '../src/lib/document-answer.js';

const NOW = Date.parse('2026-12-05T17:00:00Z');
const question = 'Where does the service review take place?';
const clause = 'The service review takes place online.';
const background = 'The operations team files routine notes separately.';
const draft = 'The service review is held online [1].';
const claim = { text: draft, evidence: [{ n: 1, quote: clause }] };
const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
const fiveParts = answer => {
  assert.match(answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(answer, /Confidence\s*:|\b(?:High|Medium|Low)\s*\(\d+%\)/i);
};

async function fixture(t, { answer = draft, claims = [claim], supported = true, fail = false,
  q = question, title = 'Service review note',
  content = `${clause} ${background}` } = {}) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const calls = { answer: 0, check: 0 };
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC', AI: { async run(model, input) {
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    const prompt = input.messages.map(m => m.content).join('\n');
    if (prompt.includes('verify each synthesis item')) {
      calls.check++;
      return { response: { items: claims.map((claim, i) => ({ item: i + 1, supported, evidence: claim.evidence })) } };
    }
    if (prompt.includes('verify a proposed answer')) {
      calls.check++;
      return { response: { supported, complete: true, evidence: [1], claims, reason: 'synthetic check' } };
    }
    calls.answer++;
    if (fail) throw new Error('synthetic model unavailable');
    return { response: answer };
  } } } });
  t.after(() => f.close());
  const stamp = new Date(NOW).toISOString();
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('records','upload','ready',?,?,?,86400)", stamp, stamp, stamp);
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{
    source_type: 'records', source_id: 'review', title, content,
    occurred_at: '2026-12-04', date_source: 'fixture:recorded_at', date_reliable: true,
    text_source: 'native', text_reliable: true,
    metadata: { evidence_lineage: { version: 1, kind: 'source_record' } },
  }] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(saved.status, 200);
  const response = await f.post('/api/rag/think', { q, source: 'records' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(calls.answer > 0, 'the real route reached answer generation');
  assert.equal(body.results.length, 1, 'the ingested production envelope was retrieved');
  assert.ok(body.results[0].snippet.includes(clause), 'the bounded authorized reading contains the answer');
  fiveParts(body.answer);
  assert.equal(answerResponseContractDiagnostic(body), null, 'the owner acceptance boundary admits the complete reading');
  return { f, body, calls };
}

async function adapters(body) {
  let localCalls = 0, remoteCalls = 0;
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return body; } },
    `runTool('brain_think', ${JSON.stringify({ q: question })})`);
  const local = await result;
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'ask', arguments: { question } } }) });
  const remote = (await (await handleMcp({}, request, url, { grant: { profile: 'librarian' },
    think: async () => { remoteCalls++; return body; } })).json()).result;
  assert.equal(localCalls, 1); assert.equal(remoteCalls, 1);
  return { local, remote };
}

for (const answer of [draft, `${clause} [1]`]) test(`healthy source-bound prose survives the Worker and both MCP paths: ${answer}`, async t => {
  const { body, calls } = await fixture(t, { answer, claims: [{ ...claim, text: answer }] });
  assert.ok(calls.check > 0, 'the evidence checker examined the proposed answer');
  assert.equal(body.evidence_gate.supported, true);
  assert.equal(body.answer_contract.written, true, JSON.stringify({ contract: body.answer_contract, gate: body.evidence_gate, gaps: body.gaps }));
  assert.equal(body.answer.split('\n\nCoverage:')[0], answer);
  assert.ok(body.confidence.percent < 90, 'source-bound interpretation cannot inherit an exact-clause High');
  assert.ok(body.confidence.missing.length > 0);
  const { local, remote } = await adapters(body);
  // MCP carries the approved prose with the complete finalized footer.
  assert.equal(local.answer, body.answer);
  assert.ok(remote.content[0].text.startsWith(body.answer));
  assert.notEqual(local.answer_kind, 'source_excerpts');
  assert.notEqual(remote.structuredContent.answer_kind, 'source_excerpts');
});

test('unrelated conditional background does not discard a checked direct answer', async t => {
  const { body, calls } = await fixture(t, { content: `${clause} If anyone needs accessibility support, the coordinator can help.` });
  assert.ok(calls.check > 0);
  assert.equal(body.evidence_gate.supported, true);
  assert.equal(body.answer_contract.written, true);
  assert.equal(body.answer.split('\n\nCoverage:')[0], draft);
  const { local, remote } = await adapters(body);
  assert.equal(local.answer, body.answer);
  assert.ok(remote.content[0].text.startsWith(body.answer));
});

test('a repeated computed coverage warning does not become an uncited factual claim', async t => {
  const { body, calls } = await fixture(t, { answer: `${draft}\n\nHeads up: Only 1 source matched. Treat this as a weak signal.` });
  assert.ok(calls.check > 0);
  assert.ok(body.gaps.some(gap => gap.type === 'thin_coverage'), 'the exact computed warning exists');
  assert.equal(body.answer_contract.written, true);
  assert.equal(body.answer.split('\n\nCoverage:')[0], draft);
  assert.match(body.answer, /Only 1 source matched/);
});

test('a checked answer rescued by a spelling variant keeps its written prose', async t => {
  const named = 'Vendar holds the service review online.';
  const answer = 'Vendar holds the service review online [1].';
  const { body, calls } = await fixture(t, { q: 'Where does Vendor hold the service review?',
    title: 'Vendar service review note', content: `${clause} ${named} ${background}`, answer,
    claims: [{ text: answer, evidence: [{ n: 1, quote: named }] }] });
  assert.ok(calls.check > 0);
  assert.equal(body.results[0].query_variant?.matched, 'Vendar', 'the real name-variant decision was reached');
  assert.equal(body.answer_contract.written, true);
  assert.ok(body.answer.startsWith(answer + '\n'));
});

for (const q of [question, 'Summarize the service review arrangements.']) test(`source-bound claims compose through the existing answer check: ${q}`, async t => {
  const agenda = 'The agenda is shared by email.';
  const second = 'The agenda arrives by email [1].';
  const answer = `${draft}\n${second}`;
  const { body, calls } = await fixture(t, { q, content: `${clause} ${agenda} ${background}`, answer,
    claims: [claim, { text: second, evidence: [{ n: 1, quote: agenda }] }] });
  assert.ok(calls.check > 0);
  assert.equal(body.answer_contract.written, true, JSON.stringify({ contract: body.answer_contract, gate: body.evidence_gate, gaps: body.gaps }));
  const expected = q.startsWith('Summarize')
    ? `${answer}\n\nThis list covers supported items found in the retrieved records; it may be incomplete.` : answer;
  assert.equal(body.answer.split('\n\nCoverage:')[0], expected);
});

for (const [name, changes] of [
  ['no source claims', { claims: null }],
  ['invented span', { claims: [{ ...claim, evidence: [{ n: 1, quote: 'The service review takes place elsewhere.' }] }] }],
  ['partial positive substring', { content: `If approved, ${clause} ${background}` }],
  ['wrong citation', { claims: [{ ...claim, evidence: [{ n: 2, quote: clause }] }] }],
  ['duplicate claim', { claims: [claim, claim] }],
  ['different draft', { claims: [{ ...claim, text: 'The service review takes place elsewhere [1].' }] }],
  ['negative check', { supported: false }],
  ['unmatched model warning', { answer: `${draft}\n\nHeads up: You will owe USD 9000 tomorrow.` }],
  ['withdrawn title', { title: 'Withdrawn service review note' }],
  ['retracted statement', { content: `${clause} This statement is withdrawn.` }],
  ['source-relative date', { content: `${clause} The service review takes place tomorrow.`,
    answer: 'The service review happens tomorrow [1].',
    claims: [{ text: 'The service review happens tomorrow [1].',
      evidence: [{ n: 1, quote: 'The service review takes place tomorrow.' }] }] }],
  ['exclusive conflict', { content: `${clause} The sole review location is online. The sole review location is the office.`,
    answer: 'The sole review venue is online [1].',
    claims: [{ text: 'The sole review venue is online [1].',
      evidence: [{ n: 1, quote: 'The sole review location is online.' }] }] }],
  ['model unavailable', { fail: true }],
]) test(`a failed answer step remains labelled evidence with a reason: ${name}`, async t => {
  const { body, calls } = await fixture(t, changes);
  if (!changes.fail) assert.ok(calls.check > 0, 'the binding or evidence-check decision was reached');
  assert.notEqual(body.answer_contract.written, true);
  assert.match(body.answer_contract.fallback_reason || '', /^document_[a-z_]+$/);
  const { local, remote } = await adapters(body);
  // MCP carries the attributed reading and the unapproved-draft verdict together.
  assert.equal(local.answer_kind, 'document_reading');
  assert.equal(remote.structuredContent.answer_kind, 'document_reading');
  assert.notEqual(local.answer_contract.written, true);
  assert.notEqual(remote.structuredContent.answer_contract.written, true);
  assert.equal(local.answer, body.answer);
  const remoteText = remote.content[0].text;
  if (changes.fail) {
    assert.match(remoteText, /^(?:Likely relevant: )?As of /);
    assert.match(remoteText, /answer model or evidence check unavailable/i);
    assert.doesNotMatch(remoteText, /answers are unavailable|none was shown/i);
    assert.ok(remoteText.includes(body.answer));
  } else {
    assert.ok(remoteText.startsWith(body.answer));
  }
  assert.equal(remote.structuredContent.answer, remoteText);
  assert.equal(local.answer_fallback_reason, body.answer_contract.fallback_reason);
  assert.equal(remote.structuredContent.answer_fallback_reason, body.answer_contract.fallback_reason);
});

test('a verifier span cannot promote a changed figure to a written answer or High', async t => {
  const wrong = 'The service review costs USD 900 [1].';
  const cost = 'The service review costs USD 250.';
  const { body, calls } = await fixture(t, { content: `${clause} ${cost}`, answer: wrong,
    claims: [{ text: wrong, evidence: [{ n: 1, quote: cost }] }] });
  assert.ok(calls.check > 0);
  assert.notEqual(body.answer_contract.written, true);
  assert.ok(body.confidence.percent < 90);
  assert.doesNotMatch(body.answer, /USD 900/);
  assert.match(body.answer, /USD 250/);
});

test('a prose binding cannot raise the data assessment by dropping an older partly read record', async t => {
  const { body, calls } = await fixture(t);
  assert.ok(calls.check > 0);
  const docs = [{ ...body.results[0], n: 1, date_reliable: true, text_reliable: true, read_complete: true }, { n: 2,
    title: 'Archive note', source: 'records', ref: 'archive',
    snippet: 'The archive routing manual is stored separately.', ts: '2020-01-01',
    date_reliable: true, text_source: 'ocr_partial', text_reliable: false, read_complete: false }];
  const args = { question, draft, docs, approvedDocs: [docs[0]], checks: [body.evidence_gate],
    gaps: [], searchComplete: true };
  const before = finalizeDocumentAnswer(args);
  const after = finalizeDocumentAnswer({ ...args, sourceClaims: [claim] });
  assert.equal(after.answer_contract.written, true, JSON.stringify({ contract: after.answer_contract,
    docs: docs.map(d => ({ title: d.title, snippet: d.snippet, ts: d.ts, text_source: d.text_source,
      read_complete: d.read_complete, selection: d.selection })), reasons: after.confidence.reasons }));
  assert.ok(after.confidence.percent <= before.confidence.percent,
    `prose cannot raise ${before.confidence.percent} to ${after.confidence.percent}`);
});
