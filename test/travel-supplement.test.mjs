import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { questionDateWindow } from '../components/brain-think-date.mjs';

const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const pcNow = new Date(2027, 1, 1, 11, 0);
const row = (ref, ts) => ({ ref, ts, title: 'Synthetic ' + ref, source:'gmail', date_reliable:true });
const answer = 'A dated reading with coverage.';
const older = row('old', '2027-01-01T00:00:00Z');

async function read(q, window, first, extra) {
  const calls = [];
  const { result: run } = harness({
    PROFILE: 'owner-assistant',
    questionDateWindow: text => questionDateWindow(text, pcNow),
    call: async (path, { body }) => {
      calls.push({ path, body });
      if (path === '/api/rag/think') return { answer, time_window:window, results:[first], citations:[first] };
      return { results:extra };
    },
  }, 'runTool');
  const reply = await run('brain_think', { q, source:'gmail' });
  assert.equal(reply.answer, answer);
  assert.equal(reply.citations[0].ref, first.ref);
  return { reply, calls };
}

for (const [when, day, next] of [['today','2027-01-31','2027-02-01'], ['yesterday','2027-01-30','2027-01-31']]) {
  const window = { from:day+'T07:00:00.000Z', to:next+'T06:59:59.999Z', time_zone:'America/Phoenix', basis:'question' };
  test(when + ' uses only the Brain day for extra mail even with a PC on Feb 1', async () => {
    const { reply, calls } = await read('Linden mail ' + when, window, older, [
      row('prior',day+'T06:59:59.999Z'), row('start',window.from), row('end',window.to), row('later',next+'T07:00:00.000Z'),
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.from, window.from);
    assert.equal(calls[1].body.to, window.to);
    assert.equal(reply.question_date.from, day);
    assert.deepEqual([...reply.results.filter(r => r.question_date_match).map(r => r.ref)], ['end','start']);
  });
  test(when + ' cannot be suppressed by the PC day', async () => {
    const { reply, calls } = await read('Linden mail ' + when, window, row('later', next+'T07:01:00Z'), [row('target',window.from)]);
    assert.equal(calls.length, 2);
    assert.equal(reply.results[0].ref, 'target');
  });
}

test('fall-back day covers both 01:30s and never retries an existing matching citation', async () => {
  const window = { from:'2027-11-07T04:00:00.000Z', to:'2027-11-08T04:59:59.999Z',
    time_zone:'America/New_York', basis:'question' };
  const rows = [row('first','2027-11-07T05:30:00Z'), row('second','2027-11-07T06:30:00Z')];
  const { reply, calls } = await read('Linden mail today', window, older, rows);
  assert.equal(calls.length, 2);
  assert.deepEqual([...reply.results.filter(r => r.question_date_match).map(r => r.ref)], ['second','first']);
  const matched = await read('Linden mail today', window, rows[1], []);
  assert.deepEqual(matched.calls.map(c => c.path), ['/api/rag/think']);
});

test('bad zone metadata cannot prevent the original reading', async () => {
  const { calls, reply } = await read('Linden mail today', { basis:'question', time_zone:'Invalid/Zone',
    from:'2027-01-31T07:00:00.000Z', to:'2027-02-01T06:59:59.999Z' }, older, []);
  assert.equal(calls.length, 2);
  assert.equal(reply.answer, answer);
  assert.equal(reply.question_date, undefined);
});
