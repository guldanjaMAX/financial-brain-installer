import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { questionDateWindow } from '../components/brain-think-date.mjs';

const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const fixed = new Date(2027, 0, 14, 11);
for (const q of ['records', 'records today', 'records yesterday']) {
  test(q + ' returns the provisional answer after a single network timeout', async () => {
    const paths = [], timers = [], aborted = [];
    let offline = true;
    const { result:run } = harness({
      PROFILE:'owner-assistant',
      createBrainCredentialResolver: () => ({ redact:s => s }),
      questionDateWindow: text => questionDateWindow(text, fixed),
      setTimeout(fn, delay) {
        timers.push(delay);
        if (offline) queueMicrotask(fn);
      },
      fetchWithBrainCredential: async (_, url, { signal }) => {
        paths.push(new URL(url).pathname);
        if (!offline) return Response.json({ answer:'Records available again.', citations:[], results:[] });
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          aborted.push(signal.aborted);
          reject(signal.reason);
        }, { once:true }));
      },
    }, 'runTool');
    const first = await run('brain_think', { q });
    assert.equal(first.transport_code, 'MCP_TIMEOUT');
    assert.equal(first.confidence.percent, 0);
    assert.match(first.answer, /incomplete[\s\S]*Coverage:[\s\S]*Missing or counted twice:[\s\S]*Estimates:[\s\S]*How to check:/);
    assert.doesNotMatch(first.answer, /Confidence:|\d+%/);
    assert.deepEqual(paths, ['/api/rag/think']);
    // Ordinary reads, including dated ones, share the 80-second answer budget.
    assert.deepEqual(timers, [80_000]);
    assert.deepEqual(aborted, [true]);
    offline = false;
    const second = await run('brain_think', { q:'records' });
    assert.equal(second.answer, 'Records available again.');
    assert.deepEqual(paths, ['/api/rag/think','/api/rag/think']);
  });
}
