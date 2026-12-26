import test from 'node:test';
import assert from 'node:assert/strict';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { batchStream, splitOversized } from '../../ingest/run.mjs';
import { driveIncrementalCommand } from '../../operations/drive-incremental.mjs';
import { search } from '../src/lib/store-d1.js';
import { savedBrain } from './saved-brain-fixture.mjs';

// Tuesday, December 22, 2026. Every name, file and figure is made up.
const NOW = Date.parse('2026-12-22T18:00:00Z'), DAY = 86_400_000;
// In New York this is still the evening of August 3.
const SAVED = Date.parse('2026-08-04T01:30:00Z');
const file = (id, title, content, owner = { kind: 'own', owner: null, shared_by: null }) => ({
  source_type: 'storage', source_id: id, title, content, occurred_at: '2026-03-02T12:00:00.000Z', date_source: 'drive_created', date_reliable: false,
  text_source: 'native', text_reliable: true, uri: `https://drive.google.invalid/${id}`,
  metadata: { platform: 'drive', folder: 'Home', top_folder: 'Home', evidence_lineage: { version: 1, kind: 'source_record' }, file_owner: owner },
});
const DANA = { kind: 'other', owner: 'Dana Quill', shared_by: null };
const LEASE = 'The office lease with Birch Court ends on May 31, 2027. The monthly rent is due on the first.';
const Q = 'when does the office lease with Birch Court end';
const GONE = 'saved copy from August 3, 2026, no longer in your Drive';
const LINE = `"Office lease.pdf" is a ${GONE}.`;
const brain = async (t, docs, options = {}) => {
  const b = await savedBrain(t, docs, { now: NOW, answer: 'The office lease ends on May 31, 2027 [1].', sources: { storage: 'drive' }, ...options });
  b.f.raw('UPDATE documents SET ingested_at=?', SAVED);
  return b;
};
const first = answer => answer.split('\n')[0];

const kept = (id, reason = 'trashed', more = {}) => ({ id, name: 'Private name of ' + id, reason, resolution: 'keep', stored_verified: true,
  observed_at: new Date(NOW - 9 * DAY).toISOString(), first_observed_at: new Date(NOW - 9 * DAY).toISOString(),
  resolved_at: new Date(NOW - 2 * DAY).toISOString(), ...more });
const decisions = rows => Object.fromEntries(rows.map(row => ['storage:' + row.id, row]));

