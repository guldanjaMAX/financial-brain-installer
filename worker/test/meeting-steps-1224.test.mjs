// "What do I have to do from yesterday's meeting?" was answered from the transcript
// alone. The agreed next steps stood in the saved notes of the same meeting, and at
// the end of the transcript, which was not read either. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { personCallRequest } from '../src/lib/person-call-request.js';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { savedBrain } from './saved-brain-fixture.mjs';

const NOW = Date.parse('2026-12-22T18:00:00Z'); // Tuesday, 1:00 PM in New York.
const YESTERDAY = '2026-12-21T20:00:00.000Z';   // Monday, 3:00 PM.
const ASKED = "What do I have to do from yesterday's meeting?";
const record = (source, id, title, lines, { at = YESTERDAY, platform = source, ...extra } = {}) => ({ source_type: source, source_id: id, title, content: lines.join('\n'), occurred_at: at,
  date_source: source === 'zoom' ? 'zoom:recording_start_time' : source === 'granola' ? 'granola:meeting_at' : 'drive_created', date_reliable: source !== 'storage', text_source: 'native', text_reliable: true,
  metadata: { ...(source === 'storage' ? {} : { category: 'meeting' }), platform, evidence_lineage: { version: 1, kind: 'source_record', root_ids: [`${source}:${id}`] } }, ...extra });
/** About 80 letters a line. */
const talk = n => Array.from({ length: n }, (_, i) => `${i % 2 ? 'Morgan Vale' : 'Casey Rowe'}: Point ${i} about the workshop, the paint and how the room could look in spring.`);
const END = ['Casey Rowe: Then you send the signed lease to the printer by Friday.', 'Morgan Vale: Yes, I will do that.'];
const transcript = (n = 30, lines = END, extra) => record('zoom', 'rec-1', 'Casey Rowe and Morgan Vale weekly', [...talk(n), ...lines], extra);
const NOTES = ['Meeting: Casey / Morgan weekly', 'Meeting date: ' + YESTERDAY, '', '## Summary', 'The workshop and the paint.', '', '## Next steps', '- Morgan: order the blue paint by Thursday', '- Casey: book the small room', '', '## Other', '- The spring look was praised'];
const notes = (lines = NOTES, extra = {}) => record('granola', 'note-1', 'Casey / Morgan weekly', lines, { at: '2026-12-21T20:02:00.000Z', ...extra });
const brain = (t, docs, answer = 'You order the blue paint by Thursday [2].') => savedBrain(t, docs, { now: NOW, answer, sources: { zoom: 'zoom', granola: 'granola', storage: 'drive' } });
const first = answer => answer.split('\n\n')[0];
const STEPS = /The notes of this meeting \("Casey \/ Morgan weekly", from Granola\) have these next steps: 1\) Morgan: order the blue paint by Thursday; 2\) Casey: book the small room\./;

