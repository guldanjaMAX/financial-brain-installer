// How long does an owner wait, and for what, when one part of the Brain is slow?
//
// Every case is one question to a made-up Brain on a fake clock
// (helpers/slow-brain-fixture.mjs). The slow parts are the ones measured on a
// real Brain on 2026-12-22, where answers took 40 to 120 seconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { AnswerTimeError, couldNotLook, wholeRoute, withAnswerBudget } from '../src/lib/answer-budget.js';
import { limitedEnv } from '../src/lib/d1-turns.js';
import { INSTALL_SMOKE_QUESTION } from '../src/lib/document-answer-reading.js';
import { onlyGapLineUncited } from '../src/lib/money-recall.js';
import { CHECKER, QUESTION, RIGHT_FACT, WRITER, slowBrain } from './helpers/slow-brain-fixture.mjs';

const TOO_LONG = 'This was taking too long, so here are the best matching records I found so far. ' +
  'I have not double-checked them yet.';
const BUSY = 'Your Brain is busy right now and could not finish looking. ' +
  'That does not mean there is nothing there. Please ask again in a few minutes.';
const RIGHT_RECORD = 'Roofer call notes';
const MEETING_QUESTION = 'What did the roofer say in our meeting about the leak at the Maple house?';
const titles = body => body.results.map(row => row.title);
const gapTypes = body => body.gaps.map(gap => gap.type);
const accepted = body => assert.equal(answerResponseContractDiagnostic(body), null,
  'the check after an update knows this reply');

// What the owner gets. "checked": the record that answers it, after the writer
// and the evidence check. "records": the best records and one honest line.
// "busy": one calm line, and never "nothing recorded".
const GETS = {
  checked(body) {
    assert.ok(body.answer.includes(RIGHT_FACT));
    assert.ok(!body.answer.includes(TOO_LONG));
    assert.equal(body.evidence_gate.supported, true);
    assert.ok(body.answer_contract.rung <= 2);
    assert.equal(body.citations.length, 1);
  },
  records(body) {
    assert.ok(body.answer.startsWith(TOO_LONG + '\n\n'), body.answer.slice(0, 200));
    assert.ok(body.answer.includes(RIGHT_FACT));
    assert.equal(body.answer_contract.rung, 3);
    assert.notEqual(body.evidence_gate?.supported, true, 'an unfinished check is not a passed check');
    assert.ok(gapTypes(body).includes('answer_time_limit'));
    assert.equal(body.citations[0].title, RIGHT_RECORD);
  },
  busy(body) {
    assert.ok(body.answer.startsWith(BUSY + ' '), body.answer.slice(0, 200));
    assert.equal(body.answer_contract.rung, 4);
    assert.ok(!gapTypes(body).includes('no_results'), 'a search that did not finish found no absence');
    assert.deepEqual(body.results, []);
    assert.ok(!JSON.stringify(body).includes(RIGHT_FACT), 'a page that was not read is not shown');
  },
};
// Other work holds the only database lane nine tenths of the time.
const MAIL_IS_LOADING = Array.from({ length: 170 }, (_, i) => [i + 0.1, i + 1]);
const QUESTIONS = [
  ['nothing is slow', {}, 25, 'checked'],
  ['the notes about AI costs wait for a busy database', { busy: [[7, 25], [26, 45], [45.1, 60]] }, 26, 'checked'],
  ['fifty stored pages take 0.4 seconds each', { costMs: { page: 400 } }, 26, 'checked'],
  ['the word search hangs while the meaning search is done', { busy: [[0.05, 90, ['keyword']]] }, 27, 'checked'],
  ['the list of sources takes 20 seconds', { costMs: { coverage: 20_000 } }, 27, 'checked'],
  ['new mail is being loaded', { busy: MAIL_IS_LOADING }, 30, 'checked'],
  ['the built-in models write', { models: 'built-in', writeMs: 5000, checkMs: 4000 }, 17, 'checked'],
  ['the writer needs 30 seconds', { writeMs: 30_000 }, 21, 'records'],
  ['the evidence check needs 30 seconds', { checkMs: 30_000 }, 29, 'records'],
  ['the database hangs for the first 25 seconds', { busy: [[0.15, 25]] }, 30, 'records'],
  ['the word search itself runs for 28 seconds', { costMs: { keyword: 28_000 } }, 32, 'records'],
  ['the database hangs for three minutes', { busy: [[0.15, 180]] }, 42, 'busy'],
];
let healthy;
for (const [name, brain, within, gets] of QUESTIONS) test(`a question while ${name}: ${gets} within ${within} seconds`, async t => {
  const { ask, calls } = slowBrain(t, brain);
  const { seconds, body } = await ask();
  assert.ok(seconds <= within, `the owner waited ${seconds} seconds`);
  GETS[gets](body);
  accepted(body);
  healthy ??= titles(body);
  if (gets !== 'busy') assert.equal(titles(body)[0], RIGHT_RECORD, 'the record that answers it comes first');
  // Slow bookkeeping, pages, coverage or models never change what was found.
  if (brain.costMs?.page || brain.costMs?.coverage || brain.writeMs === 30_000 || brain.checkMs === 30_000 || brain.busy?.[0][0] === 7)
    assert.deepEqual(titles(body), healthy);
  assert.ok(calls.peak <= 6, 'the platform allows six open connections');
  assert.deepEqual(calls.copies, [], 'a busy database gets no second copy of a read that is still on its way');
});

