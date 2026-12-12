import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { walk, prepare, readApprovedLocalFile, splitOversized } from '../ingest/run.mjs';
import { captureChosenRootBinding, summarizeChosenWalk } from '../ingest/chosen-root.mjs';
import { previewChosenFolders } from '../operations/chosen-folders.mjs';

globalThis.fetch = () => assert.fail('the chosen-folder reader must not contact a provider');
const cloudMetadata = { platform: 'darwin', readMetadata: () => ({ flags: 0 }) };
function fixture(t, name = 'chosen') {
  const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'chosen-reader-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'selected-parent', name); fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'record.txt'), 'The selected project has a documented schedule, a reviewed budget, and a recorded delivery date.');
  return { scratch, root, binding: captureChosenRootBinding(root) };
}
function traceReads(t) {
  const original = fs.readSync; let reads = 0;
  t.mock.method(fs, 'readSync', (...args) => { reads++; return original(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { count: () => reads, reset: () => { reads = 0; } };
}
for (const mode of ['ancestor', 'root']) test(`${mode} replacement holds the reached nonempty reader before any byte read`, async t => {
  const f = fixture(t), reads = traceReads(t);
  const before = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata });
  assert.equal(before.files.length, 1); assert.ok((await prepare(before.files[0], { sourceName: 'synthetic' })).envelope);
  assert.ok(reads.count() > 0, 'the actual data-fork reader was reached before the mutation');
  if (mode === 'ancestor') {
    const other = join(f.scratch, 'unticked', 'chosen'); fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(join(other, 'record.txt'), 'An unselected sibling must never be opened.');
    fs.renameSync(dirname(f.root), `${dirname(f.root)}-saved`); fs.symlinkSync(dirname(other), dirname(f.root));
  } else {
    fs.renameSync(f.root, `${f.root}-saved`); fs.mkdirSync(f.root);
    fs.writeFileSync(join(f.root, 'record.txt'), 'A replacement root must never be opened.');
  }
  reads.reset();
  const after = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata });
  assert.equal(after.files.length, 0); assert.equal(after.complete, false);
  assert.ok(after.skipped.some(skip => skip.reason_code === 'chosen_root_identity_changed'));
  assert.throws(() => readApprovedLocalFile(before.files[0], { maxBytes: 1024 }), { code: 'CHOSEN_ROOT_IDENTITY_CHANGED' });
  assert.equal(reads.count(), 0);
});

test('a root changed during enumeration discards the whole root plan', t => {
  const f = fixture(t); let decisions = 0;
  const metadata = { platform: 'darwin', readMetadata(path) {
    if (basename(path) === 'record.txt' && decisions++ === 0) {
      fs.renameSync(f.root, `${f.root}-saved`); fs.mkdirSync(f.root);
      fs.writeFileSync(join(f.root, 'record.txt'), 'The replacement must never be read.');
    }
    return { flags: 0 };
  } };
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata: metadata });
  assert.ok(decisions > 0, 'the real enumerated candidate reached availability classification');
  assert.equal(result.files.length, 0); assert.equal(result.complete, false);
});

test('a content revision after count is held before the descriptor reads any bytes', t => {
  const f = fixture(t), reads = traceReads(t);
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata });
  assert.equal(result.files.length, 1);
  fs.writeFileSync(result.files[0].full, 'The same inode now holds a changed and newly revised original.');
  assert.throws(() => readApprovedLocalFile(result.files[0], { maxBytes: 1024 }), { code: 'LOCAL_FILE_IDENTITY_CHANGED' });
  assert.equal(reads.count(), 0);
});

test('a redirect at open is rejected by descriptor identity before any byte read', t => {
  const f = fixture(t), reads = traceReads(t);
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata });
  assert.equal(result.files.length, 1, 'the saved file decision was reached');
  const other = join(f.scratch, 'unticked', 'chosen'); fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(join(other, 'record.txt'), 'An unselected replacement must never be opened for reading.');
  const originalOpen = fs.openSync; let opened = 0;
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (path === result.files[0].full && opened++ === 0) {
      fs.renameSync(dirname(f.root), `${dirname(f.root)}-saved`); fs.symlinkSync(dirname(other), dirname(f.root));
    }
    return originalOpen(path, ...args);
  });
  syncBuiltinESMExports();
  assert.throws(() => readApprovedLocalFile(result.files[0], { maxBytes: 1024 }), { code: 'LOCAL_FILE_IDENTITY_CHANGED' });
  assert.equal(opened, 1, 'the real descriptor-open decision was reached after the swap');
  assert.equal(reads.count(), 0);
});

