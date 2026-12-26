// An update ends with one line, "Close Claude and open it again.", and then the
// one thing that needs the owner, or nothing. No terminal, no command and no
// folder. The rows above keep every other open point.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmdUpdate, reportWindowsPublicUpdateComplete } from '../brain.mjs';
import * as checklist from '../operations/owner-checklist.mjs';
import { runOwnerCommand } from '../operations/owner-commands.mjs';
import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import { VERSION } from './fixtures/update-acceptance-1202.mjs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';

const CLOSE = 'Close Claude and open it again.';
const DONE = `Done. Your Brain is now on version ${VERSION} and passed its checks.`;
const SWITCH = 'One switch to turn on: in System Settings > Privacy & Security > Full Disk Access, turn on "Financial Brain Messages". Messages capture then resumes by itself within a minute.';
const GUIDE = 'The technician guide could not be refreshed. Ask your installer to use https://financialbrain.ai/update/agent.md.';
const UNLINKED = 'Claude Code could not connect to your Brain. Ask your installer to reconnect it.';

// A real update with made-up services. Everything it prints is kept in order.
function update(t, { platform = 'darwin', switchOff = false, wired, failures = [], guideFails = false, ...more } = {}) {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } }), printed = [], receipts = [];
  t.mock.method(console, 'log', (...parts) => printed.push(parts.join(' ')));
  t.mock.method(console, 'warn', (...parts) => printed.push(parts.join(' ')));
  if (switchOff) {
    const manifest = f.manifest();
    manifest.corpora.imessage = { enabled: true };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
  }
  const reconcile = f.options.reconcileExistingOwnerAgents;
  delete f.options.reportUpdateFinish; delete f.options.reportUpdateGuidance;
  Object.assign(f.options, {
    platform, sessionFolder: join(f.root, 'Desktop'),
    withBrainLifecycleLockWait: async (_request, task) => task({ assertOwned() {} }),
    reconcileExistingOwnerAgents: async manifest => { const result = await reconcile(manifest); return { ...result, wired: wired ?? result.wired, failures }; },
    installTechnicianSkills: guideFails ? () => { throw new Error('synthetic'); } : () => [{ root: '.claude', status: 'verified' }],
    registerImessageCapture: async () => ({ status: 'unchanged' }),
    imessageRepair: {
      reserve: () => ({ assertOwned() {}, release() {} }), fence: () => null, optedIn: () => true,
      inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
      readWatermark: () => 1, executable: () => '/fixture/Financial Brain Messages',
      run: () => switchOff ? { reason: 'full_disk_access_denied' } : { complete: true, highWater: 1, accepted: 0 },
    }, ...more,
  });
  return { f, printed, receipts, lines: () => printed.join('\n').split(/\r?\n/u) };
}
function endsWith(lines, expected) {
  const at = lines.findIndex(line => /^Close \w+ and open it again\.$/u.test(line));
  assert.ok(at > 0, 'the closing line is printed');
  assert.deepEqual(lines.slice(at), expected);
  assert.doesNotMatch(expected.join('\n'), /\/exit|terminal|folder|&&|[A-Z]:\\/iu);
  return lines.slice(0, at);
}

test('a clean update ends with one line and asks for nothing', async t => {
  const run = update(t);
  await run.f.run();
  const above = endsWith(run.lines(), [CLOSE]);
  assert.ok(above.includes(DONE), 'Done comes first');
  assert.doesNotMatch(run.lines().join('\n'), /One last step|Then ask: check my Brain|If you use Codex|answer rules load there|Next time, open/u);
});

test('an owner with only Codex is told to reopen Codex', async t => {
  const run = update(t, { wired: ['Codex'] });
  await run.f.run();
  endsWith(run.lines(), ['Close Codex and open it again.']);
});

test('one thing that needs the owner follows, and the rows above keep the rest', async t => {
  const run = update(t, { wired: ['Codex'], failures: ['Claude Code'], guideFails: true });
  await run.f.run();
  const above = endsWith(run.lines().map(line => line.replace('Close Codex', 'Close Claude')), [CLOSE, UNLINKED]);
  for (const row of [GUIDE, UNLINKED]) assert.ok(above.includes(row), row);
});

test('the Mac switch is the one thing named, once', async t => {
  const run = update(t, { switchOff: true, guideFails: true });
  await run.f.run();
  const above = endsWith(run.lines(), [CLOSE, SWITCH]);
  assert.ok(above.includes(DONE));
  assert.ok(above.includes(GUIDE), 'the other open point is still listed');
  assert.ok(!above.includes(SWITCH), 'it is not said twice');
});

test('the Windows update ends the same way', () => {
  for (const [settings, done, ending] of [
    [{}, DONE, [CLOSE]],
    [{ figureMismatchOnly: true }, `Done. Your Brain is now on version ${VERSION}.`, [CLOSE]],
    [{ ending: `${CLOSE}\n${UNLINKED}` }, DONE, [CLOSE, UNLINKED]],
  ]) {
    const lines = [];
    reportWindowsPublicUpdateComplete(VERSION, line => lines.push(line), settings);
    assert.deepEqual(lines.join('\n').split('\n'), [done, ...ending]);
  }
});

for (const switchOff of [false, true]) test(`the quiet owner update shows the same words, switch ${switchOff ? 'off' : 'on'}`, async t => {
  const run = update(t, { switchOff }), words = [];
  assert.equal(await runOwnerCommand('owner-update', [], {
    discover: run.f.options.discoverInstalledManifest, checkRuntime: () => true, write: line => words.push(line),
    runUpdate: async path => {
      let completion;
      await cmdUpdate(path, { ...run.f.options, reportUpdateCompletion: receipt => { completion = receipt; } });
      // The real receipt crosses a process boundary.
      return JSON.parse(JSON.stringify(completion));
    },
  }), 0);
  assert.equal(words.at(-1), `SHOW THE OWNER: ${CLOSE}${switchOff ? ' ' + SWITCH : ''}`);
  assert.equal(words.join('\n').split('One switch to turn on').length - 1, switchOff ? 1 : 0);
});

test('only a row the owner can act on is named, the most pressing first', () => {
  const say = (...rows) => checklist.ownerUpdateEnding({ rows }).split('\n').slice(1);
  const bank = 'Bank access needs attention. Say "Help with my Brain" in Claude.', mail = 'Needs you: Gmail: Open Connections in your Brain and choose Reconnect.';
  assert.deepEqual(say(), []);
  assert.deepEqual(say(`✔ Version ${PREVIOUS_VERSION}`, 'Catching up: Gmail: still reading. Say "Help with my Brain" in Claude.', 'Search indexing is still in progress.'), []);
  assert.deepEqual(say('CLAUDE.md was not refreshed. Your notes were left untouched. The earlier file was kept at C:\\Owner\\notes.',
    'The Brain folder itself is in Downloads. Its private account annotations can be tidied away or synced.'), [], 'no folder at the end');
  assert.deepEqual(say(bank, mail), [mail]);
  assert.deepEqual(say(bank, mail, UNLINKED), [UNLINKED]);
  assert.deepEqual(say(GUIDE, bank), [bank]);
  assert.deepEqual(say(GUIDE), [GUIDE]);
});

test('the technician guide relays the same closing words', () => {
  const guide = readFileSync(new URL('../skills/financial-brain-technician/SKILL.md', import.meta.url), 'utf8');
  assert.ok(guide.includes(`"${CLOSE}"`));
  assert.doesNotMatch(guide, /Please close Claude fully|reopen the assistant in the same Brain folder/u);
});
