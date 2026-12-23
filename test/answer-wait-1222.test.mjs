// How long does the assistant on the owner's computer wait for the Brain, and
// what does it hear when the Brain is busy? The clock is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Acceptance } from '../acceptance.mjs';
import { INSTALL_SMOKE_QUESTION } from '../worker/src/lib/document-answer-reading.js';
import { withOwnerCorrections } from '../worker/src/lib/save-anything.js';
import { slowBrain } from '../worker/test/helpers/slow-brain-fixture.mjs';
import { KEY, VERSION, profileFetch, questions } from './fixtures/update-acceptance-1202.mjs';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const BUSY = 'Your Brain is busy right now and could not finish looking. ' +
  'That does not mean there is nothing there. Please ask again in a few minutes.';
const QUESTION = 'What did the roofer say about the leak?';
const DAY_QUESTION = 'What did the roofer say on December 3, 2026?';
const RECORD = { source: 'drive', ref: 'note-1', title: 'Roofer call notes', ts: '2026-11-19', snippet: 'The flashing is loose.' };
const DATED = { ...RECORD, ref: 'note-2', title: 'Roofer visit', ts: '2026-12-03' };
const answered = { answer: 'A reading.', results: [RECORD], citations: [{ ...RECORD, n: 1 }] };
const busy = { answer: `${BUSY} The search did not finish.`, results: [], citations: [], degraded: 'retrieval',
  degraded_reason: 'bounded-keyword-recovery-failed', gaps: [{ type: 'no_results', detail: 'The brain has nothing on this query.' }],
  answer_contract: { version: 1, kind: 'document', rung: 4 } };
const failed = { results: [], degraded: 'retrieval', degraded_reason: 'keyword-and-vector-query-failed', status: 'search_unavailable' };

// Each reply is [seconds it takes, what comes back]; the last one repeats.
function assistant(...replies) {
  const start = Date.parse('2026-12-22T17:00:00Z'), calls = [];
  let now = start;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const { result: run } = harness({
    PROFILE: 'owner-assistant', Date: Clock, wait: async ms => { now += ms; },
    call: async (path, { body, timeoutMs = 120_000 } = {}) => {
      const [seconds, reply] = replies[Math.min(calls.length, replies.length - 1)];
      calls.push({ path, body, limit: timeoutMs / 1000 });
      now += Math.min(seconds * 1000, timeoutMs);
      if (seconds * 1000 >= timeoutMs) throw new Error('aborted');
      return structuredClone(reply);
    },
  }, 'runTool');
  return { run, calls, seconds: () => (now - start) / 1000 };
}

test('a question or a search waits 80 seconds at most; money and the installer keep their 120', async () => {
  for (const [name, args, limit] of [
    ['brain_think', { q: QUESTION }, 80], ['brain_search', { q: QUESTION }, 80],
    ['brain_think', { q: INSTALL_SMOKE_QUESTION }, 120],
    ['brain_think', { q: 'What do my QuickBooks Desktop reports say for November 2026?' }, 120],
    ['brain_money_query', { preset: 'accounts' }, 120],
  ]) {
    const { run, calls } = assistant([1, answered]);
    await run(name, args).catch(() => {});
    assert.equal(calls[0]?.limit, limit, `${name} ${args.q ?? ''}`);
  }
});

test('a busy Brain costs one wait and is never told as "nothing there"', async () => {
  for (const [name, q] of [['brain_think', QUESTION], ['brain_think', DAY_QUESTION], ['brain_search', QUESTION]]) {
    const { run, calls, seconds } = assistant([41, busy]);
    const reply = await run(name, { q });
    assert.equal(calls.length, 1, `${name}: no second wait for the same words`);
    assert.equal(seconds(), 41);
    assert.ok(reply.note.startsWith(BUSY), reply.note);
    assert.match(reply.note, /Do NOT report this as the brain having nothing/);
    assert.doesNotMatch(reply.note, /no match|nothing recorded/i);
    if (name === 'brain_think') assert.ok(!reply.gaps.some(gap => gap.type === 'no_results'));
  }
});

