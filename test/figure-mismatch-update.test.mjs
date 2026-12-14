import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.UPDREPLAY_SELFCHECK_MODULE ?? 'operations/answer-selfcheck.mjs';
const { readAnswerSelfcheck } = await import(pathToFileURL(resolve(modulePath)));

const checkedAt = '2026-12-08T19:00:00Z';
const figure = { pass: false, difference: 'large', confidence: 'Medium', coverage: 'limited', reason_code: 'FIGURE_MISMATCH' };
const missing = { pass: false, difference: 'unknown', coverage: 'incomplete', reason_code: 'ENGINE_INCOMPLETE' };
const keys = { pass: false, difference: 'unknown', reason_code: 'RESULT_KEYS_MISMATCH' };

async function check({ overrides = {}, document = true, invalid = false } = {}) {
  const notes = [], calls = [];
  const result = await readAnswerSelfcheck({
    baseUrl: () => 'https://update-fixture.example.invalid', resolveKey: () => 'synthetic-test-value', perQuestion: true,
    recordNote: async note => { notes.push(note); return { event_id: `evt_${'a'.repeat(32)}` }; },
    request: async (_url, init) => {
      const { question } = JSON.parse(init.body);
      assert.ok(question >= 1 && question <= 10);
      calls.push(question);
      return Response.json({ protocol: invalid && question === 10 ? 99 : 2, checked_at: checkedAt,
        document: question === 1 ? document : null, money: [{ question, pass: true, difference: 'none',
          confidence: 'High', coverage: 'verified', reason_code: 'CHECK_OK', ...overrides[question] }] });
    },
  });
  assert.deepEqual(calls, Array.from({ length: 10 }, (_, i) => i + 1), 'all ten receipt decisions were reached');
  return { ...result, notes };
}

test('the paired-transfer mismatch can finish an update while the answer check stays failed', async () => {
  const result = await check({ overrides: { 1: figure, 2: figure, 6: figure, 9: { ...figure, difference: 'small' } } });
  assert.equal(result.passed, false);
  assert.equal(result.figureMismatchOnly, true);
  assert.deepEqual(result.lines, ['A money check needs an installer review. A local support note has been saved.']);
  assert.deepEqual(result.notes.map(row => row.question), [1, 2, 6, 9]);
  assert.deepEqual(result.diagnostics.filter(row => row.status === 'fail').map(row => row.reason_code), Array(4).fill('FIGURE_MISMATCH'));
});

test('a movement the comparison could not settle leaves the check pending with no review line or support mismatch', async () => {
  const unsettled = { pass: false, difference: 'unknown', confidence: 'Low', coverage: 'incomplete',
    reason: 'movement_unsettled', reason_code: 'FIGURE_UNAVAILABLE' };
  const result = await check({ overrides: Object.fromEntries([1, 2, 5, 6, 8, 9].map(question => [question, unsettled])) });
  assert.equal(result.state, 'not_finished');
  assert.equal(result.passed, false);
  assert.notEqual(result.figureMismatchOnly, true);
  assert.deepEqual(result.lines, ['Some answer checks are not complete yet. A local support note has been saved. ' +
    'The independent comparison could not settle how a movement between accounts is counted. ' +
    'Run doctor after the next daily refresh; a pending automatic repair retries this check itself.']);
  assert.deepEqual(result.diagnostics.filter(row => row.status === 'fail'), []);
  assert.deepEqual(result.diagnostics.filter(row => row.status === 'not-checked').map(row => row.reason_code), Array(6).fill('FIGURE_UNAVAILABLE'));
  // One real difference beside it still wins.
  const mixed = await check({ overrides: { 1: unsettled, 2: figure } });
  assert.equal(mixed.state, 'mismatch');
  assert.deepEqual(mixed.lines, ['A money check needs an installer review. A local support note has been saved.']);
});

test('the clean receipt still fully passes', async () => {
  const result = await check();
  assert.equal(result.passed, true);
  assert.notEqual(result.figureMismatchOnly, true);
  assert.deepEqual(result.lines, ['Answer checks completed.']);
});

for (const [name, scenario] of Object.entries({
  'missing document citation': { overrides: { 1: figure }, document: false },
  'incomplete engine read': { overrides: { 1: figure, 2: missing } },
  'different result keys': { overrides: { 1: figure, 2: keys } },
  'empty coverage on a differing figure': { overrides: { 1: { ...figure, coverage: 'no_records' } } },
  'unknown confidence on a differing figure': { overrides: { 1: { ...figure, confidence: 'unknown' } } },
  'contradictory pass flag': { overrides: { 1: { ...figure, pass: true } } },
  'malformed protocol': { overrides: { 1: figure }, invalid: true },
})) {
  test(name + ' stays blocking', async () => {
    const result = await check(scenario);
    assert.equal(result.passed, false);
    assert.notEqual(result.figureMismatchOnly, true);
  });
}


test('figure-only Windows completion says Done without claiming passed checks', async () => {
  const { reportWindowsPublicUpdateComplete } = await import('../brain.mjs');
  const lines = [];
  reportWindowsPublicUpdateComplete('0.4.46', line => lines.push(line), { figureMismatchOnly: true });
  assert.deepEqual(lines, [
    'Done. Your Brain is now on version 0.4.46.',
    'Please close Claude fully and open it again.',
  ]);
});
