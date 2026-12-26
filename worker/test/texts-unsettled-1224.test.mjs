// "What texts did I get today?" showed none. Four text conversations of that day were
// saved: their words were in the Brain, only the last step of saving was still open.
// The reader of texts left out every record with that mark. Saved words are shown,
// with a note. All names and words here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';
import { savedBrain } from './saved-brain-fixture.mjs';

const NOW = Date.parse('2026-12-24T23:30:00Z'); // Thursday, 4:30 PM in Phoenix.
/** One saved text conversation, in the shape that ingest/message-session.mjs writes. */
const talk = (id, who, at, ...said) => ({ source_type: 'messages', source_id: id, title: `${who} · ${at.slice(0, 10)}`, occurred_at: at, date_source: 'migration:conversation_session_start',
  content: `Conversation: ${who}\nPlatform: iMessage\nDate: ${at.slice(0, 10)}\nParticipants: ${who}\nMessages: ${said.length}\n\n${said.map(words => `[${at}] ${who}: ${words}`).join('\n\n')}`,
  metadata: { category: 'message', platform: 'imessage', thread_id: 't-' + id, first_message_id: id, last_message_id: id, participants: [who], message_count: said.length, grouped_as: 'bounded_conversation_session' } });
const TODAY = [talk('a', 'Tasha Bell', '2026-12-24T15:05:00.000Z', 'Running ten minutes late.'), talk('b', 'Luis Ortega', '2026-12-24T16:10:00.000Z', 'Kenji can start January 4.'),
  talk('c', 'Priya Shah', '2026-12-24T17:20:00.000Z', 'The boxes are in the garage.'), talk('d', 'Omar Reyes', '2026-12-24T18:40:00.000Z', 'Lunch on Friday?')];
const WORDS = [/Running ten minutes late/, /Kenji can start January 4/, /The boxes are in the garage/, /Lunch on Friday/];
const ASKED = 'What texts did I get today?';

/** The mark a record carries between its saved words and its last saving step. */
const open = (f, id, mark = '0123456789abcdef0123456789abcdef') => f.raw("UPDATE documents SET content_hash='pending:'||content_hash||':'||? WHERE source_id=?", mark, id);
/** `ids`: the conversations whose last saving step has not run yet. */
async function brain(t, ids = [], docs = [talk('z', 'Gil Tran', '2026-12-20T18:40:00.000Z', 'See you on Monday.'), ...TODAY]) {
  const f = await ownerApp(t, { now: NOW });
  f.source('messages', 'imessage');
  await f.save(docs);
  for (const id of ids) open(f, id);
  return f;
}
const MISSING = /I found no saved text conversation|could not be shown|Gil Tran/;

test('the texts of today are shown although the last step of saving is still open', async t => {
  const f = await brain(t, ['a', 'b', 'c', 'd']);
  for (const question of [ASKED, 'any texts today', "show me today's texts", 'did I get any texts today', 'texts I got today', 'which texts did I receive today', 'show my unread texts from today',
    'who texted me today', 'did anyone text me today']) {
    const reply = await f.tool('ask', { question });
    assert.match(reply, /^Your saved text conversations today: 1\) started Thursday, December 24, 2026 at 11:40 AM \(today\), "Omar Reyes · 2026-12-24"; 2\) [^;]+Priya Shah[^;]+; 3\) [^;]+Luis Ortega[^;]+; 4\) [^;]+Tasha Bell[^.]+\. /, question);
    assert.match(reply, /They are all still being saved, so their last messages may be missing\./, question);
    for (const words of WORDS) assert.match(reply, words, question);
    assert.doesNotMatch(reply, MISSING, question);
    assert.equal(reply.match(/still being saved/g).length, 1, question);
  }
});