const SEARCHES = [
  ['nothing is slow', {}, 4],
  ['the word search hangs while the meaning search is done', { busy: [[0.05, 90, ['keyword']]] }, 11],
  ['the list of sources takes 20 seconds', { costMs: { coverage: 20_000 } }, 9],
  ['new mail is being loaded', { busy: MAIL_IS_LOADING }, 12],
  ['the database hangs for three minutes', { busy: [[0.15, 180]] }, 42],
];
for (const [name, brain, within] of SEARCHES) test(`a plain search while ${name}: within ${within} seconds`, async t => {
  const { ask, calls } = slowBrain(t, brain);
  const { seconds, body } = await ask(QUESTION, { route: 'unified' });
  assert.ok(seconds <= within, `the owner waited ${seconds} seconds`);
  assert.equal(calls.models.length, 0);
  assert.deepEqual(calls.copies, []);
  if (within < 42) {
    assert.equal(titles(body)[0], RIGHT_RECORD);
    assert.equal(body.results.length, 8, 'every record that was asked for');
  } else {
    assert.ok(body.answer.startsWith(BUSY + ' '));
    assert.equal(body.notice, BUSY, 'the owner page shows the notice');
    assert.ok(!gapTypes(body).includes('no_results'));
    assert.ok(!JSON.stringify(body).includes(RIGHT_FACT));
  }
});

test('a Brain that is only a little slower than usual reads every page it found', async t => {
  for (const [name, q, brain] of [
    ['a question that needs a second word search', 'What did the plumber say about the boiler?', {}],
    ['a big Brain with a slower word search', QUESTION, { costMs: { keyword: 2400 } }],
    ['a big Brain that searches twice for a meeting', MEETING_QUESTION, { costMs: { keyword: 2400 } }],
    ['slower pages', QUESTION, { costMs: { page: 85 } }],
  ]) await t.test(name, async t => {
    const { ask, calls } = slowBrain(t, brain);
    const { seconds, body } = await ask(q);
    assert.equal(calls.statements.filter(({ kind }) => kind === 'page').length, 50);
    assert.ok(!gapTypes(body).includes('sensitive_screening_incomplete'), 'no page is set aside for nothing');
    assert.ok(seconds <= 27, `the owner waited ${seconds} seconds`);
    GETS.checked(body);
    accepted(body);
  });
});

