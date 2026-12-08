// TEST continuation coverage runs once through this existing registered suite.
import './setup-keepgoing-1208.test.mjs';
import assert from 'node:assert/strict';
import './setup-diagnostics-c6.test.mjs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { test } from 'node:test';

import { pathToFileURL, fileURLToPath } from 'node:url';
const root = path.resolve(process.env.NOTE_RUNTIME_ROOT ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const sourcePath = path.resolve(process.env.FINISH_CHECKS_SOURCE ?? path.join(root, 'operations/installer-production-journey.mjs'));
const scratch = path.resolve(process.env.NOTE_TEST_SCRATCH ?? path.join(root, 'out/finish-checks-scratch'));
fs.mkdirSync(scratch, { recursive: true });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const diagnosticEnvironment = process.env;
const { checkProductionInstallerFinish } = await import(pathToFileURL(sourcePath).href);

async function runCase({ note = true, answerMode = 'cited', matched = true, reachable = true,
  projectionReady = true, cancelAt = Infinity, diagnosticBlocked = false, diagnosticsEnabled = true,
  promptMode = 'reply' } = {}) {
  diagnosticEnvironment.BRAIN_SETUP_FINISH_DIAGNOSTICS = diagnosticsEnabled ? '1' : '';
  const directory = fs.mkdtempSync(path.join(scratch, 'case-'));
  const manifest = path.join(directory, 'brain.manifest.json');
  const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
  const scope = 'c'.repeat(64), operation = 'd'.repeat(32);
  const receipt = proof => ({ schema: 1, ...identity, receiptId: 'e'.repeat(32), proof });
  fs.writeFileSync(manifest, '{}');
  fs.writeFileSync(path.join(directory, 'SETUP-FILES-PROOF.json'), JSON.stringify(receipt({
    scopeDigest: scope, accepted: 1, skipped: 0, refused: 0, remaining: 0, complete: true,
  })));
  if (note) fs.writeFileSync(path.join(directory, 'SETUP-NOTE-PROOF.json'), JSON.stringify(receipt({
    document_status: 'created', source_status: 'ready', vector_remaining: null,
    contains_customer_data: false, stored_identifiers: false, checked_via: 'deployed_authenticated_ingest',
  })));
  const diagnosticPath = path.join(directory, 'SETUP-FINISH-CHECKS.json');
  if (diagnosticBlocked) fs.mkdirSync(diagnosticPath);
  let time = 0, healthCalls = 0, answerCalls = 0, promptCalls = 0, identityChecks = 0;
  const presentations = [], breadcrumbs = [];
  const snapshot = () => {
    if (fs.existsSync(diagnosticPath) && !diagnosticBlocked) {
      breadcrumbs.push(JSON.parse(fs.readFileSync(diagnosticPath, 'utf8')));
    }
  };
  let result, failure;
  try {
    try { result = await checkProductionInstallerFinish({ manifest, identity, hostname: 'fixture.invalid',
      input: { revision: 1, finishCheck: { operation, files: 'indexed', connection: 'verified',
        answerReceipt: null, fileScope: scope } },
      session: { run: 'f'.repeat(32), sendPresentation: value => presentations.push(value),
        askSetup: async kind => { assert.equal(kind, 'answer.check'); promptCalls++; snapshot();
          if (promptMode === 'throw') throw new Error('synthetic host prompt failure');
          return { action: matched ? 'matched' : 'decline', value: matched }; } },
      health: async () => { healthCalls++; snapshot();
        return { reachable, projectionReady, firstFilesStored: true }; },
      answer: async () => { answerCalls++; snapshot();
        if (answerMode === 'error') throw new Error('synthetic transport failure');
        return { cited: answerMode === 'cited' }; },
      assertSameBrain: () => { identityChecks++; },
      daily: async () => ({ state: 'absent' }),
      clock: () => time, sleep: async ms => { time += ms; }, cancelled: () => time >= cancelAt,
    }); } catch (error) { failure = error; }
    const diagnostic = !diagnosticBlocked && fs.existsSync(diagnosticPath)
      ? JSON.parse(fs.readFileSync(diagnosticPath, 'utf8')) : null;
    return { result, failure, presentations, diagnostic, breadcrumbs, healthCalls, answerCalls, promptCalls, identityChecks };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function pendingAnswer(value) {
  // Negative outcomes must prove that the actual decision point was reached.
  assert.ok(value.healthCalls > 0);
  assert.ok(value.identityChecks > 0);
  assert.equal(value.result.status, 'pending');
  assert.equal(value.result.finishAllowed, true);
  assert.deepEqual(Array.from(value.result.pendingItems), ['first-answer']);
  assert.equal(value.presentations.at(-1).files, 'indexed');
  assert.equal(value.presentations.at(-1).connection, 'verified');
  assert.equal(value.presentations.at(-1).checks, 'timeout');
}

test('same timeout facts arise from absent note and uncited answer', async () => {
  const absent = await runCase({ note: false });
  const uncited = await runCase({ answerMode: 'uncited' });
  pendingAnswer(absent); pendingAnswer(uncited);
  assert.equal(absent.answerCalls, 0);
  assert.ok(uncited.answerCalls > 0);
  assert.equal(uncited.promptCalls, 0);
  assert.equal(JSON.stringify(absent.result), JSON.stringify(uncited.result));
});

test('indexed and verified persist after later health becomes unreachable', async () => {
  const value = await runCase({ reachable: false });
  pendingAnswer(value);
  assert.equal(value.answerCalls, 0);
});

test('cancellation is also presented as timeout by the supplied module', async () => {
  const value = await runCase({ answerMode: 'uncited', cancelAt: 20_000 });
  pendingAnswer(value);
  assert.equal(value.healthCalls, 1);
});

test('cited answer plus matched owner reply completes the real loop', async () => {
  const value = await runCase();
  assert.equal(value.healthCalls, 1); assert.equal(value.answerCalls, 1); assert.equal(value.promptCalls, 1);
  assert.equal(value.result.status, 'verified');
  assert.equal(value.presentations.at(-1).checks, 'done');
});

for (const [name, options, expected] of [
  ['absent note', { note: false }, { noteValid: false, answerStatus: 'not-called', healthReachable: true, projectionReady: true }],
  ['uncited answer', { answerMode: 'uncited' }, { noteValid: true, answerStatus: 'uncited' }],
  ['answer exception', { answerMode: 'error' }, { noteValid: true, answerStatus: 'error' }],
  ['unmatched owner reply', { matched: false }, { noteValid: true, answerStatus: 'unmatched' }],
  ['later health loss', { reachable: false }, { noteValid: true, answerStatus: 'not-called', healthReachable: false }],
  ['deferred note projection pending', { projectionReady: false }, { noteValid: true, answerStatus: 'not-called', projectionReady: false }],
]) test(`diagnostic distinguishes ${name} without payloads`, async () => {
  const value = await runCase(options);
  pendingAnswer(value);
  assert.ok(value.diagnostic, 'missing finish gate diagnostic');
  assert.equal(value.diagnostic.schema, 1);
  assert.equal(value.diagnostic.operationDigest, digest({ operation: 'd'.repeat(32) }));
  assert.equal(value.diagnostic.checks, 'timeout');
  assert.equal(value.diagnostic.healthCalls, value.healthCalls);
  assert.equal(value.diagnostic.answerCalls, value.answerCalls);
  for (const [key, expectedValue] of Object.entries(expected)) assert.equal(value.diagnostic[key], expectedValue, key);
  const allowed = ['schema','operationDigest','checks','phase','healthCalls','answerCalls',
    'healthReachable','projectionReady','firstFilesStored','noteValid','answerStatus','noteReadReason','noteIdentityDigest'];
  assert.ok(Object.keys(value.diagnostic).every(key => allowed.includes(key)));
  if (Object.hasOwn(value.diagnostic, 'noteReadReason')) {
    assert.equal(value.diagnostic.noteReadReason, options.note === false ? 'missing' : 'valid');
    assert.equal(value.diagnostic.noteIdentityDigest, digest({ manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) }));
  }
  const encoded = JSON.stringify(value.diagnostic);
  for (const forbidden of ['fixture.invalid', 'synthetic', 'manifestIdentity', 'brainIdentity', 'sourceReceipt', 'question', 'stack']) {
    assert.equal(encoded.includes(forbidden), false);
  }
  assert.ok(value.breadcrumbs.some(item => item.phase === 'health'), 'health await not observed');
  if (value.answerCalls) assert.ok(value.breadcrumbs.some(item => item.phase === 'answer'), 'answer await not observed');
  if (value.promptCalls) assert.ok(value.breadcrumbs.some(item => item.phase === 'owner-match'), 'owner match await not observed');
});

test('throwing host prompt preserves propagation and records the awaited boundary', async () => {
  const value = await runCase({ promptMode: 'throw' });
  assert.equal(value.failure?.message, 'synthetic host prompt failure');
  assert.equal(value.result, undefined);
  assert.equal(value.healthCalls, 1); assert.equal(value.answerCalls, 1); assert.equal(value.promptCalls, 1);
  assert.ok(value.diagnostic, 'missing finish gate diagnostic');
  assert.equal(value.diagnostic.phase, 'owner-match');
  assert.equal(value.diagnostic.answerStatus, 'cited');
});

test('diagnostics default to no writes and preserve the owner presentation', async () => {
  const enabled = await runCase();
  const disabled = await runCase({ diagnosticsEnabled: false });
  assert.equal(disabled.diagnostic, null);
  assert.equal(JSON.stringify(disabled.result), JSON.stringify(enabled.result));
  // Random answer/operation tokens are bound in the existing production path.
  const fields = value => value.presentations.map(({ operation, answerReceipt, ...rest }) => rest);
  assert.equal(JSON.stringify(fields(disabled)), JSON.stringify(fields(enabled)));
  assert.equal(disabled.healthCalls, 1); assert.equal(disabled.answerCalls, 1); assert.equal(disabled.promptCalls, 1);
});

test('diagnostic I/O failure cannot block a correctly matched Finish', async () => {
  const value = await runCase({ diagnosticBlocked: true });
  assert.equal(value.result.status, 'verified');
  assert.equal(value.healthCalls, 1); assert.equal(value.promptCalls, 1);
});
