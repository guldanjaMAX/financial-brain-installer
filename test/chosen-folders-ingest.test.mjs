import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdIngestLocal } from '../brain.mjs';
import * as ingest from '../ingest/run.mjs';
import { captureChosenRootBinding, chosenSourceForBinding } from '../ingest/chosen-root.mjs';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';
import worker from '../worker/src/index.js';
import { coverageGapReport, sourceInventory } from '../worker/src/lib/store-d1.js';
import { computeAnswerConfidence } from '../worker/src/lib/confidence.js';

const at = '2026-12-09T21:00:00.000Z';
globalThis.fetch = () => assert.fail('the original-family proof uses only injected in-memory storage');
async function fixture(t, { partial = false, waiting = false, split = false, unsupported = true, previewChanged = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  t.mock.method(console, 'log', () => {}); t.mock.method(console, 'warn', () => {});
  const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'chosen-ingest-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'chosen'); fs.mkdirSync(root);
  fs.writeFileSync(join(root, 'record.txt'), split ? Array.from({ length: 14000 }, (_, index) =>
    `Project entry ${index}: the reviewed schedule and approved budget were recorded for the current delivery.\n`).join('')
    : 'The selected project has a documented schedule, a reviewed budget, and a recorded delivery date.');
  if (waiting) fs.writeFileSync(join(root, 'waiting.txt'), 'Synthetic cloud-only bytes must not be read.');
  if (unsupported) fs.writeFileSync(join(root, 'unsupported.bin'), 'Unsupported bytes must not be read.');
  const binding = captureChosenRootBinding(root), source = chosenSourceForBinding(binding);
  const manifest = { brain: { domain: 'synthetic.invalid' }, corpora: { chosen_folders: { version: 1, enabled: true,
    roots: [{ path: root, source, binding }] } }, safety: { credential_scanner: { enabled: true } } };
  const path = join(scratch, 'manifest.json'); fs.writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
  const store = ingestPlanStore(); t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: 'synthetic-receipt-key', SESSION_SIGNING_KEY: 'synthetic-proof' };
  const receipts = [], sends = [], decisions = [];
  const state = { version: 1, done: {}, skipped: {} };
  let ordinal = 0;
  const post = async (_base, _key, receipt) => {
    receipts.push(receipt);
    const response = await worker.fetch(new Request('https://synthetic.invalid/api/admin/brain/source-receipt', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY }, body: JSON.stringify(receipt),
    }), env, { waitUntil() {} });
    assert.equal(response.status, 200, 'the real Worker receipt route accepted the measured run');
  };
  const cloudMetadata = { platform: 'darwin', readMetadata(path) { decisions.push(basename(path));
    return { flags: waiting && basename(path) === 'waiting.txt' ? 0x40000000 : 0 }; } };
  const options = { chosenRoot: manifest.corpora.chosen_folders.roots[0], cloudMetadata,
    ...(previewChanged ? { chosenFolderPreviews: { [source]: '0'.repeat(64) } } : {}),
    withSourceIngestLock: (_input, action) => action({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state),
      saveState: (_path, next) => Object.assign(state, structuredClone(next)) }),
    resolveBaseUrl: async () => 'https://synthetic.invalid', resolveAdminKey: () => 'synthetic-unused',
    postSourceReceipt: post, listStoredSourceFamilies: store.inventory, removalPlanRequest: store.request,
    removalPlanRuntime: () => 'synthetic-runtime', reportBacklog: async () => {},
    sendBatches: async ({ groups, onResult }) => {
      let created = 0, refused = 0;
      for (const group of groups) for (const item of group) {
        sends.push(item.envelope.source_id);
        const status = partial && ++ordinal === 2 ? 'refused' : 'created';
        if (status === 'created') { store.put(`${item.envelope.source_type}:${item.envelope.source_id}`, item.envelope.metadata); created++; }
        else refused++;
        onResult(item, { status });
      }
      return { created, updated: 0, unchanged: 0, refused, failed: 0 };
    },
  };
  const result = await cmdIngestLocal(manifest, path, { path: root, source }, options);
  return { result, env, receipts, sends, decisions, source, state, store };
}

test('chosen ingestion counts one fully accepted original despite several envelopes and records unsupported omissions', async t => {
  const f = await fixture(t, { split: true });
  assert.ok(f.sends.length > 1, 'the real splitter and batch path reached multiple parts');
  assert.equal(f.result.original_files.candidates, 1); assert.equal(f.result.original_files.accepted, 1);
  assert.equal(f.result.original_files.not_accepted, 0);
  assert.equal(f.result.original_files.count.unsupported_files, 1);
  assert.ok(f.receipts.at(-1).unread_inputs.count > 0, 'the unsupported original remains missing evidence');
  assert.equal(f.store.calls.apply, 0, 'the nonempty family review never deletes owner data');
});

test('waiting files keep their own count and never enter extraction or the outgoing batch', async t => {
  const f = await fixture(t, { waiting: true });
  assert.ok(f.decisions.includes('waiting.txt'), 'the placeholder reached the real availability decision');
  assert.equal(f.sends.length, 1); assert.equal(f.sends.some(path => path.includes('waiting')), false);
  assert.equal(f.result.waiting_for_cloud, 1); assert.equal(f.result.original_files.count.waiting_files, 1);
  assert.equal(f.result.original_files.accepted, 1); assert.equal(f.result.complete, false);
  assert.equal(f.receipts.at(-1).walk_complete, false);
});

test('the first real source run cannot substitute a different file inventory for the approved count', async t => {
  const f = await fixture(t, { previewChanged: true, unsupported: false });
  assert.ok(f.decisions.includes('record.txt'), 'a nonempty candidate reached the real bound walker');
  assert.equal(f.result.held, true); assert.equal(f.result.reason_code, 'chosen_preview_changed');
  assert.equal(f.sends.length, 0); assert.equal(f.receipts.length, 1); assert.equal(f.receipts[0].status, 'error');
  assert.equal(Object.keys(f.state.done).length, 0); assert.equal(f.store.calls.apply, 0);
});

test('partial family acceptance is zero accepted originals and cannot leave an internally High answer', async t => {
  const f = await fixture(t, { split: true, partial: true, unsupported: false });
  assert.ok(f.sends.length > 1, 'the storage decision reached a real multi-part family');
  assert.equal(f.result.original_files.accepted, 0); assert.equal(f.result.original_files.not_accepted, 1);
  assert.equal(Object.hasOwn(f.state.done, 'record.txt'), false);
  assert.equal(f.store.calls.apply, 0);
  const approvedDocs = ['one', 'two', 'three'].map(ref => ({ ref, source: f.source, ts: at,
    date_reliable: true, text_reliable: true, text_source: 'native', snippet: 'Synthetic checked evidence.',
    lineage: { status: 'known', family_tokens: [`synthetic-${ref}`] } }));
  assert.equal(computeAnswerConfidence({ approvedDocs }).band, 'High');
  const coverage = await coverageGapReport(f.env, { now: Date.parse(at), allowedSources: [f.source] });
  assert.ok(coverage.gaps.length > 0);
  assert.ok(computeAnswerConfidence({ approvedDocs, gaps: coverage.gaps }).percent < 90);
  const inventory = (await sourceInventory(f.env, { now: Date.parse(at) })).rows.find(row => row.name === f.source);
  assert.equal(inventory.receipt.latest_run.outcome, 'failed');
});
