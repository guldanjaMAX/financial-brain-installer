import { assertOwnerEvidence } from '../../test/helpers/owner-evidence-contract.mjs';
import { assertDocumentAnswer } from './helpers/document-answer-contract.mjs';
import '../../test/fixtures/cli-side-effect-tripwire.mjs';
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { fixture, ANCHOR } from './query-timing-fixture.mjs';
import { createQueryTiming, measureQueryStage, projectQueryTiming, QUERY_STAGES } from '../src/lib/query-timing.js';
import { createMcpQueryTiming } from '../../components/brain-mcp-timing.mjs';
import { runQuerySpansProbe } from '../../scripts/query-spans-probe.mjs';
import { embedText } from '../src/lib/supabase.js';

const NativeDate = Date;
const nativeFetch = globalThis.fetch;
let networkCalls = 0;
before(() => {
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [ANCHOR])); }
    static now() { return ANCHOR; }
  };
  globalThis.fetch = async () => { networkCalls++; throw new Error('network forbidden'); };
});
after(() => { globalThis.Date = NativeDate; globalThis.fetch = nativeFetch; assert.equal(networkCalls, 0); });

// Version 1 predates CFO actions. Keep the required wire keys independent of
// the current collector so adding a span cannot silently change this contract.
const VERSION_1_REQUIRED_STAGES = [
  'scope', 'retrieval', 'embedding', 'keyword', 'vector', 'vector_query', 'projection_readiness',
  'authority_lineage', 'answer_llm', 'verifier_llm', 'evidence_gate',
  'premise_temporal', 'coverage', 'gaps', 'rerank', 'financial_map',
  'legacy_hybrid', 'mcp_wrapping', 'mcp_backend', 'mcp_retry_wait',
];
function version1Receipt(body, withWorkflow) {
  const receipt = structuredClone(body.timing);
  delete receipt.stages.cfo_workflow;
  assert.deepEqual(Object.keys(receipt.stages), VERSION_1_REQUIRED_STAGES);
  if (withWorkflow) receipt.stages.cfo_workflow = { calls: 1, errors: 0, ms: 0 };
  return receipt;
}

test('R156-08 generic Worker diagnostics omit the unused optional workflow span', async () => {
  const f = fixture();
  const { response, body } = await f.request();
  assert.equal(response.status, 200);
  assert.equal(f.counts.answer, 1);
  assert.equal(f.counts.verifier, 1);
  assert.equal(body.citations.length, 1);
  assert.deepEqual(Object.keys(body.timing.stages), VERSION_1_REQUIRED_STAGES);
  const measured = createQueryTiming({ route: 'think', now: () => 0 });
  let workflowCalls = 0;
  measureQueryStage(measured, 'cfo_workflow', () => { workflowCalls++; });
  assert.equal(workflowCalls, 1);
  assert.deepEqual(measured.finish().stages.cfo_workflow, { calls: 1, errors: 0, ms: 0 });
});

test('R156-08 projector accepts older version-1 receipts without relaxing present or required stages', async () => {
  const f = fixture();
  const { body } = await f.request();
  assert.equal(f.counts.verifier, 1);
  for (const withWorkflow of [true, false]) {
    const receipt = version1Receipt(body, withWorkflow);
    assert.deepEqual(projectQueryTiming(receipt), receipt);
    for (const key of VERSION_1_REQUIRED_STAGES) {
      const missing = structuredClone(receipt);
      delete missing.stages[key];
      assert.equal(projectQueryTiming(missing), null, `missing required stage: ${key}`);
    }
    for (const stage of [null, undefined, {}, { calls: 1, errors: 2, ms: 0 },
      { calls: -1, errors: 0, ms: 0 }, { calls: 1, errors: 0, ms: NaN },
      { calls: 1, errors: 0, ms: 86_400_001 }, { calls: '1', errors: 0, ms: 0 }]) {
      const malformed = structuredClone(receipt);
      malformed.stages.cfo_workflow = stage;
      assert.equal(Object.hasOwn(malformed.stages, 'cfo_workflow'), true);
      assert.equal(projectQueryTiming(malformed), null, 'present optional stages remain validated');
    }
    const untrusted = structuredClone(receipt);
    untrusted.stages.untrusted = { calls: 1, errors: 0, ms: 0 };
    if (withWorkflow) untrusted.stages.cfo_workflow.content = 'synthetic-private-marker';
    assert.deepEqual(projectQueryTiming(untrusted), receipt);
  }
});

