import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { answerSelfcheckLines, readAnswerSelfcheck } from '../operations/answer-selfcheck.mjs';
import { PRIVATE_UPDATE_OUTCOME_ENV } from '../operations/private-update-recovery.mjs';
import { recordSupportEvent, previewSupportJournal, previewSupportEvent } from '../support-journal.mjs';

const receipt = () => ({ money: Array.from({ length: 10 }, (_, i) => ({
  question: i + 1, pass: true, difference: 'none', confidence: 'High', coverage: 'verified',
})), document: true });
const incomplete = () => {
  const value = receipt();
  for (const n of [4, 8]) Object.assign(value.money[n - 1], {
    pass: false, difference: 'unknown', coverage: 'incomplete', confidence: 'unknown',
  });
  value.document = false;
  return value;
};
const mismatch = () => {
  const value = incomplete();
  Object.assign(value.money[3], { difference: 'small', confidence: 'High', coverage: 'verified' });
  return value;
};
function harness(value, extras = {}) {
  const requests = [], notes = [];
  const input = {
    baseUrl: async () => 'https://brain.invalid',
    resolveKey: () => crypto.randomUUID(),
    request: async (url, init) => { requests.push([new URL(url).pathname, init.method, init.redirect]); return Response.json(value); },
    recordNote: note => { notes.push(note); return { event_id: 'evt_' + '0'.repeat(32) }; },
    ...extras,
  };
  return { requests, notes, run: () => readAnswerSelfcheck(input), input };
}

test('green receipt renders one calm owner line and keeps the passed decision', async () => {
  const h = harness(receipt());
  const result = await h.run();
  assert.equal(h.requests.length, 1);
  assert.equal(result.passed, true);
  assert.equal(result.lines.length, 1);
  assert.doesNotMatch(result.lines[0], /Money answer|confidence|%/i);
  assert.equal(h.notes.length, 0);
});

test('incomplete checks reach the decision, retain three notes, and promise no retry or notification', async () => {
  const h = harness(incomplete());
  const result = await h.run();
  assert.deepEqual(h.requests, [['/api/admin/brain/answer-selfcheck', 'POST', 'error']]);
  assert.equal(result.passed, false);
  assert.equal(result.lines.length, 1);
  assert.match(result.lines[0], /not complete yet/);
  assert.match(result.lines[0], /local support note has been saved/);
  assert.doesNotMatch(result.lines[0], /fail|warm|tonight|sent|confidence|%/i);
  assert.deepEqual(h.notes.map(note => note.question), [4, 8, 'document']);
  assert.equal(h.notes[0].difference, 'unknown');
});

for (const difference of ['small', 'large']) {
  test(`${difference} mismatch at High overrides incomplete and citation results`, async () => {
    const value = mismatch(); value.money[3].difference = difference;
    const h = harness(value);
    const result = await h.run();
    assert.equal(h.requests.length, 1);
    assert.equal(result.passed, false);
    assert.match(result.lines[0], /money check needs an installer review/);
    assert.doesNotMatch(result.lines[0], /warm|not complete yet|passed|High|%/);
    assert.equal(h.notes[0].difference, difference);
    assert.equal(h.notes[0].confidence, 'High');
    const green = await harness(receipt()).run();
    assert.equal(green.passed, true);
    assert.notEqual(result.lines[0], green.lines[0]);
  });
}

test('contradictory or malformed receipt cannot erase a numeric mismatch', async () => {
  for (const corrupt of [value => { value.money[3].pass = true; }, value => { value.money.pop(); }]) {
    const value = mismatch(); corrupt(value);
    const h = harness(value), result = await h.run();
    assert.equal(h.requests.length, 1);
    assert.equal(result.passed, false);
    assert.match(result.lines[0], /money check needs an installer review/);
    assert.ok(h.notes.some(note => note.difference === 'small'));
  }
});

test('note write failure leaves mismatch visible and does not claim a saved or sent note', async () => {
  let writes = 0;
  const h = harness(mismatch(), { recordNote: () => { writes++; throw new Error('synthetic write problem'); } });
  const result = await h.run();
  assert.ok(writes > 0);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /money check needs an installer review/);
  assert.match(result.lines[0], /could not be saved/);
  assert.doesNotMatch(result.lines[0], /has been saved|sent|synthetic/);
});

