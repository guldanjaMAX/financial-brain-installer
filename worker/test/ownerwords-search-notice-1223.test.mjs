// ENDOWNERWORDS-1223: the line above a list of saved records on the page (Home search, Documents).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createProductFixture } from './product-contract-fixture.mjs';

const page = new URL('../../frontend/src/lib/retrieval-status.js', import.meta.url);
const skip = !existsSync(page); // The packed product carries only the built page.
const { searchNotice: shown } = skip ? {} : await import(page);

test('a search with results never says that the records did not support an answer', { skip }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-02T00:00:00.000Z") });
  const f = await createProductFixture();
  try {
    // A folder that is connected while its full history is still unproven: the normal state of a young Brain.
    const day = '2026-12-01T00:00:00.000Z', ms = Date.parse(day);
    f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at) VALUES ('files','drive','ready',?,?)", day, day);
    f.raw("INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash) VALUES ('files:a','files','a','Harbor storage contract',?,1,?,'a')", ms, ms);
    f.raw("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date) VALUES ('files:a:0','files:a',0,'Harbor storage contract, monthly fee and dates.','files','Harbor storage contract',?)", ms);
    const response = await f.post('/api/rag/unified', { q: 'Harbor storage contract', limit: 25 }, await f.ownerHeaders());
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.results.length, 1, 'the record was found');
    assert.equal(body.status, 'coverage_incomplete', 'the normal state of a young Brain was reached');
    const line = shown(body, true);
    assert.doesNotMatch(line, /did not support an answer|candidate records|not yet proven complete|provisional/, line);
    assert.equal(line, 'These are the records found so far. Some of your records may still be loading, so there may be more.');
  } finally { f.close(); }
});

const DOWN = [['fts', 'keyword-query-failed'], ['retrieval', 'keyword-and-vector-query-failed'], ['vector', 'projection-count-mismatch'], ['no-embedding', null], ['new-mode', null]];
test('a search that could not run never shows a command to the owner', { skip }, async () => {
  const { emptyRetrievalDisclosure } = await import('../src/lib/retrieval-status.js');
  for (const [degraded, reason] of DOWN) {
    const { status, notice } = emptyRetrievalDisclosure(degraded, reason);
    const line = shown({ status, notice, degraded, results: [] }, false);
    assert.doesNotMatch(line, /`|brain health|brain drain|installer|subsystem|vector/, line);
    assert.match(line, /This does not mean your brain is empty/);
    assert.match(line, /say "Help with my Brain" in Claude/);
  }
});

test('both pages use the owner words', { skip }, () => {
  for (const name of ['Documents', 'OwnerSearch']) {
    const text = readFileSync(new URL(`../../frontend/src/components/${name}.tsx`, import.meta.url), 'utf8');
    assert.match(text, /searchNotice\(body, /);
    if (name === 'Documents') {
      assert.match(text, /const coverageIncomplete = absenceUnproven\(body\)/);
      assert.match(text, /setHits\(coverageIncomplete && rows.length === 0 \? null : rows\)/);
    }
    assert.doesNotMatch(text, /body\.notice/, name + ' shows the assistant notice');
  }
});

test('search separates empty, incomplete, unavailable and partial results', { skip }, () => {
  const incomplete = { status: 'coverage_incomplete', results: [], notice: 'assistant only', gaps: [{ type: 'coverage_unavailable' }] };
  assert.equal(shown(incomplete, false), 'Nothing was found yet. Your Brain could not check that everything is loaded, so there may be more.');
  assert.match(shown({ ...incomplete, gaps: [] }, false), /may be more/);
  assert.match(shown({ status: 'search_unavailable', results: [] }, false), /could not be completed/);
  assert.match(shown({ status: 'answer_withheld', results: [] }, false), /could not confirm/);
  assert.match(shown({ degraded: 'fts', results: [{}] }, true), /exact-word search did not answer/);
  assert.match(shown({ status: 'ok' }, false), /could not be completed/);
  assert.equal(shown({ results: [], status: 'no_results' }, false), '');
  assert.equal(shown({ results: [{}] }, true), '');
});