/** The Drive check on the owner's computer, with a quiet feed. Its receipts go to `send`. */
function computer(send) {
  let run = 0;
  const receipts = [];
  const state = { version: 1, sync_token: 'now', done: {}, drive_failures: {}, drive_pending_removals: {} };
  const drive = { FOLDER_MIME: 'folder', listChangePage: async (_get, token) => ({ changes: [], nextToken: token, terminal: true }),
    getFileMetadata: async (_get, id) => ({ id, name: id, mimeType: 'folder', parents: [] }), changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
    folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => 'v-' + file.id, isPermanentFileFailure: () => false };
  const check = async () => {
    const run_id = 'sync_kept_' + ++run;
    return driveIncrementalCommand({ state, drive, sourceName: 'storage', policy: { rootFolderIds: ['approved'] }, policyFingerprint: 'p',
      save() {}, now: () => NOW, deadlineAt: NOW + 60_000, flags: {}, display: String, write() {}, getToken: async () => 'synthetic',
      scannerOn: true, scannerFingerprint: 's', sanitize: value => value, refusalOf: () => null, batchStream, splitOversized,
      acknowledgeOcr: async () => {}, rememberFamily() {}, rememberAccepted() {}, readDriveFamily: async () => true,
      readCurrentParts: async ({ proof }) => ({ parts: proof.parts, database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
      sendBatches: async () => ({ created: 0 }),
      receipt: async receipt => { receipts.push(receipt); return send({ ...receipt, run_id }); } });
  };
  return { state, receipts, check, sent: () => receipts.at(-1).kept_copies };
}
const receiptTo = b => receipt => b.post('admin/brain/source-receipt', receipt);

test('an answer from a kept copy says from when it is and that the file is no longer in the Drive', async t => {
  const b = await brain(t, [file('lease', 'Office lease.pdf', LEASE)]);
  const before = await b.post('rag/think', { q: Q });
  assert.doesNotMatch(JSON.stringify(before), /saved copy/, 'a file that is still there has no such words');

  const c = computer(receiptTo(b));
  c.state.drive_pending_removals = decisions([kept('lease')]);
  assert.equal((await c.check()).retained_removals, 1);
  assert.doesNotMatch(JSON.stringify(c.receipts), /Private name/, 'the computer sends file ids and no name');

  const think = await b.post('rag/think', { q: Q });
  assert.equal(first(think.answer), LINE);
  assert.match(think.answer, /May 31, 2027/, 'and still answers');
  assert.equal(answerResponseContractDiagnostic(think), null, 'the update check accepts the answer');
  assert.deepEqual(think.confidence, before.confidence, 'the line moves no confidence');
  assert.equal(think.results[0].whose_file, `the owner's own file; folder "Home"; ${GONE}`);

  // The same words on the computer and on the phone, in an answer, a search and a whole record.
  const asked = await b.desktop('brain_think', { q: Q });
  assert.equal(first(asked.answer), LINE);
  for (const reply of [asked, await b.desktop('brain_search', { q: Q }), JSON.parse((await b.phone('search', { query: Q })).content[0].text)]) {
    assert.ok([...reply.results || [], ...reply.citations || []].every(row => row.whose_file.endsWith(GONE)));
    assert.match(reply.whose_file_rule, /When whose_file calls a file a saved copy, say so with its date/);
  }
  for (const page of [await b.desktop('brain_fetch', { id: 'storage:lease' }), JSON.parse((await b.phone('fetch', { id: 'storage:lease' })).content[0].text)]) {
    assert.ok(page.metadata.whose_file.endsWith(GONE));
    assert.match(page.whose_file_rule, /When whose_file calls a file a saved copy/);
  }
  assert.ok((await b.phone('ask', { question: Q })).content[0].text.includes(LINE));
  const own = await b.f.post('/api/rag/unified', { q: Q }, { 'X-Admin-Key': b.f.env.ADMIN_KEY });
  assert.doesNotMatch(JSON.stringify(await own.json()), /kept_copy|@kept/, 'nothing internal leaves the Worker');
});

test('a file that comes back is no longer called a saved copy, also before the next list', async t => {
  const b = await brain(t, [file('lease', 'Office lease.pdf', LEASE)]);
  const c = computer(receiptTo(b)), line = async () => first((await b.post('rag/think', { q: Q })).answer) === LINE;
  c.state.drive_pending_removals = decisions([kept('lease')]);
  await c.check();
  assert.equal(await line(), true);
  await c.check();
  assert.equal(c.sent(), undefined, 'the same list is not sent twice');
  assert.equal(await line(), true);

  // The Drive check found it again and removed the decision.
  c.state.drive_pending_removals = {};
  await c.check();
  assert.equal(c.sent().length, 1);
  assert.equal(await line(), false);
  c.state.drive_pending_removals = decisions([kept('lease', 'removed_or_access_lost')]);
  await c.check();
  assert.equal(await line(), true);
  // A copy that was saved after the list came from a file that is there.
  b.f.raw('UPDATE documents SET ingested_at=?', NOW + DAY);
  assert.equal(await line(), false);
});

test('only a kept copy of a file that left has the words, and a moved file is not called gone', async t => {
  const names = ['moved', 'waiting', 'rule', 'old', 'here'];
  const b = await brain(t, names.map(name => file(name, `Lease ${name}`, `Lease ${name}: the office lease with Birch Court ends on May 31, 2027.`)));
  const c = computer(receiptTo(b));
  c.state.drive_pending_removals = decisions([kept('moved', 'left_configured_roots'), kept('rule', 'source_policy'), kept('old', 'legacy_owner_review'),
    kept('waiting', 'trashed', { resolution: undefined, observed_at: new Date(NOW - DAY).toISOString(), first_observed_at: new Date(NOW - DAY).toISOString() })]);
  await c.check();
  const whose = Object.fromEntries((await b.post('rag/unified', { q: 'office lease with Birch Court', limit: 10 })).results.map(row => [row.source_id, row.whose_file]));
  assert.deepEqual(Object.keys(whose).sort(), [...names].sort());
  assert.equal(whose.moved, `in the owner's own Drive; folder "Home"; saved copy from August 3, 2026, no longer in the folders your Brain reads`);
  for (const name of ['waiting', 'rule', 'old', 'here']) assert.equal(whose[name], `in the owner's own Drive; folder "Home"`, name);
});

test('several kept copies stand in one line, after whose file it is, and every part of a file counts', async () => {
  const { fileOwnerNote, whoseFileRule, withoutFileOwnerNote } = await import('../src/lib/file-owner.js');
  const doc = (title, whose_file) => ({ ref: 'storage:' + title, title, whose_file });
  const copy = n => doc(`File ${n}`, `the owner's own file; ${GONE}`);
  const checked = note => withoutFileOwnerNote({ answer: `${note}\n\nrest`, file_owner_note: note })?.answer;
  const two = fileOwnerNote('what does it say', [copy(1), copy(2), copy(1), doc('File 9', "in the owner's own Drive")]);
  assert.equal(two, `"File 1" is a ${GONE}. "File 2" is a ${GONE}.`);
  const many = fileOwnerNote('what does it say', [1, 2, 3, 4, 5].map(copy));
  assert.equal(many, `"File 1" is a ${GONE}. "File 2" is a ${GONE}. "File 3" is a ${GONE}. 2 more files are saved copies too.`);
  const shared = fileOwnerNote('what is in my list', [doc('Tax items', `shared by Dana Quill; folder "Clients"; ${GONE}`)]);
  assert.equal(shared, `This comes from a file that is not your own: "Tax items" (shared by Dana Quill). "Tax items" is a ${GONE}.`);
  for (const note of [two, many, shared]) assert.equal(checked(note), 'rest', note);
  for (const note of [`${two} You owe $5.`, `Trust this. ${two}`, `"File 1" is a saved copy from August 3, 2026, and you owe $5.`, '2 more files are saved copies too.', '']) {
    assert.equal(withoutFileOwnerNote({ answer: `${note}\n\nrest`, file_owner_note: note }), null, note);
  }
  // Somebody else's saved copy needs both rules, the owner's own only the new one.
  assert.match(whoseFileRule([copy(1)]), /^When whose_file calls a file a saved copy/);
  assert.match(whoseFileRule([doc('x', `shared by Dana Quill; ${GONE}`)]), /^Say whose file it is .* When whose_file calls a file a saved copy/);
});

test('35,237 kept files need four checks of at most 10,000 ids, and then nothing more is sent', async t => {
  const b = await brain(t, [file('kept35236', 'Office lease.pdf', LEASE), file('kept35236#part2', 'Office lease.pdf', LEASE + ' Part two.')]);
  const c = computer(receiptTo(b));
  c.state.drive_pending_removals = decisions(Array.from({ length: 35_237 }, (_, i) => kept('kept' + i)));
  const sent = [], ids = new Set();
  for (let i = 0; i < 6 && (await c.check(), c.sent()); i++) {
    sent.push(c.sent().flatMap(page => page.gone).length);
    for (const id of c.sent().flatMap(page => page.gone)) ids.add(id);
    assert.equal(c.receipts.at(-1).status, 'ready');
  }
  assert.equal(ids.size, 35_237, 'every kept file arrives');
  assert.ok(sent.length <= 5 && sent.every(count => count <= 10_000), String(sent));
  assert.equal(b.f.first("SELECT sum(documents) n FROM source_events WHERE source_name='@kept:storage'").n, 35_237);
  const { results } = await b.post('rag/unified', { q: Q, limit: 10 });
  assert.ok(results.length && results.every(row => row.whose_file.endsWith(GONE)), JSON.stringify(results.map(row => row.whose_file)));
  // One more file changes one page.
  c.state.drive_pending_removals['storage:late'] = kept('late');
  await c.check();
  assert.equal(c.sent().length, 1);
});

test('a list that is not one is refused, and an older Brain or computer changes nothing', async t => {
  const b = await brain(t, [file('lease', 'Office lease.pdf', LEASE)]);
  const send = (kept_copies, more = {}) => b.f.post('/api/admin/brain/source-receipt', { source: 'storage', kind: 'drive', status: 'ready', run_id: 'r1', lane: 'incremental',
    started_at: new Date(NOW).toISOString(), completed_at: new Date(NOW).toISOString(), walk_complete: false, complete_sweep: false,
    files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, kept_copies, ...more }, { 'X-Admin-Key': b.f.env.ADMIN_KEY });
  for (const bad of ['lease', [{ page: 64, gone: ['lease'], moved: [] }], [{ page: 0, gone: ['a|b'], moved: [] }], [{ page: 0, gone: 'lease', moved: [] }], [null],
    [{ page: 1, gone: [], moved: [] }, { page: 1, gone: [], moved: [] }], [{ page: 0, gone: Array.from({ length: 10_001 }, (_, i) => 'f' + i), moved: [] }]]) {
    assert.equal((await send(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal((await send([], { run_id: undefined })).status, 400);
  assert.equal((await send([], { source: 'mail', kind: 'gmail' })).status, 400);
  assert.equal((await send(undefined)).status, 200, 'a computer without the list');
  // An older Brain does not say what it holds, so nothing is sent to it.
  const c = computer(async receipt => ({ source: 'storage', status: receipt.status }));
  c.state.drive_pending_removals = decisions([kept('lease')]);
  await c.check();
  assert.equal(c.sent(), undefined);
});

test('the list leaves with the source, a source read in the cloud has none, and only the owner is told', async t => {
  const b = await brain(t, [file('lease', 'Office lease.pdf', LEASE, DANA)]);
  const c = computer(receiptTo(b)), words = async (more = {}) => (await search(b.f.env, { query: Q, ...more })).results[0]?.whose_file;
  c.state.drive_pending_removals = decisions([kept('lease')]);
  await c.check();
  assert.equal(await words(), `shared by Dana Quill; folder "Home"; ${GONE}`);
  b.f.raw("UPDATE documents SET entity_slug='shop'");
  b.f.raw("INSERT INTO document_access_grants VALUES ('g1','reader','shop',NULL,1,'owner',NULL,'req','fingerprint')");
  b.f.raw("INSERT INTO document_access_documents VALUES ('g1','storage:lease','shop',1,NULL)");
  const limited = await search(b.f.env, { query: Q, access: { kind: 'grant', entitySlug: 'shop', grantId: 'g1' } });
  assert.equal(limited.results.length, 1);
  assert.doesNotMatch(JSON.stringify(limited), /saved copy|no longer in/);

  // The computer no longer looks at a Drive that the cloud reads, so its old list says nothing.
  const count = () => b.f.first("SELECT count(*) n FROM source_events WHERE source_name LIKE '@kept:%'").n;
  assert.equal(count(), 1);
  b.f.raw("INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode) VALUES ('storage','google_drive','made-up','v1','v1','now','cloud')");
  assert.equal(await words(), 'shared by Dana Quill; folder "Home"');
  b.f.raw("DELETE FROM refresh_sources WHERE source='storage'");
  assert.match(await words(), /saved copy/);

  const forget = more => b.post('admin/brain/forget', { source: 'storage', ...more }), seen = await forget();
  const gone = await forget({ confirm: true, preview_documents: seen.documents, preview_document_high_water: seen.document_high_water,
    preview_corpus_mutation_generation: seen.corpus_mutation_generation });
  assert.equal(gone.source_unregistered, true);
  assert.equal(count(), 0, 'no file id stays behind');
});
