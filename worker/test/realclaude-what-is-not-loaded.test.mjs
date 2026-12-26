// "whats not loaded" named two unread files and said nothing about Gmail, which had stopped
// two days before. The question is about everything that is not in. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');

async function brain(t) {
  const f = await ownerApp(t, { now: NOW });
  f.source('files', 'drive'); f.source('gmail', 'gmail', { hours: 38 + 1 / 3 });
  return f;
}

test('what is not loaded names the source that stopped, and since when', async t => {
  const f = await brain(t);
  for (const question of ['whats not loaded', 'what is not loaded yet', 'anything not imported']) {
    const said = await f.tool('ask', { question });
    assert.match(said, /Gmail/, question);
    assert.match(said, /December 21 at 8:10 PM/, question);
  }
});

test('a question about files that could not be read stays about files', async t => {
  const f = await brain(t);
  for (const question of ['which files could you not read', 'what files are not loaded', 'which attachments did you not open'])
    assert.doesNotMatch(await f.tool('ask', { question }), /December 21 at 8:10 PM/, question);
});