test('transport and malformed receipts are incomplete, keep private values out of notes, and have a green control', async () => {
  for (const value of [null, { money: [], document: false }, { money: receipt().money, document: 'synthetic-private-content' }]) {
    const h = harness(value), result = await h.run();
    assert.equal(h.requests.length, 1);
    assert.equal(result.passed, false);
    assert.equal(result.lines.length, 1);
    assert.equal(h.notes[0].question, 'receipt');
    assert.doesNotMatch(JSON.stringify(h.notes), /synthetic-private-content/);
  }
  let calls = 0;
  const failed = harness(null, { request: async () => { calls++; throw new Error('synthetic-private-content'); } });
  const result = await failed.run();
  assert.equal(calls, 1);
  assert.equal(result.passed, false);
  assert.equal(failed.notes.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-content/);
  assert.equal((await harness(receipt()).run()).passed, true);
});

test('details retain all eleven checks and classified metadata', async () => {
  const h = harness(mismatch(), { details: true }), result = await h.run();
  assert.equal(h.requests.length, 1);
  assert.equal(result.lines.length, 11);
  assert.match(result.lines[3], /Money answer 4.*fail.*difference=small.*coverage=verified/);
  assert.doesNotMatch(result.lines.join('\n'), /confidence|High|\d+%/u);
  assert.match(result.lines[7], /Money answer 8.*fail.*difference=unknown/);
  assert.match(result.lines[10], /Document citation check.*fail/);
});

test('real local journal round-trips the per-question note without free text', async () => {
  const root = mkdtempSync(join(tmpdir(), 'answer-note-'));
  const options = { root, now: () => new Date('2026-11-28T12:00:00Z'), platform: 'linux' };
  const h = harness(mismatch(), { recordNote: note => recordSupportEvent({
    command: 'update', source: 'installer', errorCode: note.difference === 'small' ? 'SAFETY_REVIEW_REQUIRED' : 'UPDATE_SELFCHECK_NOT_CHECKED',
    answerSelfcheck: note,
  }, options) });
  const result = await h.run();
  assert.equal(h.requests.length, 1);
  assert.match(result.lines[0], /local support note has been saved/);
  const events = previewSupportJournal(options).trim().split('\n').map(JSON.parse);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(event => event.answer_selfcheck.question).sort((a, b) => String(a).localeCompare(String(b))), [4, 8, 'document']);
  assert.equal(events.find(event => event.answer_selfcheck.question === 4).answer_selfcheck.difference, 'small');
  const eventInput = { command: 'doctor', source: 'installer', errorCode: 'UPDATE_SELFCHECK_NOT_CHECKED' };
  const unknownNote = { question: 4, pass: false, difference: 'unknown', confidence: 'unknown', coverage: 'incomplete' };
  assert.ok(previewSupportEvent({ ...eventInput, answerSelfcheck: { question: 'document', pass: false, difference: 'unknown', confidence: 'unknown', coverage: 'incomplete' } }, options));
  for (const bad of [{ ...unknownNote, query: 'synthetic-private-content' }, { ...unknownNote, question: 11 }, { ...unknownNote, confidence: 'synthetic-private-content' }]) {
    assert.throws(() => previewSupportEvent({ ...eventInput, answerSelfcheck: bad }, options), /self-check/);
  }
});

const source = readFileSync(new URL('../brain.mjs', import.meta.url), 'utf8');
function sourceFunction(start, end, context) {
  const body = source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  assert.ok(body.length > 100, 'production decision body was located');
  return vm.runInNewContext(`(${body.trim()})`, context);
}

test('real doctor finish path uses one line by default and eleven with details', async () => {
  for (const details of [false, true]) {
    const h = harness(mismatch()); const rows = [];
    const finish = sourceFunction('async function finishDoctor(', '\n\n/**', {
      doctorSummarize: () => ({ fatal: 0 }), ownerDoctorRow: () => null,
      ownerDailyRefreshRow: () => null, IS_MAIN: false, readAnswerSelfcheck,
      updateAnswerSelfcheckInputs: (_path, _manifest, options) => ({ ...h.input, details: options.details === true }),
    });
    await finish([], { ownerChecklist: true, doctorManifest: {}, manifestPath: 'synthetic.manifest.json',
      options: { details, dailyRefreshOptions: { platform: 'linux' }, answerSelfcheckOptions: {}, reportChecklist: row => rows.push(row) },
    });
    assert.equal(h.requests.length, 1);
    assert.equal(rows.length, details ? 11 : 1);
    assert.match(rows[details ? 3 : 0], details ? /Money answer 4/ : /installer review/);
  }
});

