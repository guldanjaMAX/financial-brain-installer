import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installerDigest } from '../operations/installer-session.mjs';
import { runProductionInstallerJourney } from '../operations/installer-production-journey.mjs';

test('exact folder approval is durable before an interrupted first load and is reused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'c4-folder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'brain.manifest.json'), selectedFolder = join(dir, 'documents');
  const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
  const revision = 1, folderIdentity = 'c'.repeat(64), accountId = '0'.repeat(32);
  const choices = { revision, folderSelection: { mode: 'selected' } }, build = 'synthetic';
  const choicesDigest = installerDigest({ schema: 2, build, revision, choices, folderIdentity });
  writeFileSync(manifest, '{}');
  writeFileSync(join(dir, 'CREATE-STARTED.json'), JSON.stringify({ schema: 2, identity: { ...identity, accountId },
    arguments: [null, null, null, null, null, null, selectedFolder], choices, folderIdentity, build, choicesDigest }));

  const input = { revision, selectedFolder, identity: { accountId }, scopeDigest: 'd'.repeat(64), costRevision: 'e'.repeat(64) };
  const approvalPath = join(dir, 'SETUP-FOLDER-PROOF.json');
  const readApproval = () => JSON.parse(readFileSync(approvalPath, 'utf8'));
  const binding = costRevision => installerDigest({ ...identity, folderIdentity, choicesDigest, costRevision });
  const reviews = [], loads = [], delays = [];
  let identities = 0;
  const options = {
    manifest, identity, hostname: 'fixture.invalid', input,
    session: { run: 'f'.repeat(32), sendPresentation() {}, async askSetup(kind, context) {
      assert.equal(kind, 'source.review');
      reviews.push(context.costRevision);
      return { action: 'approve', value: true };
    } },
    health: async () => ({ reachable: true, projectionReady: true, firstFilesStored: true }),
    drain: async () => ({ confirmed_this_run: 1 }), connection: async () => ({ ready: false }),
    google: async () => ({ status: 'pending' }), daily: async () => ({ state: 'absent' }),
    assertSameBrain: () => { identities++; },
    retrySleep: async ms => { delays.push(ms); },
    async ingest(path, folder, limit) {
      loads.push({ path, folder, limit, approval: readApproval() });
      if (loads.length <= 3) throw Error('synthetic interruption');
      return { created: 1, updated: 0, unchanged: 0, skipped: 0, docs_refused: 0, installerFilesRemaining: 0 };
    },
  };

  await runProductionInstallerJourney(options);
  assert.deepEqual(reviews, [input.costRevision]);
  assert.deepEqual(delays, [2000, 4000]);
  assert.ok(identities > 0);
  const proof = readApproval();
  assert.equal(proof.manifestIdentity, identity.manifestIdentity);
  assert.equal(proof.brainIdentity, identity.brainIdentity);
  assert.equal(proof.proof.scopeDigest, binding(input.costRevision));
  const attempt = { path: manifest, folder: selectedFolder, limit: '3', approval: proof };
  assert.deepEqual(loads, [attempt, attempt, attempt], 'each read uses the exact approval already on disk');

  const resumed = await runProductionInstallerJourney(options);
  assert.deepEqual(reviews, [input.costRevision], 'reopening after the interrupted retries reuses the approval');
  assert.deepEqual(loads.slice(3), [attempt]);
  assert.ok(!resumed.pendingItems.includes('first-files'), 'the approved batch finished on restart');
  const files = JSON.parse(readFileSync(join(dir, 'SETUP-FILES-PROOF.json'), 'utf8'));
  assert.equal(files.proof.scopeDigest, proof.proof.scopeDigest);
  assert.equal(files.proof.accepted, 1);
  await assert.rejects(runProductionInstallerJourney({ ...options, input: { ...input, selectedFolder: dir } }),
    /INSTALLER_FOLDER_CHANGED/);
  assert.equal(loads.length, 4, 'the parent folder was never read');

  const changedCost = '1'.repeat(64);
  await runProductionInstallerJourney({ ...options, input: { ...input, costRevision: changedCost } });
  assert.deepEqual(reviews, [input.costRevision, changedCost]);
  const renewed = readApproval();
  assert.notEqual(renewed.receiptId, proof.receiptId);
  assert.equal(renewed.proof.scopeDigest, binding(changedCost));
  assert.deepEqual(loads.slice(4), [{ ...attempt, approval: renewed }]);

  // A replaced approval during backoff must stop the next read.
  let interruptedLoads = 0;
  const lastCost = '2'.repeat(64);
  await assert.rejects(runProductionInstallerJourney({ ...options, input: { ...input, costRevision: lastCost },
    ingest: async () => { interruptedLoads++; throw Error('synthetic interruption'); },
    retrySleep: async () => writeFileSync(approvalPath, JSON.stringify(proof)),
  }), /INSTALLER_FOLDER_CHANGED/);
  assert.deepEqual(reviews, [input.costRevision, changedCost, lastCost]);
  assert.equal(interruptedLoads, 1);
});
