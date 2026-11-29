import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshDailyBankFeed } from '../operations/bank-feed-daily.mjs';

const sliceLimit = 120_000;
const start = Date.UTC(2026, 0, 1);

async function runBank({ sliceTimes, deadline, fail = false, emptySliceTime = 0 }) {
  let now = start;
  const slices = [];
  const statusTimeouts = [];
  const result = await refreshDailyBankFeed({
    base: 'https://brain.invalid',
    now: () => now,
    deadline,
    async request(url, _options, { timeoutMs }) {
      if (!url.endsWith('/sync')) statusTimeouts.push(timeoutMs);
      if (url.endsWith('/health')) return { ok: true, json: async () => ({ status: 'ok' }) };
      if (url.endsWith('/status')) return { ok: true, json: async () => ({ configured: true, connections: [] }) };
      assert.match(url, /\/api\/bank-feed\/sync$/);
      const duration = sliceTimes[slices.length];
      slices.push({ startedAt: now, timeoutMs });
      if (fail) return { ok: false };
      now += duration ?? emptySliceTime;
      const items = duration === undefined ? [] : [{ ok: true }];
      return { ok: true, json: async () => ({ ran: items.length, items }) };
    },
  });
  return { result, slices, statusTimeouts, elapsed: now - start };
}

test('full-length slices stop at the default twenty-minute budget', async () => {
  const { result, slices, elapsed } = await runBank({ sliceTimes: Array(32).fill(sliceLimit) });
  assert.equal(slices.length, 10);
  assert.equal(elapsed, 20 * 60_000);
  assert.equal(result.ran, 10);
  assert.equal(result.complete, false);
});

test('fast slices still drain the queue and confirm bank health', async () => {
  const { result, slices } = await runBank({ sliceTimes: [1, 1] });
  assert.equal(slices.length, 3);
  assert.equal(result.ran, 2);
  assert.equal(result.complete, true);
});

test('an absolute deadline prevents a slice from starting without its full timeout', async () => {
  const deadline = start + sliceLimit + 1;
  const { result, slices } = await runBank({ sliceTimes: [sliceLimit], deadline });
  assert.deepEqual(slices, [{ startedAt: start, timeoutMs: sliceLimit }]);
  assert.equal(result.complete, false);
});

test('an exhausted budget reports a stable code and message', async () => {
  const { result, slices, statusTimeouts } = await runBank({ sliceTimes: [], deadline: start });
  assert.equal(result.reason_code, 'bank_time_budget_exhausted');
  assert.equal(result.message, 'The bank check used its time budget.');
  assert.equal(result.complete, false);
  assert.equal(slices.length, 0);
  assert.equal(statusTimeouts.length, 0);
});

test('health readback uses only the time left after syncing', async () => {
  const { result, statusTimeouts } = await runBank({
    sliceTimes: [sliceLimit],
    deadline: start + 2 * sliceLimit + 1,
    emptySliceTime: sliceLimit,
  });
  assert.equal(result.complete, true);
  assert.deepEqual(statusTimeouts, [30_000, 30_000, 1, 1]);
});

test('an empty queue completes in one slice', async () => {
  const { result, slices } = await runBank({ sliceTimes: [] });
  assert.equal(slices.length, 1);
  assert.equal(result.ran, 0);
  assert.equal(result.complete, true);
});

test('a first-slice error preserves the existing partial result', async () => {
  const { result, slices } = await runBank({ sliceTimes: [], fail: true });
  assert.equal(slices.length, 1);
  assert.deepEqual(result, {
    ran: 0,
    complete: false,
    overdue_detected: 0,
    message: 'The scheduled bank sync could not complete. Review Access > Banks; the overdue warning remains open.',
    bank_status: { worker_status: 'ok', configured: true, connections: [] },
  });
});
