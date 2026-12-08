import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const { postSourceReceipt } = await import(pathToFileURL(resolve(process.env.NOTE_RUNTIME_ROOT ?? '.', 'brain.mjs')));
const receipt = { source: 'fixture_source', run_id: 'fixture_run', kind: 'upload', status: 'ready' };
const conflict = { code: 'source_run_in_progress', source: receipt.source, run_id: receipt.run_id };
function fixture(first, options = {}) {
  let calls = 0, ownership = 0; const waits = [];
  const request = async (_url, init) => {
    calls++; assert.deepEqual(JSON.parse(init.body), receipt);
    const [body, status] = calls === 1 ? first : [{ ...receipt }, 200];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { run: () => postSourceReceipt('https://fixture.invalid', 'synthetic-fixture-key', receipt, request,
    { retryWhileRunning: true, attempts: 3, sleep: async ms => waits.push(ms), assertOwned: () => ownership++, ...options }),
    facts: () => ({ calls, ownership, waits }) };
}
test('exact source and run in-progress conflict retries with ownership checked again', async () => {
  const f = fixture([conflict, 409]); await f.run();
  assert.deepEqual(f.facts(), { calls: 2, ownership: 2, waits: [2000] });
});
for (const [name, body, options = {}] of [
  ['different source', { ...conflict, source: 'fixture_source ' }],
  ['different run', { ...conflict, run_id: ' fixture_run' }],
  ['different code', { ...conflict, code: 'source_kind_conflict' }],
  ['invalid JSON', '{'],
  ['ordinary caller', conflict, { retryWhileRunning: false }],
]) test(`409 ${name} stops at the first actual receipt response`, async () => {
  const f = fixture([body, 409], options);
  await assert.rejects(f.run(), error => error.httpStatus === 409);
  assert.deepEqual(f.facts(), { calls: 1, ownership: 1, waits: [] });
});
test('success with a different kind cannot confirm the opted-in source receipt', async () => {
  const f = fixture([{ ...receipt, kind: 'drive' }, 200]);
  await assert.rejects(f.run(), error => error.httpStatus === 200);
  assert.deepEqual(f.facts(), { calls: 1, ownership: 1, waits: [] });
});
