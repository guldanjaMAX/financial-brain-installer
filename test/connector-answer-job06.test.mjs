import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import { finalizeDocumentAnswer } from '../worker/src/lib/document-answer.js';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { unavailableMoneyQuery, unavailableMoneyOverview } from '../worker/src/lib/money-query-contract.js';

test.beforeEach(t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-29T18:00:00Z'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
});

const question = 'What fee does the signed service contract state for November 2026?';
const clause = 'The monthly service fee for November 2026 is USD 250.';
const row = { n: 1, source: 'records', title: 'Signed service contract',
  snippet: clause, ts: '2026-11-20T12:00:00Z', date_reliable: true,
  text_source: 'native', text_reliable: true,
  lineage: { status: 'known', family: 'contract', derived: false },
  read_coverage: { kind: 'whole', stored_text_complete: true, source_complete: true } };
const hidden = /Confidence\s*:|\b(?:High|Medium|Low)\s*\(\d+%\)/i;
const fiveParts = value => {
  assert.ok(value && value.trim(), 'a conclusion was returned');
  assert.match(value, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(value, hidden);
};
const localMcp = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
async function local(body, { fail = false } = {}) {
  let calls = 0;
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => {
    calls++; if (fail) throw new Error('synthetic private failure'); return body;
  } }, `runTool('brain_think', ${JSON.stringify({ q: question })})`);
  try { return { body: await result, calls }; }
  catch (error) { return { error, calls }; }
}
async function remote(body, { fail = false } = {}) {
  let calls = 0;
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { question } },
  }) });
  const rpc = await (await handleMcp({}, request, url, {
    grant: { profile: 'librarian' }, think: async () => {
      calls++; if (fail) throw new Error('synthetic private failure'); return body;
    },
  })).json();
  return { text: rpc.result.content[0].text, data: rpc.result.structuredContent,
    meta: rpc.result._meta, isError: rpc.result.isError, calls };
}
function healthy() {
  const final = finalizeDocumentAnswer({ question, draft: `${clause} [1]`, docs: [row], approvedDocs: [row],
    checks: [{ supported: true, complete: true }], searchComplete: true, asOf: '2026-11-29' });
  return { ...final, usedDocs: undefined, results: [row], citations: [row] };
}

test('document adapters retain the checked answer, complete footer and citation', async () => {
  const row = { n: 1, source: 'records', ref: 'meeting', title: 'Meeting note',
    snippet: 'The service review takes place online.', ts: '2026-11-20T12:00:00Z',
    date_reliable: true, text_source: 'native', text_reliable: true, read_complete: true };
  const draft = 'The service review takes place online [1].';
  const { usedDocs, ...final } = finalizeDocumentAnswer({ question: 'Where does the service review take place?',
    draft, docs: [row], approvedDocs: [row], checks: [{ supported: true, complete: true }], searchComplete: true });
  assert.equal(final.answer_contract.rung, 1);
  const input = { ...final, results: [row], citations: usedDocs, documents_set_aside: 1 };
  const l = await local(input), r = await remote(input);
  assert.equal(l.body.answer, final.answer);
  fiveParts(l.body.answer);
  assert.ok(r.text.includes(final.answer));
  assert.equal(l.body.citations[0].ref, 'meeting');
  assert.ok(r.text.startsWith(`${draft}\n`));
  assert.match(r.text, /\[1\] Meeting note.*2026-11-20/);
  assert.equal(l.body.documents_set_aside, 1);
  assert.equal(r.data.documents_set_aside, 1);
  assert.doesNotMatch((l.body.note || '') + r.text, /leave the others open/i);
});

test('a finished Worker source reading stays intact beside supplementary excerpts in both MCP adapters', async () => {
  const background = 'The synthetic operations team files its routine notes separately. '.repeat(80);
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...row, n: i + 1,
    ref: `record-${i + 1}`, title: `Service record ${i + 1}`, snippet: `${background}${clause} ${background}` }));
  const checks = [{ supported: false, complete: false, unreadable: true }];
  const { usedDocs, ...reading } = finalizeDocumentAnswer({ question, docs: rows, checks, searchComplete: true });
  const input = { ...reading, results: rows, citations: usedDocs.map(({ snippet, ...citation }) => citation),
    evidence_gate: checks[0], gaps: [{ type: 'anthropic_key_missing', detail: 'The written answer is unavailable.' }] };
  assert.equal(reading.answer_contract.rung, 3);
  const l = await local(input), r = await remote(input);
  for (const output of [l.body, r.data]) {
    assert.ok(output.answer.includes(reading.answer), 'the entire finalized source reading survives');
    fiveParts(output.answer);
    assert.equal(output.answer_kind, 'document_reading');
    assert.deepEqual(output.confidence, reading.confidence);
    assert.equal(output.evidence_gate.supported, false);
    assert.ok(output.results[0].snippet.includes(clause));
    assert.ok(output.results.every(result => result.snippet.length <= 500));
  }
  assert.ok(r.text.includes(reading.answer));
  assert.match(r.text, /Service record 1.*2026-11-20/);
});