test('a slow word search does not make the Brain doubt its own meaning search', async t => {
  // A small read tells whether every record can be found by meaning. It waits in
  // the same line as the words of this very question, so on 17 of 42 real
  // searches it was given up, and the owner read that the search was unfinished.
  for (const [name, q, keyword] of [
    ['one word search', QUESTION, 3000],
    ['a second one for meetings', MEETING_QUESTION, 2500],
  ]) for (const route of ['think', 'unified']) await t.test(`${name}, ${route}`, async t => {
    const { ask } = slowBrain(t, { costMs: { keyword } });
    const { seconds, body } = await ask(q, { route });
    assert.ok(seconds <= (route === 'think' ? 27 : 7.5), `the owner waited ${seconds} seconds`);
    assert.equal(titles(body)[0], RIGHT_RECORD);
    assert.equal(body.degraded_reason, undefined);
    assert.ok(!gapTypes(body).includes('keyword_only_indexing'));
    assert.doesNotMatch(JSON.stringify(body), /Meaning search is still/);
  });
  await t.test('a read that really does not come back is still said', async t => {
    const { ask } = slowBrain(t, { costMs: { keyword: 3000 }, busy: [[0, 200, ['readiness']]] });
    const { seconds, body } = await ask(QUESTION, { route: 'unified' });
    assert.ok(seconds <= 7, `the owner waited ${seconds} seconds`);
    assert.equal(body.degraded_reason, 'projection-incomplete');
    assert.equal(titles(body)[0], RIGHT_RECORD);
  });
});

test('a question that names one file has its first result within 25 seconds, however it is asked', async t => {
  for (const q of ['What does the file Roofer call notes say about the leak?', 'open roofer call notes', 'roofer call notes.pdf leek maple hous'])
    await t.test(q, async t => {
      const { seconds, body } = await slowBrain(t).ask(q);
      assert.ok(seconds <= 25, `the owner waited ${seconds} seconds`);
      GETS.checked(body);
      assert.equal(titles(body)[0], RIGHT_RECORD);
      accepted(body);
    });
});

test('a quiet Brain that has nothing saved says so at once and is never called busy', async t => {
  for (const route of ['think', 'unified']) await t.test(route, async t => {
    const { ask, calls } = slowBrain(t, { records: 0 });
    const { seconds, body } = await ask(QUESTION, { route });
    assert.ok(seconds <= 5, `the owner waited ${seconds} seconds`);
    assert.ok(!JSON.stringify(body).includes(BUSY) && !JSON.stringify(body).includes(TOO_LONG));
    assert.match(body.answer, /\b0 record/);
    assert.equal(calls.models.length, 0);
  });
});

test('whenever the database starts to hang, the owner hears something useful within 45 seconds', async t => {
  for (const from of [0, 1, 3, 6, 14]) await t.test(`it hangs from second ${from}`, async t => {
    const { seconds, body } = await slowBrain(t, { busy: [[from, from + 180]] }).ask();
    assert.ok(seconds <= 45, `the owner waited ${seconds} seconds`);
    if (titles(body).length) assert.equal(titles(body)[0], RIGHT_RECORD);
    else GETS.busy(body);
    // When not even the owner's own corrections could be read, the reply says
    // so, and the check after an update asks again.
    if (body.owner_correction_notice) assert.match(body.answer, /Owner corrections could not be checked/);
    else accepted(body);
  });
});

test('Claude on the web and on a phone hears the same calm line', async t => {
  for (const [name, args] of [['ask', { question: QUESTION }], ['search', { query: QUESTION }]]) await t.test(name, async t => {
    const { seconds, result } = await slowBrain(t, { busy: [[0.6, 180]] }).askRemote(name, args);
    assert.ok(seconds <= 45, `the owner waited ${seconds} seconds`);
    const text = result.content[0].text;
    assert.ok(text.includes(BUSY), text.slice(0, 300));
    assert.doesNotMatch(text.replace(/Do NOT [^.]*\./g, ''), /nothing on this|nothing recorded|no match/i);
  });
});

