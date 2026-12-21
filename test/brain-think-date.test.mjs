import test from 'node:test';
import assert from 'node:assert/strict';
import { questionDateWindow, inDateWindow, leadWithDated } from '../components/brain-think-date.mjs';

import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

const QUESTION = 'What was the subject of the Example email in my Gmail on December 20, 2026? Cite that message by subject and date only.';
const NOW = new Date(2026, 11, 20, 8, 40);
const older = ['2026-09-25', '2026-09-25', '2026-11-19', '2026-12-08', '2026-09-28', '2026-11-26',
  '2026-09-03', '2026-08-25', '2026-12-07', '2026-08-25', '2026-11-28', '2026-09-01']
  .map((ts, i) => ({ source: 'gmail', ref: `old-${i}`, title: `Older message ${i}`, ts }));
const dated = [
  { source: 'gmail', ref: 'm-0755', title: 'Earlier that day', ts: '2026-12-20T07:55:32.000Z' },
  { source: 'gmail', ref: 'm-1041', title: 'Example', ts: '2026-12-20T10:41:22.000Z' },
];

test('a dated question ranks the message from that day first and keeps every other row', () => {
  const asked = questionDateWindow(QUESTION, NOW);
  assert.deepEqual(asked, { from: '2026-12-20', to: '2026-12-20' });
  const from = Date.parse(`${asked.from}T00:00:00.000Z`), to = Date.parse(`${asked.to}T23:59:59.999Z`);

  // The reported miss: nothing think ranked falls on the asked day.
  assert.equal(older.some(row => inDateWindow(row, from, to)), false);
  assert.equal(dated.every(row => inDateWindow(row, from, to)), true);

  const ranked = leadWithDated(older, dated);
  assert.equal(ranked[0].ref, 'm-1041');
  assert.equal(ranked[0].question_date_match, true);
  assert.equal(ranked[1].ref, 'm-0755');
  // Answers keep flowing: the older rows all remain, in their original order.
  assert.deepEqual(ranked.slice(2), older);
});

test('the same day is read from the short, ISO and relative forms; an undated question has no window', () => {
  const day = { from: '2026-12-20', to: '2026-12-20' };
  assert.deepEqual(questionDateWindow('the email on Dec 20', NOW), day);
  assert.deepEqual(questionDateWindow('the email on 20th of December', NOW), day);
  assert.deepEqual(questionDateWindow('mail received 2026-12-20', NOW), day);
  assert.deepEqual(questionDateWindow('What arrived in Gmail today?', NOW), day);
  assert.deepEqual(questionDateWindow('What arrived yesterday?', NOW), { from: '2026-12-19', to: '2026-12-19' });
  assert.deepEqual(questionDateWindow('anything on January 5?', NOW), { from: '2026-01-05', to: '2026-01-05' });
  assert.equal(questionDateWindow('What does the lease say about renewal in December 2026?', NOW), null);
  assert.equal(questionDateWindow('What is the newest email?', NOW), null);
  assert.equal(questionDateWindow('Is February 30 a deadline?', NOW), null);
});

const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));

test('dated think leads with the missing message and preserves all twelve citations and the answer', async () => {
  const think = { answer: 'The returned messages are older.', results: older,
    citations: older.map((row, i) => ({ ...row, n: i + 1 })) };
  const answer = JSON.stringify(think.answer), citations = JSON.stringify(think.citations);
  const calls = [];
  const { result: run } = harness({
    PROFILE: 'owner-assistant',
    call: async (path, { body }) => {
      calls.push({ path, body });
      return path === '/api/rag/think' ? think : { results: [older[0], dated.at(-1)] };
    },
  }, 'runTool');
  const reply = await run('brain_think', { q: QUESTION, source: 'gmail', limit: 12 });
  assert.equal(JSON.stringify(reply.answer), answer);
  assert.equal(JSON.stringify(reply.citations), citations);
  assert.deepEqual(calls.map(c => c.path), ['/api/rag/think', '/api/rag/unified']);
  const { from, to, source, q } = calls[1].body;
  assert.equal(source, 'gmail');
  assert.equal(q, QUESTION);
  assert.ok(Date.parse(from) <= Date.parse(dated.at(-1).ts) && Date.parse(to) >= Date.parse(dated.at(-1).ts));
  assert.equal(reply.results[0].ref, dated.at(-1).ref);
  assert.equal(reply.results[0].question_date_match, true);
  assert.equal(reply.results.length, 1);
});

test('a match in either think list skips the extra read, and failed or empty searches preserve the reply', async () => {
  for (const mode of ['citation', 'result', 'empty', 'failed', 'ledger']) {
    const calls = [];
    const think = { answer: 'A reading.', citations: mode === 'citation' ? dated : older,
      results: mode === 'result' ? dated : older, ...(mode === 'ledger' ? { ledger: {} } : {}) };
    const { result: run } = harness({
      PROFILE: 'owner-assistant',
      call: async path => {
        calls.push(path);
        if (path === '/api/rag/think') return think;
        if (mode === 'failed') throw new Error('offline');
        return { results: [] };
      },
    }, 'runTool');
    const reply = await run('brain_think', { q: QUESTION });
    const paths = ['/api/rag/think'];
    if (['empty', 'failed'].includes(mode)) paths.push('/api/rag/unified');
    assert.deepEqual(calls, paths, mode);
    assert.equal(reply.answer, think.answer);
    assert.equal(JSON.stringify(reply.citations), JSON.stringify(think.citations));
    assert.equal(reply.question_date, undefined);
  }
});

test('a calendar-only row from tomorrow cannot suppress the named day in a widened search', async () => {
  const calls = [];
  const { result: run } = harness({
    PROFILE: 'owner-assistant',
    call: async path => {
      calls.push(path);
      return path === '/api/rag/think'
        ? { answer: 'A reading.', results: [{ ts: '2026-12-21' }] }
        : { results: dated };
    },
  }, 'runTool');
  const reply = await run('brain_think', { q: QUESTION });
  assert.deepEqual(calls, ['/api/rag/think', '/api/rag/unified']);
  assert.equal(reply.results[0].question_date_match, true);
});

test('optional dated evidence cannot displace citations in a near-limit MCP reply', async () => {
  const calls = [];
  // SEARCHCAP-1221: the read cap is 20,000 bytes, so near-limit is now 17,500.
  const think = { answer: 'A reading.', citations: [{ ...older[0], lineage: 'x'.repeat(17500) }] };
  const replies = [];
  const { result: handle } = harness({
    PROFILE: 'owner-assistant',
    process: { stdout: { write: line => replies.push(JSON.parse(JSON.parse(line).result.content[0].text)) } },
    call: async path => {
      calls.push(path);
      return path === '/api/rag/think' ? think : { results: dated.map(row => ({ ...row, snippet: 'x'.repeat(3000) })) };
    },
  }, 'handle');
  for (const q of ['Which email arrived?', QUESTION]) {
    await handle({ id: 1, method: 'tools/call', params: { name: 'brain_think', arguments: { q } } });
  }
  assert.deepEqual(calls, ['/api/rag/think', '/api/rag/think', '/api/rag/unified']);
  assert.equal(replies[0].citations[0].lineage.length, 17500);
  assert.equal(replies[1].citations?.[0].lineage?.length, 17500);
  assert.equal(replies[1].answer, think.answer);
});
