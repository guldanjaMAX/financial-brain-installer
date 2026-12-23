// An answer taken from a record that was only partly read names the pages, or
// the parts of a page, that nobody could read. Made-up statements only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { assembleOcr } from '../../ingest/ocr.mjs';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { answerText, evidenceNoteText } from '../src/lib/answer-render.js';
import { withFirstPartySourceProvenance } from '../src/lib/provenance-receipt.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';

globalThis.fetch = () => assert.fail('unmocked network');

test.beforeEach(t => t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2032-02-01T12:00:00Z") }));

const rows = (page, count = 8) => Array.from({ length: count }, (_, i) =>
  `2032-0${page}-${10 + i} Made-up kiln posting ${page}${10 + i} +${page}${10 + i}.25`);
const smudged = page => rows(page).map((row, i) => i % 2 ? row.replace(/\+\S+$/, '[[UNREADABLE]]') : row);
const scan = pages => {
  const got = assembleOcr(pages.map((lines, i) => lines ? { page: i + 1, text: lines.join('\n') } : { page: i + 1, error: 'made-up reader failure' }),
    { model: 'made-up' });
  assert.equal(got.ok, true);
  return { content: got.text, ocr: got.provenance };
};

async function brain(t, records, { draft = 'The first posting is +110.25 [1].', padded = false } = {}) {
  const prompts = [];
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC', AI: { async run(model, input) {
    if (String(model).includes('bge-')) return { data: (Array.isArray(input.text) ? input.text : [input.text]).map(() => [0.1, 0.2, 0.3]) };
    const all = input.messages.map(m => m.content).join('\n');
    prompts.push(all);
    if (/verify a proposed answer/.test(all)) return { response: { supported: true, complete: true, evidence: [1],
      claims: [{ text: draft, evidence: [{ n: 1, quote: rows(1)[0] }] }], ...(/SENTENCES FOR PASSAGE REVIEW/.test(all) ? { accepted_sentences: [1] } : {}) } };
    return { response: draft };
  } } } });
  t.after(() => f.close());
  const now = new Date().toISOString();
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('statements','upload','ready',?,?,?,86400)", now, now, now);
  const docs = records.map(({ title, content, ocr }) => withFirstPartySourceProvenance({ source_type: 'statements', source_id: title, title, content,
    occurred_at: '2032-01-31', date_source: 'fixture:recorded_at', date_reliable: true,
    metadata: { ...(ocr ? { ocr } : {}), evidence_lineage: { version: 1, kind: 'source_record' } } },
  { textSource: ocr ? ocr.text_source : 'native', textReliable: !ocr }));
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(saved.status, 200, await saved.clone().text());
  const count = f.first('SELECT COUNT(*) AS n FROM chunks').n;
  if (padded) assert.ok(count > records.length, 'the record is stored in several parts');
  f.raw('DELETE FROM vector_outbox');
  f.raw("UPDATE install_state SET vector_projection_status='verified',vector_projection_bootstrap_base_count=? WHERE id=1", count);
  f.env.VECTORIZE.describe = async () => ({ vectorCount: count, processedUpToMutation: null });
  f.env.VECTORIZE.query = async () => ({ matches: f.rows('SELECT chunk_uid AS id FROM chunks ORDER BY id').map(({ id }) => ({ id, score: 0.9 })) });
  const post = async (path, body) => {
    const response = await f.post(path, body, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { f, prompts,
    think: q => post('/api/rag/think', { q, limit: 10 }),
    search: q => post('/api/rag/unified', { q, limit: 10 }),
    async tool(name, args) {
      const url = new URL('https://fixture.invalid/mcp');
      const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), url,
        { grant: { profile: 'owner', tokenHash: 'synthetic' }, think: body => post('/api/rag/think', body), search: body => post('/api/rag/unified', body) });
      return (await response.json()).result.content[0].text;
    } };
}

/** What the owner reads without opening anything: the prose and the one note under it. */
const visible = body => `${answerText(body).split(/^Coverage:/m)[0]}\n${evidenceNoteText(body)}`;
const LIST = 'What does the kiln statement list?';

test('a scan with smudged amounts on one page says which page, to the owner and to Claude', async t => {
  const b = await brain(t, [{ title: 'kiln statement', ...scan([rows(1), smudged(2), rows(3)]) }]);
  assert.equal(b.f.first('SELECT text_source FROM documents').text_source, 'ocr', 'the file itself is marked read');
  const body = await b.think(LIST);
  assert.match(visible(body), /read without parts of page 2/);
  assert.match(body.answer, /Parts of page 2 of cited record 1 could not be read, so anything written there is missing from this answer\./);
  assert.equal(answerResponseContractDiagnostic(body), null, 'the product\'s own answer check still accepts it');
  assert.match(await b.tool('ask', { question: LIST }), /[Pp]arts of page 2 of cited record 1 could not be read/);
  assert.equal((await b.search(LIST)).results[0].read_coverage.unread_parts, 'parts of page 2');
  assert.equal(JSON.parse(await b.tool('search', { query: LIST })).results[0].read_coverage.unread_parts, 'parts of page 2');
  assert.match(await b.tool('fetch', { id: b.f.first('SELECT doc_uid FROM documents').doc_uid }), /"unread_parts": ?"parts of page 2"/);
});

