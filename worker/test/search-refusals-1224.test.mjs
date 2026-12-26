// SEARCHSPEED-1224: a database with no room refuses a read (code 7429).
//
// One refusal must not cost the owner half a search, so every stage asks once
// more after a short pause. A second refusal must never look like a complete
// search: the reply says so above the records it did find, and a search that
// found none never turns into "nothing is recorded".
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { looksLikeRefusal } from '../../eval/scorer.mjs';
import { withAnswerBudget } from '../src/lib/answer-budget.js';
import { documentAnswerUsesExcerpts } from '../src/lib/connector-answer.js';
import { documentAnswerHasRefusal, INSTALL_SMOKE_QUESTION, renderInstallSmokeAnswer } from '../src/lib/document-answer-reading.js';
import { PUBLIC_INSTALL_SMOKE_CONTENT, PUBLIC_INSTALL_SMOKE_TITLE } from '../src/lib/install-smoke.js';
import { emptyRetrievalDisclosure, PARTIAL_SEARCH_LINE, searchPartFailed, withoutPartialSearchLine } from '../src/lib/retrieval-status.js';
import { search } from '../src/lib/store-d1.js';
import { createProductFixture } from './product-contract-fixture.mjs';

const NOW = Date.parse('2026-12-06T11:00:00Z'), DAY = 86_400_000;
const LINE = 'This search was not complete: your Brain could not finish every part of it. ' +
  'There may be more in your records than you see here. Please ask again in a few minutes.';
// Everything that would tell the owner that a record does not exist.
const NOTHING_THERE = /nothing (?:is |was )?(?:recorded|found)|has nothing on|no record|not found in 0|nothing matched|did not find|didn't find/i;
const QUESTION = 'What is the status of the cobalt delivery?';
const MEETING = 'What did our meeting say about the cobalt delivery?';
const ALWAYS = 99;