test('a search gives the same line, and each conversation can be opened in full', async t => {
  const f = await brain(t, ['a', 'b', 'c', 'd']);
  const found = JSON.parse(await f.tool('search', { query: ASKED }));
  assert.match(found.answer, /^Your saved text conversations today: 1\) .+They are all still being saved, so their last messages may be missing\./);
  for (const id of ['a', 'b', 'c', 'd']) {
    assert.ok(found.results.some(row => row.id === 'messages:' + id), id);
    assert.match(await f.tool('fetch', { id: 'messages:' + id }), WORDS['abcd'.indexOf(id)]);
  }
});

test('only the ones that are still open are marked', async t => {
  const f = await brain(t, ['c']);
  const one = await f.tool('ask', { question: ASKED });
  assert.match(one, /^Your saved text conversations today: 1\) .+; 4\) [^.]+\. 1 of them is still being saved, so its last messages may be missing\./);
  for (const words of WORDS) assert.match(one, words);
  open(f, 'a', '1123456789abcdef0123456789abcdef');
  assert.match(await f.tool('ask', { question: ASKED }), /2 of them are still being saved, so their last messages may be missing\./);
});

test('settled texts carry no note', async t => {
  const reply = await (await brain(t)).tool('ask', { question: ASKED });
  assert.match(reply, /^Your saved text conversations today: 1\)/);
  assert.doesNotMatch(reply, /still being saved/);
});

test('the newest text with a person is the open one, never an older one in its place', async t => {
  const f = await brain(t, ['d'], [talk('old', 'Omar Reyes', '2026-12-22T18:40:00.000Z', 'Where is the ladder?'), ...TODAY]);
  const reply = await f.tool('ask', { question: 'what was my last text with Omar about' });
  assert.match(reply, /^Your newest saved text conversation with Omar Reyes: started Thursday, December 24, 2026 at 11:40 AM \(today\)[^.]*\. It is still being saved, so its last messages may be missing\. The one before: started Tuesday, December 22, 2026/);
  assert.match(reply, /Lunch on Friday/);
});

test('a conversation without a word to show yet is named, not called missing', async t => {
  const f = await brain(t, ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c', 'd']) f.raw('DELETE FROM chunks WHERE doc_uid=?', 'messages:' + id);
  const all = await f.tool('ask', { question: ASKED });
  assert.match(all, /^4 text conversations today are still being saved, so I cannot show them yet\. Please ask again in a few minutes\. Your newest saved text conversation: started Sunday, December 20, 2026/);
  assert.doesNotMatch(all, /I found no saved|Another text conversation/);
  f.raw("UPDATE documents SET deleted_at=1 WHERE source_id IN ('a','b','c')");
  assert.match(await f.tool('ask', { question: ASKED }), /^A text conversation today is still being saved, so I cannot show it yet\. Please ask again in a few minutes\./);
});

test('a day without texts still says so', async t => {
  const reply = await (await brain(t, [], [talk('z', 'Gil Tran', '2026-12-20T18:40:00.000Z', 'See you on Monday.')])).tool('ask', { question: ASKED });
  assert.match(reply, /^I found no saved text conversation today\. Your newest saved text conversation: started Sunday, December 20, 2026 at 11:40 AM/);
});

test('the private-record check still holds an open text back', async t => {
  const f = await brain(t, ['a', 's'], [...TODAY, talk('s', 'Tasha Bell', '2026-12-24T19:10:00.000Z', 'SSN 000-00-0000 for the form.')]);
  for (const reply of [await f.tool('ask', { question: ASKED }), await f.tool('search', { query: ASKED })]) {
    assert.doesNotMatch(reply, /000-00-0000/);
    assert.match(reply, /Running ten minutes late/);
  }
});

test('the answering model is told which conversation is still open', async t => {
  const b = await savedBrain(t, TODAY, { now: NOW, answer: 'Omar asked about lunch on Friday [1].', sources: { messages: 'imessage' } });
  open(b.f, 'd');
  await b.post('rag/think', { q: ASKED });
  assert.match(b.prompts[0], /started Thursday, December 24, 2026 at 1:40 PM; still being saved, its last messages may be missing\n/);
  assert.equal(b.prompts[0].match(/still being saved, its last messages may be missing/g).length, 1);
});