for (const provider of ['GoogleDrive-synthetic', 'Box-synthetic', 'Dropbox', 'OneDrive-synthetic']) test(`${provider} counts mostly dataless originals without downloading them`, async t => {
  const f = fixture(t, provider), reads = traceReads(t);
  for (let index = 0; index < 9; index++) fs.writeFileSync(join(f.root, `waiting-${index}.txt`), 'Synthetic cloud placeholder bytes must not be read.');
  fs.writeFileSync(join(f.root, 'unsupported.bin'), 'Unsupported original bytes must not be read.');
  let decisions = 0;
  const result = walk(f.root, { firstRun: true, chosenRootBinding: f.binding,
    cloudMetadata: { platform: 'darwin', readMetadata(path) { decisions++; return { flags: basename(path).startsWith('waiting-') ? 0x40000000 : 0 }; } } });
  const count = summarizeChosenWalk(result, f.binding);
  assert.ok(decisions >= 11, 'every provider-style namespace reached metadata classification');
  assert.equal(count.files_now, 1); assert.equal(count.waiting_files, 9); assert.equal(count.unsupported_files, 1);
  assert.equal(count.exact, true); assert.equal(reads.count(), 0, 'counting opens no originals');
  assert.ok((await prepare(result.files[0], { sourceName: 'synthetic' })).envelope);
  assert.ok(reads.count() > 0, 'the resident original remains readable');
});

test('metadata uncertainty and cloud-only folders are counted as unknown coverage', t => {
  const f = fixture(t); const missing = join(f.root, 'waiting-folder'); fs.mkdirSync(missing);
  let decisions = 0;
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata: { platform: 'darwin', readMetadata(path) {
    decisions++; return { flags: path === missing ? 0x40000000 : 0 };
  } } });
  const count = summarizeChosenWalk(result, f.binding);
  assert.ok(decisions > 0); assert.equal(count.files_now, 1); assert.equal(count.waiting_folders, 1);
  assert.equal(count.exact, false); assert.equal(count.lower_bound, true);
});

for (const directory of [false, true]) test(`unavailable ${directory ? 'folder' : 'file'} metadata is never a confirmed download wait`, t => {
  const f = fixture(t), reads = traceReads(t), unknown = join(f.root, directory ? 'unavailable-folder' : 'unavailable.txt');
  if (directory) fs.mkdirSync(unknown); else fs.writeFileSync(unknown, 'Synthetic bytes must stay unread.');
  let unavailableDecisions = 0;
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata: { platform: 'darwin', readMetadata(path) {
    if (path === unknown) { unavailableDecisions++; throw new Error('synthetic metadata unavailable'); }
    return { flags: 0 };
  } } });
  const count = summarizeChosenWalk(result, f.binding);
  assert.ok(unavailableDecisions > 0, 'the actual unavailable-metadata decision was reached');
  assert.equal(count.files_now, 1); assert.equal(count.waiting_files, 0); assert.equal(count.waiting_folders, 0);
  assert.equal(count.metadata_waiting_files, directory ? 0 : 1);
  assert.equal(count.metadata_waiting_folders, directory ? 1 : 0);
  assert.equal(count.exact, false); assert.equal(count.lower_bound, true); assert.equal(reads.count(), 0);
});