const refusal = () => Object.assign(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'), { code: 7429 });

// Which part of the search does this statement belong to?
function partOf(sql, params) {
  const hint = params.includes('meeting') ? 'hint ' : '';
  if (/keyword_recovery_candidates/.test(sql)) return 'smaller keyword plan';
  if (/chunks_fts MATCH/.test(sql)) return hint + (/turnover/.test(params[0]) ? 'other words' : 'keyword');
  if (/WHERE \(?c\.chunk_uid IN/.test(sql)) return hint + 'records of the vector matches';
  if (/name-variant-metadata/.test(sql)) return 'names';
  if (/WITH bounded AS MATERIALIZED/.test(sql)) return 'readiness';
  return null;
}

async function brain(t, { refuse = {}, error = refusal, meaning = true } = {}) {
  const f = await createProductFixture();
  t.after(() => f.close());
  const clock = { now: NOW };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const day = new Date(NOW - DAY).toISOString();
  f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds)
    VALUES ('records','upload','ready',?,?,?,8640000)`, day, day, day);
  const save = (id, title, text, category = 'memo') => {
    f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,category,ingested_at,content_hash,meta,document_date,date_reliable,text_source,text_reliable)
      VALUES (?,'records',?,?,?,?,?,'{}',?,1,'native',1)`, 'records:' + id, id, title, category, NOW, 'hash-' + id, NOW - 3 * DAY);
    f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,category,document_date)
      VALUES (?,?,0,?,'records',?,?,?)`, 'records:' + id + '#0', 'records:' + id, text, title, category, NOW - 3 * DAY);
  };
  // More memos than one page of the main search holds; the meeting is only
  // reached through the lane of its own for questions that name a meeting.
  for (let i = 0; i < 130; i++) save('memo-' + i, 'Depot memo ' + i, `The cobalt delivery number ${i} is ready. Cobalt delivery status: ready.`);
  save('meeting', 'Depot meeting', `${'The weather and the lunch were talked over at length. '.repeat(12)}The delivery needs a second truck.`, 'meeting');
  f.raw("UPDATE install_state SET vector_projection_status='verified', vector_projection_bootstrap_base_count=131");
  const reads = {}, asked = { vectors: 0, embeddings: 0 }, pauses = [], left = { ...refuse };
  f.env.VECTORIZE.describe = async () => ({ vectorCount: 131 });
  f.env.VECTORIZE.query = async (_vector, { filter } = {}) => {
    asked.vectors++;
    const ids = filter ? ['meeting'] : Array.from({ length: 5 }, (_, i) => 'memo-' + (i + 120));
    return { matches: meaning ? ids.map((id, i) => ({ id: `records:${id}#0`, score: 0.9 - i / 100 })) : [] };
  };
  const run = f.env.AI.run;
  f.env.AI.run = async (...args) => { if (String(args[0]).includes('bge-')) asked.embeddings++; return run(...args); };
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  const wrap = statement => ({ ...statement, bind: (...args) => wrap(statement.bind(...args)),
    ...Object.fromEntries(['all', 'first'].map(method => [method, async () => {
      const part = partOf(statement.sql, statement.params);
      if (part) {
        reads[part] = (reads[part] || 0) + 1;
        if (left[part] > 0) { left[part]--; throw error(); }
      }
      return statement[method]();
    }])) });
  f.env.DB.prepare = sql => wrap(prepare(sql));
  // The pause after a refusal is noted, not waited for.
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (resolve, ms, ...args) => {
    if (ms < 150 || ms > 350) return wait(resolve, ms, ...args);
    pauses.push(ms);
    clock.pause?.();
    return queueMicrotask(resolve);
  });
  const ask = async (route, q = QUESTION) => {
    const response = await f.post('/api/rag/' + route, { q, limit: 8, rerank: 0 }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { f, ask, reads, asked, pauses, left, clock, save };
}

const rows = body => body.results.map(row => row.doc_uid);
function complete(body) {
  assert.equal(body.degraded, undefined, body.degraded_reason);
  assert.ok(!body.answer.includes('not complete'), body.answer.slice(0, 200));
}
function saysIncomplete(body, reason) {
  assert.equal(body.degraded_reason, reason);
  assert.ok(body.results.length > 0, 'the other part still found records');
  assert.ok(body.answer.startsWith(LINE + '\n\n'), body.answer.slice(0, 200));
  assert.ok(body.confidence.percent <= 10, 'an unfinished search supports no certainty');
  assert.ok(!(body.gaps || []).some(gap => gap.type === 'no_results'));
  assert.doesNotMatch(body.answer, NOTHING_THERE);
}
function saysNothingIsKnown(body) {
  assert.deepEqual(body.results, []);
  assert.ok(body.degraded, 'the search is marked as unfinished');
  assert.notEqual(body.status, 'no_results');
  assert.ok(!(body.gaps || []).some(gap => gap.type === 'no_results'), JSON.stringify(body.gaps));
  assert.match(body.answer, /the search is incomplete and matching records may be missing/);
  assert.doesNotMatch(body.answer, NOTHING_THERE);
  assert.doesNotMatch(body.notice || '', NOTHING_THERE);
  assert.equal(body.answer_contract.rung, 4);
  assert.ok(body.confidence.percent <= 10);
}

for (const route of ['unified', 'think']) {
  // The remote and the local assistant, the page and the command line all read
  // the answer of one of these two routes.
  const accepted = body => route === 'think' && assert.equal(answerResponseContractDiagnostic(body), null,
    'the check after an update knows this reply');

  test(`${route}: one refused read of the vector matches costs the owner nothing`, async t => {
    const healthy = await (await brain(t)).ask(route);
    complete(healthy);
    t.mock.restoreAll();
    const b = await brain(t, { refuse: { 'records of the vector matches': 1 } });
    const body = await b.ask(route);
    complete(body);
    assert.deepEqual(rows(body), rows(healthy), 'the same records in the same order');
    assert.equal(body.answer, healthy.answer);
    assert.equal(b.reads['records of the vector matches'], 2);
    assert.equal(b.asked.vectors, 1, 'the vector index is not asked again');
    assert.equal(b.asked.embeddings, 1, 'the question is not embedded again');
    assert.equal(b.pauses.length, 1, 'one short pause');
  });

  test(`${route}: vector matches refused twice are named above the records`, async t => {
    const b = await brain(t, { refuse: { 'records of the vector matches': ALWAYS } });
    const body = await b.ask(route);
    saysIncomplete(body, 'vector-query-failed');
    accepted(body);
    assert.equal(b.reads['records of the vector matches'], 2, 'never a third read');
    assert.equal(b.pauses.length, 1);
  });

  test(`${route}: a refused keyword search says what it did not read, after its one smaller plan`, async t => {
    for (const [refuse, reason] of [[{ keyword: ALWAYS }, 'bounded-keyword-recovery'],
      [{ keyword: ALWAYS, 'smaller keyword plan': ALWAYS }, 'bounded-keyword-recovery-failed']]) {
      const b = await brain(t, { refuse });
      const body = await b.ask(route);
      saysIncomplete(body, reason);
      accepted(body);
      assert.equal(b.reads.keyword, 1);
      assert.equal(b.reads['smaller keyword plan'], 1);
      t.mock.restoreAll();
    }
  });

  test(`${route}: a search that was refused and found no record never says that nothing is recorded`, async t => {
    const cases = [
      // The words are nowhere, and one half of the search did not run.
      ['the keyword search, and its smaller plan is empty', { refuse: { keyword: 1 }, meaning: false }, 'Which zinc permit expired?'],
      ['the keyword search twice', { refuse: { keyword: ALWAYS, 'smaller keyword plan': ALWAYS }, meaning: false }, QUESTION],
      ['the vector matches', { refuse: { 'records of the vector matches': ALWAYS } }, 'Which zinc permit expired?'],
      ['every part', { refuse: { keyword: ALWAYS, 'smaller keyword plan': ALWAYS, 'records of the vector matches': ALWAYS } }, QUESTION],
    ];
    for (const [name, options, question] of cases) {
      const b = await brain(t, options);
      const body = await b.ask(route, question);
      saysNothingIsKnown(body);
      accepted(body);
      assert.ok(!body.answer.includes(LINE), name + ': the line belongs above records only');
      t.mock.restoreAll();
    }
    // The control: the same question to a Brain that answers may say it.
    const body = await (await brain(t, { meaning: false })).ask(route, 'Which zinc permit expired?');
    assert.match(body.answer, /^Not found in 0 records returned by this search/);
  });
}

test('the lane for a named source asks once more too, and a second refusal is said', async t => {
  const found = body => rows(body).includes('records:meeting');
  const healthy = await (await brain(t)).ask('think', MEETING);
  complete(healthy);
  assert.ok(found(healthy), 'only that lane reaches the meeting');
  t.mock.restoreAll();
  for (const part of ['hint keyword', 'hint records of the vector matches']) {
    const once = await brain(t, { refuse: { [part]: 1 } });
    const body = await once.ask('think', MEETING);
    complete(body);
    assert.deepEqual(rows(body), rows(healthy), part);
    assert.equal(once.reads[part], 2);
    t.mock.restoreAll();
    const twice = await brain(t, { refuse: { [part]: ALWAYS } });
    saysIncomplete(await twice.ask('think', MEETING), part.includes('vector') ? 'vector-query-failed' : 'keyword-query-failed');
    assert.equal(twice.reads[part], 2);
    t.mock.restoreAll();
  }
  // Before this, a lane that broke for another reason stayed a matter of the log.
  const broken = await brain(t, { refuse: { 'hint keyword': ALWAYS }, error: () => new Error('D1_ERROR: no such column: x') });
  complete(await broken.ask('think', MEETING));
  assert.equal(broken.reads['hint keyword'], 1);
});

test('the reads for other words and for names ask once more, and share that one repeat', async t => {
  const question = 'What is the revenue breakdown for Ravensport?';
  const healthy = await brain(t);
  complete(await healthy.ask('unified', question));
  assert.ok(healthy.reads['other words'] && healthy.reads.names, 'both reads belong to this question');
  t.mock.restoreAll();
  for (const part of ['other words', 'names']) {
    const once = await brain(t, { refuse: { [part]: 1 } });
    complete(await once.ask('unified', question));
    assert.equal(once.reads[part], 2, part);
    t.mock.restoreAll();
  }
  const both = await brain(t, { refuse: { 'other words': 1, names: 1 } });
  const body = await both.ask('unified', question);
  assert.equal(body.degraded_reason, 'keyword-query-failed');
  assert.equal(both.reads['other words'], 2);
  assert.ok(!(both.reads.names > 1), 'the keyword stage had its one repeat');
  assert.equal(both.pauses.length, 1);
});

test('only a refusal is repeated: a read that may still run, or a broken one, is not', async t => {
  for (const message of ['D1_ERROR: query timed out', 'D1_ERROR: no such column: missing', 'D1_ERROR: internal error']) {
    const b = await brain(t, { refuse: { 'records of the vector matches': ALWAYS }, error: () => new Error(message) });
    const body = await b.ask('unified');
    assert.equal(b.reads['records of the vector matches'], 1, message);
    assert.deepEqual(b.pauses, []);
    saysIncomplete(body, 'vector-query-failed');
    t.mock.restoreAll();
  }
});

test('readiness keeps its single read', async t => {
  const b = await brain(t, { refuse: { readiness: ALWAYS } });
  await b.ask('unified');
  assert.equal(b.reads.readiness, 1);
});

test('no second read starts after the time of the search is over', async t => {
  const b = await brain(t, { refuse: { 'records of the vector matches': ALWAYS } });
  b.clock.pause = () => { b.clock.now += 60_000; };
  const result = await search(withAnswerBudget(b.f.env), { query: QUESTION, embedding: [0.1], limit: 5, now: NOW });
  assert.equal(b.pauses.length, 1);
  assert.equal(b.reads['records of the vector matches'], 1, 'the time was over after the pause');
  assert.equal(result.degraded_reason, 'vector-query-failed');
  assert.ok(result.results.length > 0, 'the keyword half is still there');
});

test('the line is one exact sentence for the owner, and no other text can pass for it', async t => {
  assert.equal(PARTIAL_SEARCH_LINE, LINE);
  assert.equal(looksLikeRefusal(LINE), false, 'a found record is no refusal');
  assert.equal(documentAnswerHasRefusal(LINE), false);
  assert.doesNotMatch(LINE, NOTHING_THERE);
  assert.doesNotMatch(LINE, /`|brain health|vector|index|D1|7429/, 'no technical word');
  // The states of a Brain that is still being built are no failed part.
  for (const reason of ['projection-catching-up', 'projection-incomplete', 'projection-count-mismatch', 'embedding-unavailable',
    'document-scope-keyword-only', 'zone-scope-keyword-only', 'entity-vector-authority-unindexed', null, undefined]) {
    assert.equal(searchPartFailed(reason), false, String(reason));
  }
  assert.equal(emptyRetrievalDisclosure('vector', 'vector-query-failed').unavailable, true);

  const b = await brain(t, { refuse: { 'records of the vector matches': ALWAYS } });
  const body = await b.ask('think');
  assert.equal(answerResponseContractDiagnostic(body), null);
  const refused = change => assert.notEqual(answerResponseContractDiagnostic(change), null);
  refused({ ...body, answer: body.answer.replace('There may be more', 'There is no more') });
  refused({ ...body, answer: LINE + '\n\n' + body.answer });
  refused({ ...body, degraded: undefined, degraded_reason: undefined });
  refused({ ...body, degraded: 'vector', degraded_reason: 'projection-catching-up' });
  // It belongs above records. A reading without any has its own first sentence.
  const empty = await b.ask('think', 'Which zinc permit expired?');
  assert.equal(answerResponseContractDiagnostic(empty), null);
  refused({ ...empty, answer: LINE + '\n\n' + empty.answer });

  // The assistants are told the same thing about the reading below the line.
  const quoted = { answer_contract: { kind: 'document', rung: 1 }, degraded_reason: 'vector-query-failed',
    answer: 'As of 2026-12-05, the record "Depot memo" says: "Ready." [1].' };
  assert.equal(documentAnswerUsesExcerpts(quoted), true);
  assert.equal(documentAnswerUsesExcerpts({ ...quoted, answer: LINE + '\n\n' + quoted.answer }), true);
  assert.equal(withoutPartialSearchLine({ ...quoted, answer: LINE + '\n\n' + quoted.answer }).answer, quoted.answer);
});

test('the fixed answer of the install check stays as it is', async t => {
  const b = await brain(t, { refuse: { 'records of the vector matches': ALWAYS } });
  b.save('proof', PUBLIC_INSTALL_SMOKE_TITLE, PUBLIC_INSTALL_SMOKE_CONTENT);
  const body = await b.ask('think', INSTALL_SMOKE_QUESTION);
  assert.equal(body.degraded_reason, 'vector-query-failed');
  assert.ok(body.citations.length > 0);
  assert.ok(!body.answer.includes('not complete'));
  const canonical = renderInstallSmokeAnswer(body.answer_contract, body.citations, body.gaps);
  assert.equal(canonical?.matches, true);
  assert.equal(body.answer, canonical.answer);
});