test('a failed search is repeated after a quick failure only, inside the same minute', async () => {
  const quick = assistant([2, failed], [3, { results: [RECORD] }]);
  assert.equal((await quick.run('brain_search', { q: QUESTION })).results.length, 1);
  assert.equal(quick.calls.length, 2);
  assert.equal(quick.calls[1].body.read_plan, 'bounded_keyword');
  assert.ok(quick.calls[1].limit <= 55 - 2);

  const slow = assistant([30, failed]);
  const reply = await slow.run('brain_search', { q: QUESTION });
  assert.equal(slow.calls.length, 1);
  assert.equal(slow.seconds(), 30);
  assert.match(reply.note, /could not be completed/);

  const stuck = assistant([2, failed], [500, failed]);
  await stuck.run('brain_search', { q: QUESTION });
  assert.ok(stuck.seconds() <= 55, `the owner waited ${stuck.seconds()} seconds`);
});

test('a day that was not found is looked up while there is time, and named when there is none', async () => {
  const unread = /^Records for 2026-12-03 could not be looked up separately just now\..*from 2026-12-03 and to 2026-12-03\./;
  const soon = assistant([20, answered], [3, { results: [DATED] }]);
  const found = await soon.run('brain_think', { q: DAY_QUESTION });
  assert.equal(found.results[0].ref, 'note-2');
  assert.doesNotMatch(found.note, unread);
  assert.equal(soon.calls[1].limit, 15);

  const none = assistant([20, answered], [3, { results: [] }]);
  assert.doesNotMatch((await none.run('brain_think', { q: DAY_QUESTION })).note || '', unread, 'that day was looked up');

  const late = assistant([52, answered]);
  const reply = await late.run('brain_think', { q: DAY_QUESTION });
  assert.equal(late.calls.length, 1);
  assert.equal(reply.answer, answered.answer, 'the reading itself stays');
  assert.match(reply.note, unread);

  const stuck = assistant([20, answered], [500, failed]);
  assert.match((await stuck.run('brain_think', { q: DAY_QUESTION })).note, unread);
  assert.ok(stuck.seconds() <= 35, `the owner waited ${stuck.seconds()} seconds`);
});

test('from the question to the words of the assistant: a database that hangs costs less than a minute', async t => {
  const brain = slowBrain(t, { busy: [[0.6, 600]] });
  const { result: run } = harness({ PROFILE: 'owner-assistant', Date, wait: async ms => { await brain.clock.finish(brain.clock.sleep(ms)); },
    call: async (path, { body }) => (await brain.ask(body.q, { route: path.split('/').at(-1), body })).body }, 'runTool');
  const reply = await run('brain_think', { q: 'What did the roofer say about the Maple house on November 19, 2026?' });
  assert.ok(brain.clock.seconds() <= 55, `the owner waited ${brain.clock.seconds()} seconds`);
  assert.ok(reply.note.startsWith(BUSY), reply.note);
});

test('the check after an update asks again when the owner\'s corrections could not be read', async () => {
  let asked = 0;
  const { fetchImpl } = profileFetch({ healthyRetrieval: true });
  const suite = new Acceptance({ base: 'https://brain.example.invalid', adminKey: KEY, expectVersion: VERSION,
    manifest: { brain: { version: VERSION }, infrastructure: { cloudflare: { storage: 'd1' } }, safety: { daily_llm_spend_cap_usd: 1 } },
    sleepImpl: async () => {}, transientRetrievalAsWarnings: true,
    fetchImpl: async (url, init) => {
      const response = await fetchImpl(url, init);
      if (new URL(url).pathname !== '/api/rag/think' || asked++) return response;
      return Response.json(await withOwnerCorrections({ STORAGE: 'd1', DB: {} }, await response.json(), { targetIds: ['drive:note-1'] }));
    } });
  await suite.run({ probes: questions, installState: { schema_version: 75, gate_version: 4, product_version: VERSION } });
  assert.equal(asked, 2, 'the busy moment is asked once more');
  assert.equal(suite.results.find(row => row.name === 'think response contract'), undefined);
  assert.ok(suite.documentAnswerVerified);
});