test('both MCP adapters keep one material source line alongside set-aside counts and carry the reason code', async () => {
  const email = {...row, source:'fixture-mail', snippet:`${clause} The implementation dates will follow. The signed copy is held by the operations team.`};
  const gaps = [{type:'sync_broken', source:'fixture-mail', detail:'AUTH_EXPIRED'}];
  const {usedDocs, ...reading} = finalizeDocumentAnswer({
    question:'What is the latest fee in Gmail?', requestedSource:'fixture-mail', coverage:{sources:[{name:'fixture-mail',kind:'gmail'}]},
    docs:[email], approvedDocs:[email], draft:'The service fee is USD 250 per month [1].',
    checks:[{supported:true,complete:true}], screenedCount:1, searchComplete:true, gaps,
  });
  const input = {...reading, results:[email], citations:usedDocs, gaps};
  const l = await local(input), r = await remote(input);
  assert.equal(l.body.fallback_reason, 'document_draft_unverified');
  assert.equal(r.meta.fallback_reason, 'document_draft_unverified');
  let response;
  const {result} = localMcp({PROFILE:'owner-assistant', call:async()=>input,
    process:{stdout:{write:line=>{ response = JSON.parse(line); }}},
  }, `handle(${JSON.stringify({
    id:1,method:'tools/call',params:{name:'brain_think',arguments:{q:question}},
  })})`);
  await result;
  const stdio = response.result;
  assert.equal(stdio._meta.fallback_reason, 'document_draft_unverified');
  assert.doesNotMatch(stdio.content[0].text, /document_draft_unverified/);
  assert.equal(l.body.documents_set_aside, 1);
  assert.equal(r.data.documents_set_aside, 1);
  for (const prose of [l.body.answer + (l.body.note || ''), r.text]) {
    assert.equal(prose.match(/your email coverage is being confirmed/g)?.length, 1);
    assert.doesNotMatch(prose, /AUTH_EXPIRED|document_draft_unverified/);
  }
});

test('JOB06 model failure retains readable permitted evidence through remote and local adapters', async () => {
  const control = healthy();
  const goodRemote = await remote(control), goodLocal = await local(control);
  assert.equal(goodRemote.calls, 1); assert.equal(goodLocal.calls, 1);
  assert.ok(goodRemote.text.includes('USD 250')); assert.match(goodLocal.body.results[0].snippet, /USD 250/);
  const input = { answer: null, answer_error: 'synthetic private model error', results: [row], citations: [], gaps: [] };
  const before = JSON.stringify(input);
  const badRemote = await remote(input), badLocal = await local(input);
  assert.equal(badRemote.calls, 1, 'remote answer dependency failure was reached');
  assert.equal(badLocal.calls, 1, 'local answer dependency failure was reached');
  assert.notEqual(badRemote.isError, true);
  assert.ok(badRemote.text.includes(clause), 'remote keeps the independently known source amount');
  assert.ok(badLocal.body.results[0].snippet.includes(clause), 'local keeps the independently known source amount');
  fiveParts(badLocal.body.answer);
  assert.ok(badLocal.body.answer.includes(clause));
  assert.equal(badRemote.data.answer_kind, 'document_reading');
  assert.ok(badLocal.body.confidence.percent < 90);
  assert.doesNotMatch(badRemote.text + JSON.stringify(badLocal.body), /synthetic private/);
  assert.equal(JSON.stringify(input), before, 'adapters do not mutate engine evidence');
});

test('JOB06 unavailable reads still return a five-part unknown answer, never zero', async () => {
  const control = await remote(healthy()); assert.equal(control.calls, 1); assert.match(control.text, /USD 250/);
  const r = await remote(null, { fail: true }), l = await local(null, { fail: true });
  assert.equal(r.calls, 1, 'remote failed dependency reached'); assert.equal(l.calls, 1, 'local failed dependency reached');
  assert.notEqual(r.isError, true, 'operational failure is an unknown reading');
  assert.equal(l.error, undefined, 'local operational failure is an unknown reading');
  fiveParts(r.text); fiveParts(l.body.answer);
  assert.doesNotMatch(r.text + l.body.answer, /\$0\b|USD 0\b|synthetic private/);
  assert.equal(l.body.confidence.percent, 0);
});

