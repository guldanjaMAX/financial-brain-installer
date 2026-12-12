import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { updateFixture } from './fixtures/update-completion-1202.mjs';

for (const assistantReady of [true, false]) {
  test(`Route A completion carries Messages authorization when the assistant is ${assistantReady ? 'ready' : 'pending'}`, async t => {
    const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
    const manifest = f.manifest();
    manifest.corpora.imessage = { enabled: true };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    const completions = [];
    const guidance = [];
    let captureChecks = 0;
    let assistantChecks = 0;
    const reconcile = f.options.reconcileExistingOwnerAgents;
    t.mock.method(console, 'log', () => {});
    Object.assign(f.options, {
      platform: 'darwin',
      reconcileExistingOwnerAgents: async (...args) => {
        assistantChecks++;
        const result = await reconcile(...args);
        return assistantReady ? result : { wired: [], failures: ['Claude Code'] };
      },
      registerImessageCapture: async () => ({ status: 'unchanged' }),
      reportUpdateCompletion: result => completions.push(result),
      reportUpdateGuidance: message => guidance.push(message),
      imessageRepair: {
        reserve: () => ({ assertOwned() {}, release() {} }),
        fence: () => null,
        optedIn: () => true,
        inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
        readWatermark: () => 1,
        executable: () => '/fixture/Financial Brain Messages',
        run: () => { captureChecks++; return { reason: 'full_disk_access_denied' }; },
      },
    });
    await f.run();
    assert.ok(f.events.includes('acceptance') && f.events.includes('health:exact'));
    assert.equal(assistantChecks, 1, 'reached the assistant readiness decision');
    assert.equal(captureChecks, 1, 'reached the Messages authorization decision');
    assert.equal(completions.length, 1);
    assert.equal(completions[0].status, assistantReady ? 'verified' : 'attention');
    const [result, messages] = completions[0].message.split('\n');
    assert.match(result, /Your Brain is now on version/u);
    if (assistantReady) assert.match(result, /passed its checks/u);
    else assert.doesNotMatch(result, /passed its checks/u);
    assert.match(messages, /Full Disk Access, turn on "Financial Brain Messages"/u);
    assert.ok(!guidance.some(line => line.includes('Full Disk Access')));
  });
}
