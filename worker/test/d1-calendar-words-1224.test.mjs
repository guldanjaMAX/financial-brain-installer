import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarAnswer } from '../src/lib/calendar-answer.js';
import { calendarBrain, guest, NOW, timed, ZONE } from './helpers/calendar-brain.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';

// D1 reads LIKE patterns of at most 50 bytes. A name in a script without spaces
// is one long word of three bytes a letter, so workerd's own D1 has to say that
// the question is read. Node's SQLite takes 50,000 bytes.
const TITLE = '東京都庁舎での定例会議に関する打ち合わせ';   // 20 letters, 60 bytes
const GREEK = 'Ηλεκτροεγκεφαλογραφηματος';                 // 25 letters, 50 bytes
const at = (id, title, day, extra) => timed(id, title, `${day}T09:00:00-07:00`, `${day}T10:00:00-07:00`, { event: extra });
const questions = [
  [`When is my meeting with ${TITLE}?`, /Thursday, December 10/],
  [`When is my meeting with ${GREEK}?`, /Friday, December 11/],
  ['When is my next meeting with Dana Reyes?', /Wednesday, December 9/],
  ['When is my meeting with Donaudampfschifffahrtsgesellschaftskapitaenswitwe?', /I found nothing/],
];

test('a calendar question with a long name in another script is answered on workerd D1', async t => {
  const brain = await calendarBrain(t);
  await brain.google([at('jp', TITLE, '2026-12-10'), at('gr', GREEK, '2026-12-11'), at('plain', 'Budget review', '2026-12-09', { attendees: [guest('Dana Reyes')] }),
    at('tie', 'Budget review', '2026-12-09', { attendees: [guest('Dana Reyes')] }), at('dentist', 'Dentist', '2026-12-08')]);
  const run = nativeD1Fixture(t, brain.sqlite, `
    import { calendarAnswer } from './worker/src/lib/calendar-answer.js';
    export default { async test(_, env) {
      Date.now = () => ${NOW};
      await seedDatabase(env);
      const said = [];
      for (const question of ${JSON.stringify(questions.map(([text]) => text))}) {
        try { said.push((await calendarAnswer(env, question))?.answer ?? null); } catch (error) { said.push('refused: ' + error.message); }
      }
      console.log('DONE' + JSON.stringify(said) + 'END');
    } };`, { STORAGE: 'd1', BRAIN_TIMEZONE: ZONE });
  assert.equal(run.status, 0, run.output.slice(-1500));
  const native = JSON.parse(/DONE(\[.*\])END/s.exec(run.output)[1]);
  for (const [i, [question, expected]] of questions.entries()) {
    assert.match(native[i] ?? 'no answer', expected, question);
    assert.equal(native[i], (await calendarAnswer(brain.env, question)).answer, question);
  }
});
