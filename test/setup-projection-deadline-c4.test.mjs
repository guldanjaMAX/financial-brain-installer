import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkProductionInstallerFinish } from '../operations/installer-production-journey.mjs';

async function run(t, { known = true, pending = true, completeAt = 610_000, cancelAt = Infinity,
  cited = true, matched = true, removeNoteAt = Infinity } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'c4-projection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'brain.manifest.json');
  const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
  const note = join(dir, 'SETUP-NOTE-PROOF.json'), sourceReceipt = 'c'.repeat(32);
  writeFileSync(manifest, '{}');
  if (known) writeFileSync(note, JSON.stringify({ schema: 1, ...identity, receiptId: sourceReceipt, proof: {
    document_status: 'created', source_status: 'ready', vector_remaining: null,
    contains_customer_data: false, stored_identifiers: false, checked_via: 'deployed_authenticated_ingest',
  } }));

  let time = 0;
  const health = [], answers = [], reviews = [], frames = [];
  const result = await checkProductionInstallerFinish({
    manifest, identity, hostname: 'fixture.invalid',
    input: { revision: 1, finishCheck: { operation: 'd'.repeat(32), files: 'skipped', connection: 'verified',
      answerReceipt: null, fileScope: null } },
    session: {
      run: 'e'.repeat(32),
      sendPresentation: frame => frames.push({ time, ...frame }),
      async askSetup(kind, context, binding, preview) {
        assert.equal(kind, 'answer.check');
        assert.equal(context.sourceReceipt, sourceReceipt);
        assert.equal(preview.sourceReceipt, sourceReceipt);
        assert.equal(preview.answerReceipt, context.answerReceipt);
        assert.equal(preview.binding, binding.digest);
        reviews.push({ time, receipt: context.answerReceipt });
        return matched ? { action: 'matched', value: true } : { action: 'needs-help', value: null };
      },
    },
    health: async () => {
      health.push(time);
      if (time >= removeNoteAt) rmSync(note, { force: true });
      return { reachable: true, projectionPending: pending && time < completeAt, projectionReady: time >= completeAt };
    },
    answer: async () => { answers.push(time); return { cited }; },
    daily: async () => ({ state: 'absent' }), assertSameBrain() {},
    clock: () => time, sleep: async ms => { time += ms; }, cancelled: () => time >= cancelAt,
  });
  return { result, time, health, answers, reviews, frames };
}

test('Finish releases the ten-minute wait and presents the late cited answer for owner review', async t => {
  const f = await run(t);
  const handoff = f.frames.find(frame => frame.checks === 'background');
  assert.equal(handoff.time, 600_000);
  assert.equal(handoff.answerReceipt, null);
  assert.equal(f.health.includes(600_000), false);
  assert.deepEqual(f.answers, [610_000]);
  assert.equal(f.reviews.length, 1);
  assert.equal(f.reviews[0].time, 610_000);
  const done = f.frames.at(-1);
  assert.equal(done.time, 610_000);
  assert.equal(done.operation, handoff.operation);
  assert.equal(done.checks, 'done');
  assert.match(f.reviews[0].receipt, /^[a-f0-9]{32}$/);
  assert.equal(done.answerReceipt, f.reviews[0].receipt);
  assert.equal(f.result.status, 'verified');
});

for (const [name, options, end, background] of [
  ['missing note', { known: false }, 600_000, false],
  ['no authenticated work pending', { pending: false }, 600_000, false],
  ['indexing never finishes', { completeAt: Infinity }, 1_800_000, true],
  ['owner closes during first wait', { cancelAt: 12_500 }, 12_500, false],
  ['owner closes after handoff', { cancelAt: 605_250 }, 605_250, true],
  ['bound note disappears before late readiness', { removeNoteAt: 610_000 }, 610_000, true],
]) test('Finish stays pending when ' + name, async t => {
  const f = await run(t, options);
  assert.ok(f.health.length > 0);
  assert.equal(f.time, end);
  assert.equal(f.frames.some(frame => frame.checks === 'background'), background);
  assert.deepEqual(f.answers, []);
  assert.deepEqual(f.reviews, []);
  assert.equal(f.frames.at(-1).checks, 'timeout');
  assert.equal(f.frames.at(-1).answerReceipt, null);
  assert.deepEqual(f.result.pendingItems, ['first-answer']);
  assert.equal(f.result.status, 'pending');
});

for (const cited of [false, true]) test('a late answer still requires a citation and an owner match: cited=' + cited, async t => {
  const f = await run(t, { cited, matched: false, cancelAt: 615_000 });
  assert.deepEqual(f.answers, [610_000]);
  assert.equal(f.reviews.length, cited ? 1 : 0);
  assert.ok(f.frames.every(frame => frame.answerReceipt === null));
  assert.equal(f.result.status, 'pending');
});