for (const [name, status, gaps] of [
  ['partial retrieval', 'coverage_incomplete', [{ type: 'source_gap', detail: 'The attachment was only partly read.', missing: 'The remaining attachment pages.' }]],
  ['query timeout', 'search_unavailable', [{ type: 'query_timeout', detail: 'The remaining document query timed out.', missing: 'A completed bounded source query.' }]],
  ['budget exhaustion', 'coverage_incomplete', [{ type: 'read_budget', detail: 'The source read budget was exhausted.', missing: 'The remaining authorized source pages.' }]],
]) test(`JOB06 ${name} keeps the same source figure and all answer parts`, async () => {
  const input = { answer: null, status, results: [row], gaps, confidence: { percent: 99 } };
  const good = await local(healthy()); assert.equal(good.calls, 1); assert.match(good.body.results[0].snippet, /USD 250/);
  const r = await remote(input), l = await local(input);
  assert.equal(r.calls, 1, 'remote partial-result decision reached'); assert.equal(l.calls, 1, 'local partial-result decision reached');
  assert.ok(r.text.includes(clause)); assert.ok(l.body.results[0].snippet.includes(clause));
  fiveParts(l.body.answer); fiveParts(r.data.answer);
  assert.ok(l.body.answer.includes(clause) && r.data.answer.includes(clause));
  assert.ok(r.data.gaps.some(gap => gap.type === gaps[0].type));
  assert.ok(l.body.confidence.percent < 90, 'incomplete evidence never inherits legacy High');
  assert.ok(l.body.confidence.missing.length > 0);
});

test('JOB06 money operational failures retain a complete unknown answer beside null rows', () => {
  for (const body of [unavailableMoneyQuery('MONEY_QUERY_TIMEOUT'), unavailableMoneyOverview()]) {
    fiveParts(body.answer);
    assert.equal(body.confidence.percent, 0);
    assert.doesNotMatch(body.answer, /\$0\b|USD 0\b/);
  }
  assert.equal(unavailableMoneyQuery().rows, null, 'no successful row read can be invented');
  assert.equal(unavailableMoneyOverview().accounts, null, 'unread account inventory remains unknown');
});

test('JOB06 a legacy partial answer preserves exact source and bank coverage gaps', async () => {
  const detail = 'The bank feed is covered through 2026-11-20; the remaining dollar impact is unknown.';
  const input = { status: 'coverage_incomplete', answer: null, results: [row], gaps: [{ type: 'ledger_out_of_coverage', detail }] };
  const control = await remote(healthy()); assert.equal(control.calls, 1); assert.match(control.text, /USD 250/);
  const out = await remote(input); assert.equal(out.calls, 1, 'the partial-result decision was reached');
  assert.ok(out.text.includes(detail), out.text);
  fiveParts(out.data.answer);
  assert.ok(out.data.answer.includes(detail));
});

test('JOB06 recovering a model failure screens returned records without erasing the permitted answer', async () => {
  const credential = ['-----', 'BEGIN ', 'PRIVATE KEY', '-----'].join('');
  const input = { answer: null, answer_error: 'unavailable', results: [row, { ...row, n: 2, title: 'Sensitive record', snippet: credential }] };
  const control = await remote(healthy()); assert.equal(control.calls, 1); assert.match(control.text, /USD 250/);
  const r = await remote(input), l = await local(input);
  assert.equal(r.calls, 1); assert.equal(l.calls, 1, 'the failure recovery decision reached returned evidence');
  assert.ok(r.text.includes(clause)); assert.ok(l.body.results[0].snippet.includes(clause));
  assert.doesNotMatch(r.text + JSON.stringify(l.body), /Sensitive record/);
  assert.ok(!r.text.includes(credential)); assert.ok(!JSON.stringify(l.body).includes(credential));
  assert.equal(l.body.answer_contract.read_count, 1, 'the sensitivity decision excluded one actual returned record');
  assert.equal(l.body.answer_contract.retrieved_count, 2);
  assert.equal(l.body.documents_set_aside, 1);
  assert.equal(r.data.documents_set_aside, 1);
  assert.doesNotMatch(l.body.note + r.text, /sensitive|withheld|credential|screen/i);
  for (const copy of [l.body.note, r.text]) {
    assert.equal(copy.match(/leave the others open/g)?.length, 1);
    assert.doesNotMatch(copy, /synthetic private|source read did not complete/i);
  }
  fiveParts(l.body.answer); fiveParts(r.data.answer);
  assert.ok(l.body.answer.includes(clause) && r.data.answer.includes(clause));
  assert.match(l.body.answer, /Support code: MCP_ANSWER_ERROR/);
  assert.match(r.data.answer, /Support code: MCP_ANSWER_ERROR/);
});