test('real update and doctor input builder wire the local support callback and details flag', async () => {
  const recorded = [];
  const inputs = sourceFunction('function updateAnswerSelfcheckInputs(', '\n\n/** Shared completion observation', {
    IS_MAIN: false,
  });
  const h = harness(mismatch());
  const input = inputs('synthetic.manifest.json', { brain: { domain: 'brain.invalid' } }, {
    details: true, answerSelfcheckCommand: 'doctor', answerSelfcheckOptions: { request: h.input.request, resolveKey: h.input.resolveKey },
    recordAnswerSelfcheckNote: event => { recorded.push(event); return { event_id: 'evt_' + '0'.repeat(32) }; },
  });
  const result = await readAnswerSelfcheck(input);
  assert.equal(input.retryTransient, false, 'doctor retains its strict one-pass check');
  assert.equal(inputs('synthetic.manifest.json', { brain: { domain: 'brain.invalid' } }, {
    answerSelfcheckOptions: { request: h.input.request, resolveKey: h.input.resolveKey },
  }).retryTransient, true, 'the update opts into one bounded replay');
  assert.equal(h.requests.length, 1);
  assert.equal(result.lines.length, 11);
  assert.equal(recorded.length, 3);
  assert.equal(recorded[0].command, 'doctor');
  assert.equal(recorded[0].errorCode, 'SAFETY_REVIEW_REQUIRED');
  assert.equal(recorded[0].answerSelfcheck.question, 4);
  // Before completion took responsibility for the advisory, the closing always included it.
  const completionHandlesAnswers = source.includes('answers: answerSelfcheckResult,');
  const start = source.indexOf(completionHandlesAnswers ? '  const showAnswerRows ='
    : '  safelyReportUpdateResult(options.reportUpdateFinish ?? printOwnerChecklist,\n    [closing,');
  const end = source.indexOf('  safelyReportUpdateResult(options.reportUpdateSchedulers', start);
  assert.ok(start >= 0 && end > start, 'the production update closing decision was located');
  const normal = await harness(mismatch()).run();
  assert.match(normal.lines[0], /installer review/);
  const green = harness(receipt()), greenResult = await green.run();
  assert.equal(green.requests.length, 1, 'the green classified receipt was read');
  const closing = 'Synthetic update closing';
  for (const [classified, details, expectedRows] of [
    [normal, false, completionHandlesAnswers ? [] : normal.lines],
    [result, true, result.lines],
    [greenResult, false, greenResult.lines],
  ]) {
    const rendered = [];
    let decisions = 0;
    vm.runInNewContext(source.slice(start, end), {
      safelyReportUpdateResult: (report, message) => { decisions++; report(message); },
      options: { details, reportUpdateFinish: message => rendered.push(message) },
      process: { exitCode: 0, env: {} }, PRIVATE_UPDATE_OUTCOME_ENV,
      reconcileOwnerAgents: true, ownerAgentRefreshResult: { status: 'ready' },
      printOwnerChecklist: () => assert.fail('the injected output boundary must be used'),
      closing, answerSelfcheckResult: classified,
      customApiMoveLine: undefined, finishedBrain: undefined,
      finishedBrainLines: () => assert.fail('no independent finish reading was supplied'),
    });
    assert.equal(decisions, 1, 'the closing decision was reached once');
    assert.deepEqual(rendered, [[closing, ...expectedRows].join('\n')]);
    assert.doesNotMatch(rendered[0], /confidence|High|\d+%/u);
  }
});

test('doctor dispatcher accepts and forwards details through the production branch', async () => {
  let reached = 0;
  const dispatch = sourceFunction('async function dispatchDoctor(', '\n/* ------------------------------------------------- brain import bank', {
    process: { argv: ['node', 'brain', 'doctor', '--details'] }, repairCliFlag: () => false,
    parseFlags: () => ({ details: true }), DOCTOR_FLAGS: source.match(/const DOCTOR_FLAGS = (\[[^;]+\]);/)[1],
    assertKnownFlags: (_flags, known) => { reached++; assert.match(known, /details/); },
    cmdDoctor: (_manifest, options) => options,
  });
  const options = await dispatch('synthetic.manifest.json');
  assert.equal(reached, 1);
  assert.equal(options.details, true);
});


test('result-key disagreement also needs review even when the numeric difference is unknown', async () => {
  const value = receipt();
  Object.assign(value.money[7], { pass: false, difference: 'unknown', coverage: 'limited' });
  const h = harness(value), result = await h.run();
  assert.equal(h.requests.length, 1);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /money check needs an installer review/);
  assert.equal(h.notes[0].question, 8);
  assert.equal(h.notes[0].difference, 'unknown');
  assert.equal((await harness(receipt()).run()).passed, true);
});

test('extra private receipt fields never enter a support event or owner output', async () => {
  const value = mismatch();
  value.money[3].detail = 'synthetic-private-content';
  value.money[3].amount = 123456789;
  const h = harness(value), result = await h.run();
  assert.equal(h.requests.length, 1);
  assert.equal(h.notes.length, 3);
  assert.doesNotMatch(JSON.stringify({ notes: h.notes, result }), /synthetic-private-content|123456789/);
  assert.match(result.lines[0], /installer review/);
});
