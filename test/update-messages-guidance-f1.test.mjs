import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateFixture } from './fixtures/update-completion-1202.mjs';

const UNLINKED = 'Claude Code could not connect to your Brain. Ask your installer to reconnect it.';
const UNCHECKED = 'Brain service connections could not be verified. Say "Help with my Brain" in Claude.';
const FDA_LINE = 'One switch to turn on: in System Settings > Privacy & Security > Full Disk Access, turn on "Financial Brain Messages". Messages capture then resumes by itself within a minute.';

for (const mode of ['assistant_not_ready', 'selfcheck_unverified', 'exit_code_set']) {
  for (const platform of ['darwin', 'win32', 'linux']) {
    for (const reason of ['full_disk_access_denied', 'capture_unverified']) {
      test(`Messages guidance completion fallback: ${mode}/${platform}/${reason}`, async t => {
        const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
        const manifest = f.manifest();
        manifest.corpora.imessage = { enabled: true };
        writeFileSync(f.manifestPath, JSON.stringify(manifest));
        const output = [], completions = [];
        let released = false, scheduled = 0, refreshed = 0, secretReads = 0;
        const previousExitCode = process.exitCode;
        const reconcile = f.options.reconcileExistingOwnerAgents;
        t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
        Object.assign(f.options, {
          platform,
          withBrainLifecycleLockWait: async (_request, task) => {
            try { return await task({ assertOwned() {} }); } finally { released = true; }
          },
          reconcileExistingOwnerAgents: async (...args) => {
            refreshed++;
            const result = await reconcile(...args);
            return mode === 'assistant_not_ready' ? { wired: [], failures: ['Claude Code'] } : result;
          },
          registerImessageCapture: async () => ({ status: 'unchanged' }),
          reportUpdateCompletion: result => { completions.push(result); output.push(result.message); },
          reportUpdateGuidance: message => output.push(message),
          imessageRepair: {
            reserve: () => {
              assert.equal(released, true, 'capture runs after the update lease');
              return { assertOwned() {}, release() {} };
            },
            fence: () => null, optedIn: () => true,
            inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
            readWatermark: () => 1, executable: () => '/fixture/Financial Brain Messages',
            run: () => { scheduled++; return { reason }; },
          },
        });
        if (mode === 'selfcheck_unverified') {
          f.options.selfcheckReaders = {
            bank: async () => [], sources: async () => [],
            secrets: async () => { secretReads++; if (secretReads > 1) throw new Error('Synthetic unavailable check'); return ['ADMIN_KEY']; },
            claude: async () => ({ present: false }),
          };
          f.options.selfcheckCheckpointOptions = { directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {} };
        }
        try {
          if (mode === 'exit_code_set') process.exitCode = 1;
          await f.run();
        } finally {
          process.exitCode = previousExitCode;
        }
        assert.ok(f.events.includes('health:exact') && f.events.includes('acceptance'), 'real update decisions reached');
        assert.equal(refreshed, 1, 'assistant completion decision reached');
        if (mode === 'selfcheck_unverified') {
          assert.equal(secretReads, 2, 'before and after self-check evidence read');
          assert.equal(completions[0]?.status, 'attention', 'completed update retains the unavailable advisory check');
          assert.equal(completions[0]?.updateComplete, true);
          assert.match(completions[0]?.message, /Your update is in\. The remaining checks will run again after the next daily refresh/u);
        }
        assert.equal(scheduled, platform === 'darwin' ? 1 : 0, 'only Mac checks capture');
        assert.equal(completions.length, mode === 'selfcheck_unverified' ? 1 : 0, 'expected completion branch reached');
        const expected = platform === 'darwin' && reason === 'full_disk_access_denied';
        assert.equal(output.join('\n').split(FDA_LINE).length - 1, expected ? 1 : 0);
        const restartIndex = output.findIndex(line => line.startsWith('Close Claude and open it again.'));
        if (mode !== 'exit_code_set') {
          assert.ok(restartIndex >= 0, 'restart guidance decision reached');
          assert.equal(output.at(-1), `Close Claude and open it again.${expected ? '\n' + FDA_LINE : '\n' + (mode === 'assistant_not_ready' ? UNLINKED : UNCHECKED)}`);
        } else assert.equal(restartIndex, -1, 'existing exit code still withholds restart completion');
      });
    }
  }
}