test('pages that never arrive are not shown, and no model is paid to guess', async t => {
  const { ask, calls } = slowBrain(t, { busy: [[0, 200, ['page']]] });
  const { seconds, body } = await ask();
  assert.ok(seconds <= 45, `the owner waited ${seconds} seconds`);
  GETS.busy(body);
  assert.equal(calls.models.length, 0);
});

test('a draft or check that cannot be done in time is not started', async t => {
  const { ask, calls } = slowBrain(t, { busy: [[0.15, 25]] });
  GETS.records((await ask()).body);
  assert.equal(calls.models.length, 0, 'the owner does not pay for a draft nobody waits for');
});

test('a call that is left early is stopped, still counted at its highest price, and is not a service failure', async t => {
  for (const [name, brain, model] of [
    ['Claude writer', { writeMs: 30_000 }, WRITER], ['Claude checker', { checkMs: 30_000 }, CHECKER],
    ['built-in writer', { models: 'built-in', writeMs: 30_000 }, /^@cf\//],
  ]) await t.test(name, async t => {
    const { ask, calls, costs, afterwards } = slowBrain(t, brain);
    const { body } = await ask();
    GETS.records(body);
    assert.equal(body.answer_error, undefined, 'our own clock is no outage');
    if (name.startsWith('Claude')) assert.ok(calls.models.at(-1).stopped, 'the request is really cancelled');
    await afterwards();
    const left = costs().filter(row => row.status === 'timeout');
    assert.equal(left.length, 1);
    if (typeof model === 'string') assert.equal(left[0].model, model); else assert.match(left[0].model, model);
    assert.ok(left[0].micros > 0);
    assert.deepEqual(costs().filter(row => row.label === 'answer-check-outcome'), [], 'nothing was learned about the service');
  });
});

// A money question on one record that may support a money answer.
const QUOTE_QUESTION = 'How much did the roofer quote for the leak at the Maple house?';
const QUOTE = 'The roofer quoted $1,850 for the leak at the Maple house.';
const UNCITED = `${QUOTE} [RIGHT] The work takes 2 days.`;
function quoteBrain(t, drafts, options = {}) {
  const brain = slowBrain(t, { records: 0, rightTitle: 'Roof repair invoice', drafts, ...options });
  brain.save('quote', `Quote. ${QUOTE} The work takes 2 days.`, { title: 'Roof repair invoice', daysAgo: 75 });
  for (let i = 2; i <= 20; i++) brain.save('page-' + i, `House diary page ${i}. The Maple house was painted.`,
    { title: 'House diary ' + i, daysAgo: 90 + i });
  return brain;
}
for (const [name, drafts, options, within, written, supported] of [
  ['a good first draft is written once', [`${QUOTE} [RIGHT]`], {}, 25, 1, true],
  ['a last line that only repeats a known gap does not cost a second draft',
    [`${QUOTE} [RIGHT]\n\nHeads up: the newest source here is 75 days old, so a later quote may exist.`], {}, 25, 1, true],
  ['a figure without its source is still written again', [UNCITED, `${UNCITED} [RIGHT]`], {}, 31, 2, true],
  ['a draft without any source is still written again', [QUOTE, `${QUOTE} [RIGHT]`], {}, 31, 2, true],
  ['with a slow writer there is no second draft', [UNCITED, `${UNCITED} [RIGHT]`], { writeMs: 10_500 }, 29, 1, false],
]) test(`money in a draft: ${name}`, async t => {
  const { ask, calls } = quoteBrain(t, drafts, options);
  const { seconds, body } = await ask(QUOTE_QUESTION);
  assert.ok(seconds <= within, `the owner waited ${seconds} seconds`);
  assert.equal(calls.models.filter(call => !call.checking).length, written);
  assert.equal(calls.models.filter(call => call.checking).length, 1, 'every draft that is used was checked');
  assert.equal(body.evidence_gate.supported, supported);
  assert.ok(body.answer.includes(QUOTE), 'the record itself is always there');
  accepted(body);
});

test('money in a draft: a last line that says something of its own keeps the second draft and is never shown', async t => {
  for (const [line, own] of [['you will owe USD 9000 tomorrow.', /9000/], ['page 2 of the invoice is missing.', /invoice is missing/]]) await t.test(line, async t => {
    const { ask, calls } = quoteBrain(t, [`${QUOTE} [RIGHT]\n\nHeads up: ${line}`]);
    const { body } = await ask(QUOTE_QUESTION);
    assert.equal(calls.models.filter(call => !call.checking).length, 2);
    assert.doesNotMatch(body.answer, own);
  });
});

test('which last lines only repeat a gap the writer was told of', () => {
  const gapLines = [
    '- Newest source is 75 days old (2026-09-17, from the drive corpus) (a Drive file mtime, which may just be a sync touch rather than new content).',
    '- 5 of 8 sources carry no reliable date, so the recency judgement above rests only on the 3 that do.',
    '- Only 2 sources matched. Treat this as a weak signal.'];
  const body = `${QUOTE} [1]`, repeats = line => onlyGapLineUncited({ question: QUOTE_QUESTION, body,
    answer: `${body}\n\nHeads up: ${line}`, docs: [{ n: 1 }], gapLines });
  for (const line of ['the newest source here is 75 days old, so a later quote may exist.',
    'this quote is 75 days old and may have changed.', 'the newest document dates from September 17, 2026.',
    '5 of the 8 sources have no reliable date.', 'this rests on only 2 sources.']) assert.equal(repeats(line), true, line);
  for (const line of ['the newest source is 75 days old and 9 people disagree with it.', 'the work takes 2 days.',
    'page 2 of the contract is missing.', 'this contract has 2 open points.', '5 of the invoices are unsigned.',
    'the newest source is 75 days old, and the balance of the account is lower.', 'you will owe USD 9000 tomorrow.',
  ]) assert.equal(repeats(line), false, line);
});

test('cost notes are written after the answer, or before it when the platform makes no promise', async t => {
  let quick;
  await t.test('after the answer', async t => {
    const { ask, costs, afterwards } = slowBrain(t, { costMs: { cost_write: 5000 } });
    quick = (await ask()).seconds;
    assert.ok(quick <= 25, `the owner waited ${quick} seconds`);
    await afterwards();
    assert.deepEqual(costs().filter(row => row.micros).map(row => [row.label, row.status]), [['rag-think', 'ok'], ['rag-evidence-gate', 'ok']]);
  });
  await t.test('without the promise', async t => {
    const { ask, costs } = slowBrain(t, { costMs: { cost_write: 1500 } });
    await ask(QUESTION, { staysUp: false });
    assert.equal(costs().filter(row => row.micros).length, 2, 'both are saved before the answer leaves');
  });
});

test('the spending limit never opens because the database is slow', async t => {
  await t.test('today\'s total cannot be read: the small allowance still answers', async t => {
    const { ask, calls } = slowBrain(t, { busy: [[0, 200, ['cost_read']]] });
    const { seconds, body } = await ask();
    GETS.checked(body);
    assert.ok(seconds <= 27, `the owner waited ${seconds} seconds`);
    assert.equal(calls.statements.filter(row => row.kind === 'cost_read').length, 1, 'asked once, waited for once');
  });
  await t.test('and it is really small', async t => {
    const { ask, calls } = slowBrain(t, { busy: [[0, 200, ['cost_read']]], extraEnv: { DAILY_LLM_CAP_USD: '0.1' } });
    const { body } = await ask();
    assert.equal(calls.models.length, 1, 'the draft used it up, so the check is refused');
    assert.notEqual(body.evidence_gate?.supported, true);
    assert.equal(titles(body)[0], RIGHT_RECORD);
  });
  await t.test('a day that reached the limit stays closed', async t => {
    const { ask, calls, clock } = slowBrain(t, { spentToday: 11, busy: [[100, 300, ['cost_read']]] });
    await ask();
    await clock.finish(clock.sleep(101_000));
    const { body } = await ask();
    assert.equal(calls.models.length, 0);
    assert.equal(titles(body)[0], RIGHT_RECORD, 'the owner still gets the records');
  });
});

test('a Brain without the cost table gets one; every other Brain is not asked', async t => {
  await t.test('missing', async t => {
    const { db, ask, costs, afterwards } = slowBrain(t);
    db.exec('DROP TABLE llm_call_log');
    GETS.checked((await ask()).body);
    await afterwards();
    assert.equal(costs().filter(row => row.micros).length, 2);
  });
  await t.test('there', async t => {
    const { ask, calls } = slowBrain(t);
    await ask();
    assert.equal(calls.statements.filter(({ kind }) => kind === 'cost_table').length, 0);
  });
});

test('the installer\'s proof question keeps waiting for its writer', async t => {
  const { ask, calls } = slowBrain(t, { writeMs: 40_000 });
  const { body } = await ask(INSTALL_SMOKE_QUESTION);
  assert.equal(calls.models[0].stopped, undefined);
  assert.ok(!JSON.stringify(body).includes(TOO_LONG));
});

test('the check after an update accepts the two new lines only where they belong', async t => {
  const late = (await slowBrain(t, { writeMs: 30_000 }).ask()).body;
  const refused = (name, change) => {
    const body = structuredClone(late);
    change(body);
    assert.notEqual(answerResponseContractDiagnostic(body), null, name);
  };
  accepted(late);
  refused('an extra sentence', body => { body.answer = body.answer.replace(TOO_LONG, TOO_LONG + ' The roof is fine.'); });
  refused('a changed line', body => { body.answer = body.answer.replace('best matching', 'final'); });
  refused('the line without its gap', body => { body.gaps = body.gaps.filter(gap => gap.type !== 'answer_time_limit'); });
  refused('the line in front of a written answer', body => { body.answer_contract.rung = 1; });
  refused('the line without records', body => { body.citations = []; });
});

test('the check after an update refuses a busy line with anything added', async t => {
  const busy = (await slowBrain(t, { busy: [[0.15, 180]] }).ask()).body;
  accepted(busy);
  for (const [name, change] of [
    ['an added claim', body => { body.answer = body.answer.replace(BUSY, BUSY + ' You owe nothing.'); }],
    ['the line twice', body => { body.answer = BUSY + ' ' + body.answer; }],
    ['more confidence', body => { body.confidence.percent = 30; }],
  ]) {
    const body = structuredClone(busy);
    change(body);
    assert.notEqual(answerResponseContractDiagnostic(body), null, name);
  }
});

test('a route that hangs outside every step still ends, and claims no absence', async t => {
  const { clock } = slowBrain(t), env = withAnswerBudget({});
  await assert.rejects(clock.finish(wholeRoute(env, () => new Promise(() => {}))), AnswerTimeError);
  assert.equal(clock.seconds(), 55);
  assert.equal(couldNotLook(env), true);
  assert.equal(couldNotLook({}), false, 'a route without a clock never uses the busy line');
});

test('a read with an end stops waiting, and a batch still gets the real statements', async () => {
  const real = { bind: () => real, all: async () => 'rows' }, batches = [], reads = [];
  const env = limitedEnv({ DB: { prepare: () => real, batch: async list => { batches.push(list); } } }, start => { reads.push(1); return start(); });
  const statement = env.DB.prepare('SELECT 1').bind(1);
  assert.equal(await statement.all(), 'rows');
  await env.DB.batch([statement]);
  assert.equal(reads.length, 2, 'both go through the clock');
  assert.equal(batches[0][0], real);
});