test('R156-08 MCP wrapper retains older version-1 backend diagnostics with a current control', async () => {
  const f = fixture();
  const { response, body } = await f.request();
  assert.equal(response.status, 200);
  assert.equal(f.counts.verifier, 1);
  assert.equal(body.citations.length, 1);
  for (const withWorkflow of [true, false]) {
    const receipt = version1Receipt(body, withWorkflow);
    const trace = createMcpQueryTiming({ route: 'mcp.brain_think', now: () => 0 });
    let calls = 0;
    await trace.backend(async () => { calls++; return { ...body, timing: receipt }; });
    const result = trace.finish();
    assert.equal(calls, 1);
    assert.equal(result.stages.mcp_backend.calls, 1);
    assert.equal(result.backend.length, 1, 'successful backend diagnostics must be retained');
    assert.deepEqual(result.backend[0], receipt);
  }
});

test('R156-08 operator probe completes all older version-1 Worker responses with a current control', async () => {
  for (const withWorkflow of [true, false]) {
    const f = fixture();
    let calls = 0, keyReads = 0;
    const result = await runQuerySpansProbe({ url: 'https://fixture.invalid', adminKeyFile: 'fixture-key-file' }, {
      now: f.clock.now,
      readKeyFile: async path => { keyReads++; assert.equal(path, 'fixture-key-file'); return f.env.ADMIN_KEY; },
      fetchImpl: async (url, options) => {
        assert.equal(options.headers['X-Admin-Key'] === f.env.ADMIN_KEY, true);
        const route = new URL(url).pathname.split('/').at(-1);
        const { response, body } = await f.request(route, { body: JSON.parse(options.body) });
        calls++;
        assert.equal(response.status, 200);
        assert.ok(body.results.length > 0);
        return Response.json({ ...body, timing: version1Receipt(body, withWorkflow) });
      },
    });
    assert.equal(keyReads, 1);
    assert.ok(calls > 0, 'actual Worker responses reached the probe');
    assert.equal(result.ok, true, 'valid older diagnostics must not stop a successful probe');
    assert.equal(calls, 6);
    assert.equal(f.counts.keyword, 6);
    assert.equal(f.counts.verifier, 3);
    assert.equal(result.samples.length, 6);
    assert.ok(result.samples.every(sample => sample.http_status === 200 && !sample.error));
    assert.ok(result.samples.every(sample => Object.hasOwn(sample.timing.stages, 'cfo_workflow') === withWorkflow));
  }
});

