// "any texts last night" gave calendar entries and old bills first. The text of that evening
// stood below them or was missing. A day is enough to find texts. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';
import { personCallRequest } from '../src/lib/person-call-request.js';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const texts = (id, who, at, said) => ({ source_type: 'texts', source_id: id, title: `${who} · ${at.slice(0, 10)}`, occurred_at: at, date_source: 'migration:conversation_session_start',
  content: `Conversation: ${who}\nPlatform: WhatsApp\nMessages: 1\n\n[${at}] ${who}: ${said}`, metadata: { category: 'message', platform: 'whatsapp', participants: [who] } });

test('the texts of a day come first, with their time and with whom', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('texts', 'whatsapp'); f.source('gmail', 'gmail');
  await f.save([texts('old', 'Tasha Bell', '2026-12-10T19:10:00.000Z', 'any texts last night about the shift'), texts('luis', 'Luis Ortega', '2026-12-23T03:05:00.000Z', 'Kenji can start January 4.'),
    { source_type: 'gmail', source_id: 'm', title: 'Texts last night', occurred_at: '2026-12-22T15:00:00.000Z', date_source: 'gmail_internal',
      content: 'From: Gil Tran <gil@shop.invalid>\nSubject: Texts last night\n\nAny texts last night or yesterday?', metadata: { extracted_as: 'gmail' } }]);
  for (const question of ['any texts last night', 'any texts yesterday']) {
    const reply = await f.tool('ask', { question });
    assert.match(reply, /Your saved text conversation yesterday: started Tuesday, December 22, 2026 at 8:05 PM \(yesterday\), "Luis Ortega/);
    assert.match(reply, /Kenji can start January 4/);
  }
  assert.match(await f.tool('ask', { question: 'any texts today' }), /I found no saved text conversation today\. Your newest saved text conversation: started Tuesday, December 22, 2026 at 8:05 PM/);
});

test('other words about texts stay ordinary questions', () => {
  const read = question => personCallRequest(question, { now: NOW, timeZone: 'America/Phoenix' });
  for (const question of ['what does the text say', 'do i need to text anyone today', 'any texts tomorrow', 'texts', 'text of the lease yesterday']) assert.equal(read(question), null, question);
  assert.equal(read('any texts from luis').people[0].words[0], 'luis');
  assert.equal(read('my meetings today'), null, 'an appointment is a calendar question');
});