test('known private and hidden exclusions never inflate the cloud-waiting file count', async t => {
  const f = fixture(t), reads = traceReads(t);
  for (const name of ['.hidden.txt', '_private-record.txt']) fs.writeFileSync(join(f.root, name), 'Excluded placeholder bytes.');
  fs.mkdirSync(join(f.root, '_private-folder'));
  let decisions = 0;
  const result = walk(f.root, { chosenRootBinding: f.binding, privatePrefixes: ['_private'],
    cloudMetadata: { platform: 'darwin', readMetadata(path) {
      decisions++; const name = basename(path);
      return { flags: name.startsWith('_private') || name === '.hidden.txt' ? 0x40000000 : 0 };
    } } });
  const count = summarizeChosenWalk(result, f.binding);
  assert.ok(decisions > 0 && result.scannedEntries > 0, 'real placeholder metadata and policy decisions were reached');
  assert.equal(count.files_now, 1); assert.equal(count.waiting_files, 0); assert.equal(count.waiting_folders, 0);
  assert.equal(count.exact, true); assert.equal(reads.count(), 0);
  assert.ok((await prepare(result.files[0], { sourceName: 'synthetic' })).envelope);
  assert.ok(reads.count() > 0, 'the permitted original still reaches the content reader');
});

test('complete counts exceed 2,000 entries while ordinary roots keep their first-pass ceiling', t => {
  const f = fixture(t, 'Dropbox');
  for (let index = 0; index < 2100; index++) fs.writeFileSync(join(f.root, `entry-${index}.txt`), 'A synthetic original.');
  const ordinary = walk(f.root, { firstRun: true, cloudMetadata });
  assert.equal(ordinary.scannedEntries, 2000); assert.equal(ordinary.bounded, true);
  const result = walk(f.root, { firstRun: true, chosenRootBinding: f.binding, cloudMetadata });
  const count = summarizeChosenWalk(result, f.binding);
  assert.equal(count.files_now, 2101); assert.equal(result.scannedEntries, 2101); assert.equal(count.exact, true);
});

test('the time cap returns an explicit lower bound after reaching enumeration', async t => {
  const f = fixture(t); for (let index = 0; index < 100; index++) fs.writeFileSync(join(f.root, `entry-${index}.txt`), 'A synthetic original.');
  const path = join(f.scratch, 'manifest.json'); fs.writeFileSync(path, JSON.stringify({ corpora: {}, safety: {} }));
  let clock = 0;
  const plan = await previewChosenFolders(path, { contract: 'chosen-folders-v1', mode: 'pick', operation: 'replace', paths: [f.root], count_budget_ms: 12 },
    { platform: 'darwin', cloudMetadata, now: () => clock++ });
  assert.ok(plan.counts[0].scanned_entries > 0, 'the time cap was reached inside an actual walk');
  assert.equal(plan.count.time_cap_hit, true); assert.equal(plan.count.exact, false);
  assert.match(plan.count.display, /^at least \d+$/u); assert.equal(plan.ready, false);
});

test('a nested choice reads no unticked sibling, follows no file links, and keeps private prefixes', async t => {
  const f = fixture(t); const sibling = join(dirname(f.root), 'unticked'); fs.mkdirSync(sibling);
  fs.writeFileSync(join(sibling, 'sentinel.txt'), 'Unselected original.');
  fs.symlinkSync(join(sibling, 'sentinel.txt'), join(f.root, 'linked.txt'));
  fs.linkSync(join(sibling, 'sentinel.txt'), join(f.root, 'hardlinked.txt'));
  const privateRoot = join(f.root, '_private'); fs.mkdirSync(privateRoot); fs.writeFileSync(join(privateRoot, 'sentinel.txt'), 'Private original.');
  const result = walk(f.root, { chosenRootBinding: f.binding, privatePrefixes: ['_private'], cloudMetadata });
  assert.deepEqual(result.files.map(file => file.rel), ['record.txt']);
  assert.ok(result.skipped.length >= 3); assert.equal(summarizeChosenWalk(result, f.binding).files_now, 1);
  assert.ok((await prepare(result.files[0], { sourceName: 'synthetic' })).envelope);
});

test('one original stays one file when it yields several document envelopes', async t => {
  const f = fixture(t);
  fs.writeFileSync(join(f.root, 'record.txt'), Array.from({ length: 14000 }, (_, index) =>
    `Project entry ${index}: the reviewed schedule and approved budget were recorded for the current delivery.\n`).join(''));
  const result = walk(f.root, { chosenRootBinding: f.binding, cloudMetadata });
  const prepared = await prepare(result.files[0], { sourceName: 'synthetic' });
  assert.ok(prepared.envelope); assert.ok(splitOversized(prepared.envelope).length > 1);
  assert.equal(summarizeChosenWalk(result, f.binding).files_now, 1);
});