test('real think route records stages after a supported answer and verifier decision', async () => {
  const f = fixture();
  const { response, body } = await f.request();
  assert.equal(response.status, 200);
  assert.equal(f.counts.answer, 1);
  assert.equal(f.counts.verifier, 1);
  assert.equal(body.evidence_gate.supported, true);
  assert.equal(body.citations.length, 1);
  assert.ok(body.timing, 'admin response carries bounded timing');
  // Keyword retrieval starts while the embedding is pending, removing the
  // fixture's formerly serialized 500 ms without changing either stage span.
  assert.equal(body.timing.total_ms, 13100);
  const { stages, models } = body.timing;
  assert.equal(stages.embedding.ms, 800);
  assert.equal(stages.keyword.ms, 1200);
  assert.equal(stages.vector.ms, 700);
  assert.equal(stages.vector_query.ms, 600);
  assert.equal(stages.retrieval.ms, 1500);
  assert.equal(stages.coverage.ms, 500);
  assert.equal(stages.answer_llm.ms, 7000);
  assert.equal(stages.verifier_llm.ms, 4000);
  assert.equal(stages.evidence_gate.ms, 4000);
  assert.ok(stages.authority_lineage.calls >= 2);
  assert.ok(stages.premise_temporal.calls >= 2);
  assert.equal(models.reduce((n, model) => n + model.calls, 0), 3);
  assert.equal(models.find(model => model.stage === 'answer_llm').id, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assertCoherent(body.timing);
});

test('Claude 5.5 timing ids remain recognized and unknown ids stay bounded', () => {
  const timing = createQueryTiming({ route: 'think', now: () => 0 });
  const ids = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
  for (const id of ids) timing.model('answer_llm', 'anthropic', id)();
  timing.model('answer_llm', 'anthropic', 'private-model-label')();
  const receipt = timing.finish();
  assert.deepEqual(receipt.models.map(model => model.id), [...ids, 'unrecognized']);
  assert.ok(receipt.models.every(model => model.calls === 1), 'each model decision was reached');
});

function assertCoherent(timing) {
  assert.match(timing.request_id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(Object.keys(timing.stages), VERSION_1_REQUIRED_STAGES);
  assert.deepEqual(QUERY_STAGES.filter(key => key !== 'cfo_workflow'), VERSION_1_REQUIRED_STAGES);
  const total = Object.values(timing.stages).reduce((n, stage) => n + stage.ms, 0);
  assert.ok(Math.abs(total - timing.overlap_ms - timing.covered_ms) < 0.025);
  assert.ok(Math.abs(timing.covered_ms + timing.unattributed_ms - timing.total_ms) < 0.025);
  assert.ok(timing.overlap_ms >= 0);
  assert.ok(JSON.stringify(timing).length < 4096);
}

test('unified records concurrent retrieval and stored screening without answer-model work', async () => {
  const f = fixture();
  const { body } = await f.request('unified');
  assert.equal(body.results.length, 1);
  assert.equal(f.counts.keyword, 1);
  assert.equal(f.counts.vector, 1);
  assert.equal(f.counts.answer, 0);
  // The matching pages are read before the list of sources, not after it.
  assert.deepEqual(f.clock.events.filter(event => event.stage === 'screening'), [{ stage: 'screening', start: 1500 }]);
  assert.equal(body.timing.total_ms, 2100);
  assert.equal(body.timing.stages.answer_llm.calls, 0);
  assert.equal(body.timing.route, 'unified');
  assertCoherent(body.timing);
});

test('refusal and provider errors retain spans after the actual decisions', async () => {
  for (const options of [{ approve: false }, { answerFails: true }, { verifierFails: true }]) {
    const f = fixture(options);
    const { body } = await f.request();
    assert.equal(f.counts.answer, 1);
    assert.equal(f.counts.verifier, options.answerFails ? 0 : 1);
    assert.equal(body.results.length, 1);
    assert.equal(body.citations.length, 1);
    assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
    const failed = options.answerFails || options.verifierFails;
    assert.equal(body.timing.outcome, 'ok');
    if (failed) {
      const stage = options.answerFails ? 'answer_llm' : 'verifier_llm';
      assert.equal(body.timing.stages[stage].errors, 1);
      assert.equal(body.timing.models.find(model => model.stage === stage).errors, 1);
    }
    assertCoherent(body.timing);
  }
  const control = fixture();
  assert.equal((await control.request()).body.evidence_gate.supported, true);
  assert.equal(control.counts.verifier, 1);
});

test('empty and degraded retrieval retain honest refusals and attempted modality counts', async () => {
  for (const options of [{ empty: true }, { keywordFails: true, vectorFails: true }]) {
    const f = fixture(options);
    const { body } = await f.request();
    assert.equal(f.counts.keyword, 1);
    assert.equal(f.counts.vector, options.vectorFails ? 2 : 1);
    assert.equal(body.timing.stages.vector_query.calls, f.counts.vector);
    assert.equal(body.timing.stages.keyword.errors, options.keywordFails ? 1 : 0);
    assert.equal(body.timing.stages.vector.errors, options.vectorFails ? 1 : 0);
    assert.equal(body.timing.stages.answer_llm.calls, 0);
    assert.equal(body.timing.outcome, 'ok');
    assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
    assertCoherent(body.timing);
  }
  const control = fixture();
  assert.equal((await control.request()).body.citations.length, 1);
});

test('diagnostics are absent for a proxy and unauthorized caller, with admin control', async () => {
  const f = fixture();
  const proxy = await f.request('think', { credential: 'proxy' });
  assert.equal(f.counts.verifier, 1);
  assert.equal(proxy.body.evidence_gate.supported, true);
  assert.equal(Object.hasOwn(proxy.body, 'timing'), false);
  const unauthorized = await f.request('think', { credential: 'none' });
  assert.equal(unauthorized.response.status, 401);
  assert.equal(f.counts.verifier, 1);
  assert.equal(Object.hasOwn(unauthorized.body, 'timing'), false);
  const admin = await f.request();
  assert.equal(f.counts.verifier, 2);
  assert.ok(admin.body.timing);
});

test('early validation errors are timed without inventing retrieval work', async () => {
  const f = fixture();
  const { response, body } = await f.request('think', { body: { q: '' } });
  assert.equal(response.status, 400);
  assert.equal(body.timing.outcome, 'error');
  assert.equal(f.counts.keyword, 0);
  assert.equal(body.timing.stages.retrieval.calls, 0);
  assert.ok((await fixture().request()).body.timing.stages.retrieval.calls > 0);
});

test('actual remote MCP ask uses one backend and keeps diagnostics out of rendered content', async () => {
  for (const approve of [true, false]) {
    const f = fixture({ approve });
    const { response, body } = await f.request('mcp');
    assert.equal(response.status, 200);
    assert.equal(f.counts.auth, 1);
    assert.equal(f.counts.answer, 1);
    assert.equal(f.counts.verifier, 1);
    const timing = body.result._meta.timing;
    assert.equal(timing.route, 'mcp.ask');
    assert.equal(timing.total_ms, 13100);
    assert.equal(timing.stages.mcp_wrapping.calls, 2);
    assert.equal(timing.stages.mcp_wrapping.ms, 0);
    assert.equal(timing.outcome, 'ok');
    assert.ok(body.result.content[0].text.length > 0);
    assert.equal(body.result.content[0].text.includes(timing.request_id), false);
    assertCoherent(timing);
  }
});

test('MCP librarian still answers but cannot receive aggregate admin diagnostics', async () => {
  const f = fixture({ profile: 'librarian' });
  const { body } = await f.request('mcp');
  assert.equal(f.counts.auth, 1);
  assert.equal(f.counts.verifier, 1);
  assert.ok(body.result.content[0].text.includes('seven units'));
  assert.deepEqual(body.result._meta, { fallback_reason: 'document_draft_unverified' });
  assert.ok((await fixture().request('mcp')).body.result._meta.timing);
});

test('remote MCP search and answer errors retain the actual backend spans', async () => {
  const search = fixture();
  const found = await search.request('mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'search', arguments: { query: 'What threshold was recorded?' } } } });
  assert.equal(search.counts.auth, 1);
  assert.equal(search.counts.keyword, 1);
  assert.equal(search.counts.answer, 0);
  assert.equal(found.body.result._meta.timing.route, 'mcp.search');
  assert.deepEqual(search.clock.events.filter(event => event.stage === 'screening'), [{ stage: 'screening', start: 1500 }]);
  assert.equal(found.body.result._meta.timing.total_ms, 2100);
  assert.equal(found.body.result._meta.timing.stages.mcp_wrapping.calls, 2);
  assert.equal(JSON.parse(found.body.result.content[0].text).results.length, 1);
  const failed = fixture({ verifierFails: true });
  const error = await failed.request('mcp');
  assert.equal(failed.counts.verifier, 1);
  assert.notEqual(error.body.result.isError, true);
  assertOwnerEvidence(error.body.result.content[0].text);
  // The reply is the dated reading itself: quoted, cited and marked incomplete.
  const said = error.body.result.content[0].text;
  assert.match(said, /^As of 2026-10-06, the record "Recorded threshold" says: "The release threshold is seven units\." \[1\]\.\n/);
  assert.match(said, /Evidence resolving this check: Answer model or evidence check unavailable\./, 'the failed check is named');
  assert.match(said, /this answer may be incomplete\.$/m);
  assert.match(said, /^\[1\] Recorded threshold · curated · /m);
  // The rule for the reading assistant moved from every reply to the connection's instructions.
  const opened = await fixture().request('mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.match(opened.body.result.instructions,
    /Preserve each citation and evidence limit; an attributed or provisional reading does not approve an unchecked draft\./);
  assert.equal(error.body.result._meta.timing.outcome, 'ok');
  assert.equal(error.body.result._meta.timing.stages.verifier_llm.errors, 1);
  assert.equal(error.body.result._meta.timing.stages.evidence_gate.errors, 1);
  assertCoherent(error.body.result._meta.timing);
});

test('MCP protocol setup retains its existing envelope, with a timed query control', async () => {
  const f = fixture();
  const initialized = await f.request('mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(f.counts.auth, 1);
  assert.ok(initialized.body.result.serverInfo);
  assert.equal(initialized.body.result._meta, undefined);
  assert.equal(f.counts.answer, 0);
  const query = await f.request('mcp');
  assert.equal(f.counts.auth, 2);
  assert.equal(f.counts.answer, 1);
  assert.equal(query.body.result._meta.timing.route, 'mcp.ask');
});

test('clock rollback and invalid clock samples cannot produce negative durations', () => {
  let ms = 100;
  const timing = createQueryTiming({ route: 'think', now: () => ms });
  const end = timing.start('keyword');
  ms = 90; timing.start('vector')();
  ms = NaN; timing.start('coverage')();
  ms = 110; end();
  const receipt = timing.finish();
  assert.equal(receipt.total_ms, 10);
  assert.equal(receipt.stages.keyword.ms, 10);
  assert.equal(receipt.stages.vector.ms, 0);
  assertCoherent(receipt);
});

test('embedding retry counts both actual provider calls and includes the backoff', async () => {
  let ms = 0, calls = 0;
  const timing = createQueryTiming({ route: 'think', now: () => ms });
  const originalTimer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay) => { ms += delay; queueMicrotask(fn); return 1; };
  try {
    const env = { AI: { run: async () => {
      calls++; ms += 10;
      if (calls === 1) throw new Error('synthetic retry');
      return { data: [[0.1]] };
    } } };
    assert.deepEqual(await embedText(env, 'synthetic threshold', timing), [0.1]);
    const receipt = timing.finish();
    assert.equal(calls, 2);
    assert.equal(receipt.stages.embedding.calls, 1);
    assert.equal(receipt.stages.embedding.ms, 320);
    assert.equal(receipt.models[0].calls, 2);
    assert.equal(receipt.models[0].errors, 1);
    assert.equal(receipt.models[0].ms, 20);
    assertCoherent(receipt);
    // A fresh call with the same provider is a successful no-retry control.
    const control = createQueryTiming({ route: 'think', now: () => ms });
    assert.deepEqual(await embedText(env, 'synthetic threshold', control), [0.1]);
    assert.equal(control.finish().models[0].calls, 1);
    assert.equal(control.finish().models[0].errors, 0);
  } finally { globalThis.setTimeout = originalTimer; }
});

test('request-local aggregates account for parallel and nested spans, with no wall-clock dependency', async () => {
  let now = 0;
  const timing = createQueryTiming({ route: 'think', now: () => now });
  const outer = timing.start('retrieval');
  const keyword = timing.start('keyword');
  now = 2;
  const vector = timing.start('vector');
  now = 5; keyword();
  now = 8; vector(); outer();
  now = 11;
  const receipt = timing.finish();
  assert.equal(receipt.covered_ms, 8);
  assert.equal(receipt.overlap_ms, 11);
  assert.equal(receipt.unattributed_ms, 3);
  assertCoherent(receipt);
  assert.notEqual(createQueryTiming().finish().request_id, receipt.request_id);
  const frozen = JSON.stringify(receipt);
  now = 90; vector(true); timing.start('coverage')();
  assert.equal(JSON.stringify(timing.finish()), frozen);
});

test('untrusted labels, identifiers and error text cannot enter timing', async () => {
  const f = fixture({ answerFails: true });
  const { body } = await f.request('think', {
    body: { q: 'synthetic-private-query-marker' }, requestHeaders: { 'X-Request-ID': 'untrusted-request' },
  });
  assert.equal(f.counts.answer, 1);
  assert.equal(body.timing.stages.answer_llm.errors, 1);
  const serialized = JSON.stringify(body.timing);
  for (const forbidden of [f.env.ADMIN_KEY, f.env.RAG_PROXY_KEY, 'synthetic-private-query-marker',
    'untrusted-request', 'synthetic provider failure', 'Recorded threshold', 'curated:fixture']) {
    assert.equal(serialized.includes(forbidden), false);
  }
  const timing = createQueryTiming({ route: 'think', now: () => 10 });
  timing.start('synthetic-private-query-marker')();
  timing.start('__proto__')();
  assert.equal(Object.hasOwn(Object.prototype, 'calls'), false);
  timing.model('answer_llm', 'anthropic', 'untrusted-model')();
  assert.equal(timing.finish().models[0].id, 'unrecognized');
  assert.equal(JSON.stringify(timing.finish()).includes('untrusted-model'), false);
  assertCoherent(timing.finish());
});

test('reviewed Claude 5.5 model ids retain their exact timing labels', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    const timing = createQueryTiming({ route: 'think', now: () => 0 });
    timing.model('answer_llm', 'anthropic', id)();
    const receipt = timing.finish();
    assert.equal(receipt.models.length, 1, `${id} reached the model-label decision`);
    assert.equal(receipt.models[0].id, id);
  }
  const control = createQueryTiming({ route: 'think', now: () => 0 });
  control.model('answer_llm', 'anthropic', 'untrusted-model')();
  assert.equal(control.finish().models[0].id, 'unrecognized');
});

test('thrown and rejected operations count errors and preserve the original failure', async () => {
  const timing = createQueryTiming({ route: 'think', now: () => 0 });
  const failure = new Error('synthetic failure');
  assert.throws(() => measureQueryStage(timing, 'keyword', () => { throw failure; }), error => error === failure);
  await assert.rejects(measureQueryStage(timing, 'vector', async () => { throw failure; }), error => error === failure);
  assert.equal(measureQueryStage(timing, 'keyword', () => 7), 7);
  const receipt = timing.finish();
  assert.equal(receipt.stages.keyword.calls, 2);
  assert.equal(receipt.stages.keyword.errors, 1);
  assert.equal(receipt.stages.vector.calls, 1);
  assert.equal(receipt.stages.vector.errors, 1);
});