test('the next steps of the saved notes are given beside the transcript, with the name of their source', async t => {
  const b = await brain(t, [transcript(), notes()]);
  for (const q of [ASKED, "What are the next steps from yesterday's meeting?", "What are my to-dos from yesterday's meeting?", "action items from yesterday's meeting",
    'what do I need to do after the meeting with Casey yesterday']) {
    b.prompts.length = 0;
    const think = await b.post('rag/think', { q });
    assert.match(first(think.answer), /^Your saved call(?: with Casey Rowe)? yesterday: Monday, December 21, 2026 at 3:0\d PM \(yesterday\), "Casey Rowe and Morgan Vale weekly"\./, q);
    assert.match(first(think.answer), STEPS, q);
    assert.doesNotMatch(first(think.answer), /spring look was praised/);
    assert.deepEqual(think.results.slice(0, 2).map(row => row.source_id ?? row.ref), ['rec-1', 'note-1'], q);
    // The answering model reads both records and is told what the second one is.
    assert.equal(b.prompts.length, 1, q);
    assert.match(b.prompts[0], /send the signed lease to the printer by Friday/, q);
    assert.match(b.prompts[0], /## Next steps/, q);
    assert.match(b.prompts[0], /Document \[2\] is another saved record of the same meeting\. Use its next steps too, and name it\./, q);
  }
});

test('the phone, claude.ai and the desktop app give the same line in ask and in search', async t => {
  const b = await brain(t, [transcript(), notes()]);
  assert.match((await b.phone('ask', { question: ASKED })).content[0].text, STEPS);
  const found = JSON.parse((await b.phone('search', { query: ASKED })).content[0].text);
  assert.match(found.answer, STEPS);
  assert.deepEqual(found.results.slice(0, 2).map(row => row.id), ['zoom:rec-1', 'granola:note-1']);
  assert.match(JSON.stringify(await b.desktop('brain_think', { q: ASKED })), /order the blue paint by Thursday/);
});

test('the end of a long transcript is read, also when the whole text is too long for one reading', async t => {
  for (const n of [900, 2600]) {
    const b = await brain(t, [transcript(n)], 'You send the signed lease to the printer by Friday [1].');
    await b.post('rag/think', { q: ASKED });
    assert.match(b.prompts[0], /Then you send the signed lease to the printer by Friday\.\s+Morgan Vale: Yes, I will do that\./, `${n} lines`);
    assert.ok(b.prompts[0].length < 75_000, String(b.prompts[0].length));
  }
});

test('notes and transcript of one meeting in the same folder belong together; another meeting of that day does not', async t => {
  const b = await brain(t, [
    record('storage', 'gem-t', 'Paint and lease - 2026-12-21 15:00 EST - Transcript', [...talk(30), ...END]),
    record('storage', 'gem-n', 'Paint and lease - 2026-12-21 15:00 EST - Notes by Gemini', ['Notes', 'Summary', 'The paint.', '', 'Suggested next steps', '[ ] Morgan will order the blue paint', '[ ] Casey will book the small room'], { at: '2026-12-21T21:00:00.000Z' }),
    record('storage', 'other', 'Garden plan - 2026-12-21 10:00 EST - Notes by Gemini', ['Notes', 'Suggested next steps', '[ ] Riley will buy the seeds'], { at: '2026-12-21T16:00:00.000Z' }),
  ]);
  const think = await b.post('rag/think', { q: ASKED });
  assert.match(first(think.answer), /The notes of this meeting \("Paint and lease - 2026-12-21 15:00 EST - Notes by Gemini", from Google Drive\) have these next steps: 1\) Morgan will order the blue paint; 2\) Casey will book the small room\./);
  assert.doesNotMatch(first(think.answer), /buy the seeds/);
  assert.match(b.prompts[0], /send the signed lease to the printer by Friday/);
});

test('one record that holds both the transcript and the notes gives its own next steps', async t => {
  const one = record('granola', 'both', 'Casey / Morgan weekly', ['Granola meeting transcript', 'Transcript:', ...talk(700), ...END, '', 'Private notes (export):', 'The paint.', '', 'Action items:', '1. Order the blue paint', '2. Call the printer']);
  const b = await brain(t, [one], 'You order the blue paint [1].');
  const think = await b.post('rag/think', { q: ASKED });
  assert.match(first(think.answer), /The notes of this meeting \("Casey \/ Morgan weekly", from Granola\) have these next steps: 1\) Order the blue paint; 2\) Call the printer\./);
  assert.match(b.prompts[0], /Private notes \(export\)/);
});

test('the usual ways to write next steps in notes are understood', async t => {
  const ways = [
    ['# Weekly', '', '## Decisions and next steps', '### Morgan', '- order the blue paint', '### Casey', '- book the small room', '## Other', 'The spring look.'],
    ['**Summary**', 'The paint.', '**Action items:**', '* Morgan orders the blue paint', '', '* Casey books the small room', '', 'The spring look was praised.'],
    ['Summary', 'The paint.', '', 'Next steps: Morgan orders the blue paint', 'Casey books the small room', '', 'The spring look was praised.'],
    ['4. To-dos', '1) Morgan orders the blue paint', '2) Casey books the small room', 'Photos:', 'The spring look.'],
  ];
  for (const lines of ways) {
    const b = await brain(t, [transcript(), notes(lines)]);
    const line = first((await b.post('rag/think', { q: ASKED })).answer);
    assert.match(line, /have these next steps: 1\) Morgan(?: orders|: order) the blue paint; 2\) Casey(?: books|: book) the small room\./, lines.join(' | '));
    assert.doesNotMatch(line, /spring look/);
  }
});

