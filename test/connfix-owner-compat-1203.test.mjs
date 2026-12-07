import test from 'node:test';
import assert from 'node:assert/strict';
import { connectorDocumentAnswer } from '../worker/src/lib/connector-answer.js';
import { emptyRetrievalDisclosure } from '../worker/src/lib/retrieval-status.js';
import { answerText } from '../worker/src/lib/answer-render.js';
import { documentResponseConfidence } from '../worker/src/lib/confidence.js';
import { ownerEvidenceNote } from '../worker/src/lib/owner-evidence.js';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

const question = 'What does the service record say?';
const local = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
for (const [label, input] of [
  ['unclassified empty reading', { answer: null, results: [], citations: [], gaps: [], confidence: { percent: 80 } }],
  ['bank evidence gap', { answer: null, results: [], citations: [],
    gaps: [{ type: 'ledger_not_consulted', reason: 'no_accounts',
      detail: 'No connected account matches this request.' }],
    evidence_gate: { supported: false, complete: false, reason: 'no_accounts' }, confidence: { percent: 100 } }],
]) test(`${label} completes the owner contract through both real adapters`, async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-03T12:00:00Z'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const before = structuredClone(input);
  let localCalls = 0, remoteCalls = 0;
  const { result } = local({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return input; } },
    `runTool('brain_think', ${JSON.stringify({ q: question })})`);
  const body = await result;
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'ask', arguments: { question } } }) });
  const rpc = await (await handleMcp({}, request, url, { grant: { profile: 'librarian' },
    think: async () => { remoteCalls++; return input; } })).json();
  assert.equal(localCalls, 1, 'the actual local reading decision was reached');
  assert.equal(remoteCalls, 1, 'the actual remote reading decision was reached');
  assert.notEqual(rpc.result.isError, true);
  for (const answer of [body.answer, rpc.result.content[0].text]) {
    assert.match(answer, /no readable matching statement.*Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    if (input.gaps.length) assert.ok(answer.includes(input.gaps[0].detail));
    assert.doesNotMatch(answer, /Confidence\s*:|\b(?:High|Medium|Low)\b|\d+%|\$0\b|USD 0\b|no_accounts/);
  }
  assert.equal(body.confidence.percent, 0, 'unread evidence cannot inherit an engine ceiling');
  assert.deepEqual(input, before, 'the returned internal evidence is unchanged');
});
test('malformed transport bodies still produce a five-part unknown reading', () => {
  for (const body of [null, [], 'invalid response']) {
    assert.match(connectorDocumentAnswer(body, question).answer,
      /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  }
});
test('malformed record lists recover through both real answer adapters', async () => {
  for (const field of ['gaps', 'results', 'citations']) {
    const input = { answer: null, [field]: {} };
    let localCalls = 0, remoteCalls = 0;
    const { result } = local({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return input; } },
      `runTool('brain_think', ${JSON.stringify({ q: question })})`);
    const body = await result;
    assert.equal(localCalls, 1, `${field}: actual local answer dependency reached`);
    assert.match(body.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    const url = new URL('https://fixture.invalid/mcp');
    const request = new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name: 'ask', arguments: { question } } }) });
    const rpc = await (await handleMcp({}, request, url, { grant: { profile: 'librarian' },
      think: async () => { remoteCalls++; return input; } })).json();
    assert.equal(remoteCalls, 1, `${field}: actual remote answer dependency reached`);
    assert.notEqual(rpc.result.isError, true);
    assert.match(rpc.result.content[0].text, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  }
});
test('an unfinished answer contract cannot suppress five-part recovery', async () => {
  const input = { answer: null, answer_contract: {}, results: [], citations: [], gaps: [], confidence: { percent: 100 } };
  let localCalls = 0, remoteCalls = 0;
  const { result } = local({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return input; } },
    `runTool('brain_think', ${JSON.stringify({ q: question })})`);
  const body = await result;
  assert.equal(localCalls, 1, 'the actual local answer dependency was reached');
  assert.match(body.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.equal(body.confidence.percent, 0, 'an empty unfinished contract cannot certify evidence');
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'ask', arguments: { question } } }) });
  const rpc = await (await handleMcp({}, request, url, { grant: { profile: 'librarian' },
    think: async () => { remoteCalls++; return input; } })).json();
  assert.equal(remoteCalls, 1, 'the actual remote answer dependency was reached');
  assert.notEqual(rpc.result.isError, true);
  assert.match(rpc.result.content[0].text, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(body.answer + rpc.result.content[0].text, /\$0\b|USD 0\b|Confidence\s*:/);
});
for (const input of [
  { ...emptyRetrievalDisclosure('vector'), answer: null, results: [], citations: [] },
  { answer: null, degraded: 'vector', results: [], citations: [], gaps: [{ type: 'no_results', detail: 'No matching record.' }] },
  { answer: null, results: [], citations: [], gaps: [{ type: 'no_results', detail: 'No matching record.' }] },
]) test(`empty engine reply retains its original decision: ${input.status || input.degraded || 'healthy'}`, async () => {
  assert.equal(connectorDocumentAnswer(input, question), input, 'no second finalization of the engine reply');
  let calls = 0;
  const { result } = local({ PROFILE: 'owner-assistant', call: async () => { calls++; return input; } },
    `runTool('brain_think', ${JSON.stringify({ q: question })})`);
  const body = await result;
  assert.equal(calls, 1, 'the actual local answer dependency was reached');
  if (input.degraded) {
    assert.ok(body.gaps.some(gap => gap.type === 'search_unavailable'));
    assert.ok(body.gaps.every(gap => gap.type !== 'no_results'));
  } else {
    assert.ok(body.gaps.some(gap => gap.type === 'no_results'));
    assert.equal(body.search_status, undefined);
  }
});

test('remote empty unavailable reply preserves the reviewed notice byte for byte', async () => {
  const input = { ...emptyRetrievalDisclosure('vector'), answer: null, results: [], citations: [] };
  let calls = 0;
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: 'tools/call', params: { name: 'ask', arguments: { question } } }) });
  const body = await (await handleMcp({}, request, url, { grant: { profile: 'librarian' },
    think: async () => { calls++; return input; } })).json();
  assert.equal(calls, 1, 'the real remote answer dependency was reached');
  assert.equal(body.result.content[0].text, [answerText(input), '',
    ownerEvidenceNote(documentResponseConfidence(input), answerText(input)),
    'Next: ask again in a minute; if it fails twice, say "check my Brain".'].join('\n'));
});
