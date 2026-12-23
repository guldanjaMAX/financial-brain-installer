// One email with an attachment that cannot be read is not a failed update. A status
// read does not count the saved mail, and that made every answer say it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerSourceStatus } from '../src/lib/owner-source-status.js';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const gmail = { name: 'gmail', kind: 'gmail', state: 'ok', source_status: 'ready', last_good_run_at: '2026-12-23T17:05:00.000Z', expected_every_days: 1, failed_documents: 0,
  unread_inputs: { version: 1, count: 1, reasons: { attachment: 1 }, retrying: 0, review: 1 },
  coverage: { live_updates: { state: 'current' }, history: { state: 'needs_attention' } } };
const status = more => ownerSourceStatus({ ...gmail, ...more }, { now: NOW, scheduled: true });

test('an unread attachment is named, and the update is not called unfinished', () => {
  for (const documents of [null, 500]) {
    const { tier, sentence } = status({ documents });
    assert.equal(tier, 'ok');
    assert.match(sentence, /^Gmail is up to date\. 1 email has unread attachments\.$/);
  }
});

test('a mailbox without any saved mail, and a failed update, still say so', () => {
  assert.notEqual(status({ documents: 0 }).tier, 'ok');
  for (const documents of [null, 500]) assert.match(status({ documents, failed_documents: 2 }).sentence, /did not finish/);
});
