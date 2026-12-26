// "remember this: the eastside landlord contact is now ..." was saved. The next question in the same chat was
// "who do i call about the eastside lease". The search did not list the new note yet, and Claude answered
// "I didn't find a person". The reply after saving now says what to do until then. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const UNTIL = /findable in search within ~2 minutes\. Until then a search can miss it: when the owner asks about it in this chat, answer from what they just told you\./;
const note = { title: 'Eastside landlord contact is Pat Garner, 555 0188', body: 'The Eastside landlord contact is now Pat Garner, phone 555 0188.', confidence: 'unverified' };

test('after saving, the assistant hears that a search can miss the new note for a moment', async t => {
  const f = await ownerApp(t, { now: NOW });
  assert.match(await f.tool('remember', note), UNTIL);
  // Once the note is in the index there is nothing to wait for.
  f.raw('DELETE FROM vector_outbox');
  assert.doesNotMatch(await f.tool('remember', note), /can miss it|within ~2 minutes/);
});