test('without next steps in the notes nothing is made up, and other questions keep the fullest copy alone', async t => {
  const b = await brain(t, [transcript(), notes(['Meeting: Casey / Morgan weekly', '', '## Summary', 'The paint. We talked about next steps for the spring.'])]);
  const think = await b.post('rag/think', { q: ASKED });
  assert.doesNotMatch(first(think.answer), /next steps/);
  assert.match(b.prompts[0], /We talked about next steps for the spring/);
  b.prompts.length = 0;
  const plain = await b.post('rag/think', { q: "What did Casey say about the paint in yesterday's meeting?" });
  assert.doesNotMatch(first(plain.answer), /next steps/);
  assert.doesNotMatch(b.prompts[0], /We talked about next steps for the spring/);
});

test('a long list is cut and says so; a private note is not quoted', async t => {
  const many = await brain(t, [transcript(), notes([...NOTES.slice(0, 7), ...Array.from({ length: 14 }, (_, i) => `- Task ${i + 1} [link](https://example.invalid/${i}) for the room`)])]);
  const line = first((await many.post('rag/think', { q: ASKED })).answer);
  assert.match(line, /1\) Task 1 .+ 8\) Task 8 [^;]+; and 6 more in the notes\./);
  assert.doesNotMatch(line, /https?:|\[|Task 9/);
  const secret = await brain(t, [transcript(), notes([...NOTES, 'SSN 000-00-0000'])]);
  const withheld = await secret.post('rag/think', { q: ASKED });
  assert.doesNotMatch(withheld.answer, /blue paint|000-00-0000/);
  assert.match(first(withheld.answer), /^Your saved call yesterday/);
});

test('everyday words for next steps are not read as the name of a person', () => {
  const ask = q => personCallRequest(q, { now: NOW, timeZone: 'America/New_York', owner: 'Morgan Vale' });
  for (const q of [ASKED, "next steps from yesterday's meeting", 'what are the next steps from my meeting yesterday', "to-dos from yesterday's meeting", "what are my to dos from yesterday's call",
    "follow-ups from yesterday's meeting", 'tasks from the meeting yesterday', "what should I do after yesterday's meeting", 'what do i have to do from yesterdays meeting', "homework from yesterday's meeting",
    "what is left to do from yesterday's meeting"]) {
    const request = ask(q);
    assert.ok(request?.steps, q);
    assert.deepEqual([request.people, request.days?.label], [[], 'yesterday'], q);
  }
  assert.deepEqual(ask("What do I have to do from this morning's meeting?")?.days?.start, '2026-12-22');
  assert.equal(ask('what are my next steps from the call with Casey').people[0].words[0], 'casey');
  for (const q of ["what do I have to do before today's meeting", "what do I need to do for tomorrow's meeting", 'when is my next meeting with Casey', 'what do I have to do today']) assert.equal(ask(q), null, q);
  assert.equal(Boolean(ask('what did Casey say in the meeting yesterday')?.steps), false);
});

test('the real D1 engine accepts the read', async t => {
  const b = await brain(t, [transcript(), notes()]);
  const run = nativeD1Fixture(t, b.f.sqlite, `
    import assert from 'node:assert/strict';
    import { search } from './worker/src/lib/store-d1.js';
    export default { async test(_, env) {
      Date.now = () => ${NOW}; await seedDatabase(env);
      const page = await search(env, { query: ${JSON.stringify(ASKED)}, embedding: null, now: ${NOW} });
      assert.ok(!page.personCalls.failed);
      assert.deepEqual(page.personCalls.steps.map(item => item.items), [['Morgan: order the blue paint by Thursday', 'Casey: book the small room']]);
    } };`, { BRAIN_TIMEZONE: 'America/New_York', BRAIN_OWNER: 'Morgan Vale' });
  assert.equal(run.status, 0, run.output);
});
