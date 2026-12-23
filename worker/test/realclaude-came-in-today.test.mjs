// "what came in today" was sent to the bank tools, so three owners got no mail at all.
// It asks for the mail of the day. A question about money keeps the bank. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';
import { mailQuestion } from '../src/lib/mail-question.js';
import { moneyQuestionHandoff } from '../src/lib/money-handoff.js';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const mail = (id, title, from, at) => ({ source_type: 'gmail', source_id: id, title, occurred_at: at, date_source: 'gmail_internal',
  content: `From: ${from} <${id}@shop.invalid>\nDate: ${at}\nSubject: ${title}\n\nHello.`, metadata: { extracted_as: 'gmail' } });

test('what came in today lists the mail of the day and says that it is only mail', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail');
  await f.save([mail('one', 'Roof offer', 'Renata Cole', '2026-12-23T15:10:00.000Z'), mail('two', 'Late last night', 'Gil Tran', '2026-12-23T03:00:00.000Z')]);
  const today = await f.tool('ask', { question: 'what came in today' });
  assert.match(today, /^You got 1 email today, Wednesday, December 23/);
  assert.match(today, /8:10 AM: "Roof offer"/);
  assert.match(today, /This is only your mail\. Texts, calls, files and your bank are not in it\./);
  assert.match(await f.tool('ask', { question: 'did anything come in last night' }), /^You got 1 email last night[^]*"Late last night"/);
  assert.doesNotMatch(await f.tool('ask', { question: 'what mail came in today' }), /only your mail/, 'who says mail knows it is mail');
});

test('a question about money still goes to the bank', () => {
  for (const question of ['how much came in today', 'what money came in today', 'what payments came in today', 'what came in from Stripe today', 'what came in this month',
    'what came in during April 2026', 'what came in to checking yesterday', 'what came in today and how much', 'total that came in today', 'what went out today']) {
    assert.equal(mailQuestion(question, { now: NOW, timeZone: 'America/Phoenix' }), null, question);
    assert.equal(moneyQuestionHandoff(question)?.money_handoff, true, question);
  }
});