test('a scan with a page nobody could read names that page', async t => {
  const b = await brain(t, [{ title: 'kiln statement', ...scan([rows(1), rows(2), rows(3), null, rows(5)]) }]);
  const body = await b.think(LIST);
  assert.match(visible(body), /read without page 4/);
  assert.match(body.answer, /Page 4 of cited record 1 could not be read/);
  assert.equal(answerResponseContractDiagnostic(body), null);
});

test('a typed record with a scanned page nobody read keeps its short answer and says so', async t => {
  const lease = ['The monthly rent is USD 2,000.', 'The lease starts on 2032-01-01.', 'The landlord is Made-up Homes LLC.'];
  const draft = 'The monthly rent is USD 2,000 [1].', q = 'What is the monthly rent?';
  const whole = await brain(t, [{ title: 'lease', content: lease.join('\n') }], { draft });
  const plain = await whole.think(q);
  assert.equal(plain.answer_contract.written, true);
  assert.doesNotMatch(JSON.stringify(plain), /unread_parts|could not be read|read without/, 'a record read in full says nothing');
  const cut = await brain(t, [{ title: 'lease', content: [...lease, '[[page 3: could not be read — it is a scanned picture]]'].join('\n') }], { draft });
  const body = await cut.think(q);
  assert.equal(body.answer.split('\n\nCoverage:')[0], plain.answer.split('\n\nCoverage:')[0], 'the answer itself is unchanged');
  assert.equal(body.answer_contract.written, true);
  assert.match(visible(body), /read without page 3/);
  assert.ok(body.confidence.percent < plain.confidence.percent, 'and it is held with less confidence');
  assert.equal(answerResponseContractDiagnostic(body), null);
});

test('in a long record the unread page is named even when another part of it is quoted', async t => {
  const pages = Array.from({ length: 9 }, (_, i) => rows(i + 1, 40));
  pages[6] = null;
  const b = await brain(t, [{ title: 'kiln statement', ...scan(pages) }], { padded: true });
  const first = (await b.search('posting 110')).results[0];
  assert.equal(first.read_coverage.unread_parts, 'page 7');
  assert.match(visible(await b.think(LIST)), /read without page 7/);
});

test('two records, one of them read in full: only the other is named', async t => {
  const b = await brain(t, [{ title: 'kiln statement one', ...scan([rows(1), rows(2)]) }, { title: 'kiln statement two', ...scan([rows(3), smudged(4)]) }]);
  const body = await b.think('What do the kiln statements list?');
  const named = body.citations.filter(c => c.read_coverage?.unread_parts);
  assert.deepEqual(named.map(c => c.title), ['kiln statement two']);
  assert.match(body.answer, new RegExp(`Parts of page 2 of cited record ${named[0].n} could not be read`));
  assert.equal(body.answer.match(/could not be read, so anything/g).length, 1);
});

test('marks are turned into page names once, also where stored parts overlap', async () => {
  const { unreadParts } = await import('../src/lib/document-read-coverage.js');
  const named = (...texts) => unreadParts(texts.map(text => ({ text })));
  const page = (n, body = 'made-up row +1.00') => `[[page ${n} | OCR]]\n${body}\n`;
  const lost = n => `[[page ${n}: could not be read — made up]]\n`;
  assert.equal(named(page(1), page(2)), null);
  assert.equal(named(page(1) + lost(2) + lost(3) + page(4)), 'pages 2 and 3');
  assert.equal(named(page(1) + lost(2) + lost(3) + lost(4) + page(5) + lost(6)), 'pages 2 to 4 and 6');
  assert.equal(named(page(1) + page(2, 'row [[UNREADABLE]]') + lost(3)), 'page 3 and parts of page 2');
  assert.equal(named('A photo of a note. [[UNREADABLE]]'), 'some of the text');
  // The second part opens with the last lines of the first one again.
  assert.equal(named(page(1) + page(2, 'row [[UNREADABLE]]'), `row [[UNREADABLE]]\n${page(3)}`), 'parts of page 2');
  assert.equal(named(page(1, 'row [[UNREADABLE]]') + page(2), `[t]\n\nrow [[UNREADABLE]]\n${page(2)}${page(3)}`), 'parts of page 1');
  // A second attachment starts again at page 1; its own gap still counts.
  assert.equal(named(page(1) + page(2), `${'x'.repeat(900)} [[UNREADABLE]]\n${page(1)}`), 'parts of page 2');
  assert.match(named(Array.from({ length: 40 }, (_, i) => (i % 2 ? lost(i + 1) : page(i + 1))).join('')), /^20 pages between 2 and 40$/);
});
