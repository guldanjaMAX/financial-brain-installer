import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdIngestRemote, reportAnticipatedCliFailure, supportErrorCode, supportSourceForCommand } from '../brain.mjs';
import { acquireSourceIngestLock, SourceIngestLockError } from '../operations/source-ingest-lock.mjs';
import { BrainLifecycleLockError } from '../operations/brain-lifecycle-lock.mjs';
import { previewSupportEvent, previewSupportJournal, recordSupportEvent } from '../support-journal.mjs';
import { buildHelpEvidence, validHelpEvidence } from '../help-evidence.mjs';
import { validHelpEvidence as accept } from '../worker/src/lib/help-intake-contract.js';

test('a second Gmail helper records busy and the kind only, without entering the reader', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'busy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'brain.manifest.json'), sourceName = 'private-alias';
  const m = { client: { slug: 'fixture' }, brain: { domain: 'fixture.invalid' }, corpora: { gmail: { enabled: true } } };
  writeFileSync(manifestPath, JSON.stringify(m));
  const lease = acquireSourceIngestLock({ manifestPath, sourceName, home: root });
  t.after(() => lease.release());
  const argv = process.argv;
  t.after(() => { process.argv = argv; });
  process.argv = [process.execPath, 'brain.mjs', 'ingest', manifestPath, '--source', sourceName, '--from', 'gmail'];
  let entered = false;
  const error = await cmdIngestRemote(m, manifestPath, { from: 'gmail', source: sourceName }, {
    sourceIngestLockOptions: { home: root }, ingestLib() { entered = true; throw new Error('unexpected read'); },
  }).catch(e => e);
  assert.equal(entered, false);
  assert.equal(reportAnticipatedCliFailure(error, { write() {}, support: {
    command: 'ingest', record: input => recordSupportEvent(input, { root }),
  } }), true);
  const text = previewSupportJournal({ root });
  const event = JSON.parse(text);
  assert.equal(event.error_code, 'INGEST_BUSY_RETRY');
  assert.equal(event.source, 'gmail');
  assert.doesNotMatch(text, /private-alias|manifest|fixture|\.mjs/i);
  lease.assertOwned();
});

test('only busy locks get the retry code, never lost leases, provider errors or ordinary failed reads', () => {
  const code = error => supportErrorCode(error, { command: 'ingest' });
  assert.equal(code(new BrainLifecycleLockError('brain_lifecycle_busy', 'fixture', { retryable: true })), 'INGEST_BUSY_RETRY');
  assert.equal(code(new SourceIngestLockError('fixture', { code: 'source_ingest_already_running', retryable: true })), 'INGEST_BUSY_RETRY');
  assert.equal(code(new SourceIngestLockError('fixture', { code: 'source_ingest_lock_lost' })), 'INGEST_FAILED');
  assert.equal(code(Object.assign(new Error('already running'), { code: 'source_ingest_already_running' })), 'INGEST_FAILED');
  assert.equal(code(new Error('write failed')), 'INGEST_FAILED');
  assert.equal(code(new Error('extraction failed')), 'EXTRACTION_FAILED');
});

test('journal lines keep only a closed kind, accept older lines and reject arbitrary source text', () => {
  const event = source => JSON.stringify({ command: 'ingest', source, error_code: 'INGEST_FAILED' });
  const lines = buildHelpEvidence({}, Date.now(), [event('local'), event('drive'), event('private-alias')].join('\n'))
    .split('\n').filter(s => /^Journal \d/.test(s));
  assert.match(lines[0], /code: INGEST_FAILED; source: upload$/);
  assert.match(lines[1], /code: INGEST_FAILED; source: drive$/);
  assert.doesNotMatch(lines.join(' '), /private-alias/);
  for (const validate of [validHelpEvidence, accept]) {
    assert.equal(validate(lines.join('\n')), true);
    assert.equal(validate(lines[0].split('; source:')[0]), true);
    assert.equal(validate(lines[1].replace('drive', 'private-alias')), false);
  }
  assert.equal(previewSupportEvent({ command: 'ingest', source: 'imap', errorCode: 'INGEST_FAILED' }).source, 'imap');
  assert.throws(() => previewSupportEvent({ command: 'ingest', source: 'private-alias', errorCode: 'INGEST_FAILED' }));
  assert.equal(supportSourceForCommand('ingest', ['--source', 'private-alias', '--from', 'Drive']), 'drive');
});
