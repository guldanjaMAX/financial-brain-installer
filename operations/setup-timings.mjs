// Optional local diagnostics. No paths, provider output, identifiers or error text enter a receipt.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

export const SETUP_TIMING_STEPS = Object.freeze([
  'verify', 'storage', 'd1', 'r2', 'vectorize', 'vectorize-metadata', 'migrations', 'migration',
  'deployment', 'worker-build', 'worker-upload', 'index-schedule', 'secrets', 'secret-write', 'readiness',
  'worker-inventory', 'writer-pause', 'first-files-load', 'first-index',
]);
const context = new AsyncLocalStorage();
const count = value => Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
const stamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 9999999999999 ? value : 0;

function append(directory, receipt) {
  // A diagnostic must never follow a link or overwrite another local file.
  for (let cursor = resolve(directory);;) {
    const stat = lstatSync(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const path = join(directory, 'SETUP-TIMINGS.jsonl');
  try {
    const prior = lstatSync(path);
    if (!prior.isFile() || prior.isSymbolicLink() || prior.nlink !== 1) return;
  } catch (error) { if (error.code !== 'ENOENT') return; }
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size >= 1048576) return;
    writeFileSync(fd, JSON.stringify(receipt) + '\n');
  } finally { closeSync(fd); }
}

export function setupTimingLine(receipt) {
  const { attempt, span, parent, step, startMs, endMs, elapsedMs, items, status } = receipt;
  // Short, fixed grammar: survives console suppression in both numbered-kit child paths.
  return `Setup timing ${attempt} ${span} ${parent} ${step} ${startMs} ${endMs ?? '-'} ${elapsedMs ?? '-'} ${items ?? '-'} ${status}\n`;
}

function terminal(receipt) {
  // A closed pipe must throw synchronously into record's optional-sink catch, never emit an unhandled stream error.
  writeSync(2, setupTimingLine(receipt));
}

export async function withSetupTimings(directory, action, options = {}) {
  if (context.getStore()) return action();
  let attempt;
  try { attempt = randomBytes(8).toString('hex'); } catch { return action(); }
  const recorder = { attempt, next: 0, now: options.now ?? Date.now,
    monotonic: options.monotonic ?? (() => performance.now()), emit: options.emit ?? terminal,
    write: options.write ?? (receipt => append(directory, receipt)) };
  return context.run({ recorder, parent: 0 }, action);
}

export async function setupTimingStep(step, items, action, resultCount) {
  const active = context.getStore();
  if (!active || !SETUP_TIMING_STEPS.includes(step)) return action();
  const { recorder, parent } = active;
  if (recorder.next >= 100000) return action();
  let span, startMs, started;
  try {
    span = ++recorder.next;
    startMs = stamp(recorder.now()); started = recorder.monotonic();
  } catch { return action(); }
  const record = (status, result) => {
    // Each sink and clock is optional; diagnostics cannot change setup's result or thrown error.
    try {
      let observed = count(items);
      if (status === 'done' && resultCount) { try { observed = count(resultCount(result)); } catch {} }
      const receipt = { schema: 1, attempt: recorder.attempt, span, parent, step, startMs,
        endMs: status === 'running' ? null : stamp(recorder.now()),
        elapsedMs: status === 'running' ? null : count(Math.max(0, Math.round(recorder.monotonic() - started))),
        items: observed, status };
      try { recorder.write(receipt); } catch {}
      try { recorder.emit(receipt); } catch {}
    } catch {}
  };
  record('running');
  try {
    const result = await context.run({ recorder, parent: span }, action);
    record('done', result);
    return result;
  } catch (error) { record('failed'); throw error; }
}
