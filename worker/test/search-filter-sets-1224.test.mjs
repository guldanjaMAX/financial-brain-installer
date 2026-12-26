// Field evidence, 2026-12: on a Brain with 236,000 records one filtered
// question took 8 to 18 seconds, because its filter opened the text row of
// every keyword hit. D1 runs one statement at a time, so everybody else waited
// or was refused. These tests hold both halves of the repair: the same rows,
// order and scores as the full query, and no row opened once per hit.
//
// Every record here is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { D1_FILTERS, MAIL_CHANNEL, keywordSearchTerms, search, searchKeyword, searchVector } from '../src/lib/store-d1.js';
import { discoverCorrectionSearchSeeds, discoverDocumentSuccessors } from '../src/lib/document-successors.js';
import { oldKeyword } from './fixtures/keyword-search.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';

const DAY = 86_400_000, FIRST_DAY = Date.parse('2022-12-01T00:00:00Z'), DAYS = 1400;
const day = n => new Date(FIRST_DAY + n * DAY).toISOString().slice(0, 10);
const migrations = new URL('../../migrations/d1/', import.meta.url);

function random(seed) {
  const next = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { chance: p => next() < p, below: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

function migrated() {
  const db = new DatabaseSync(':memory:');
  for (const name of readdirSync(migrations).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, migrations), 'utf8'));
  // Only reads are under test here. The write-side triggers need a whole install.
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('documents','chunks')").all()) db.exec(`DROP TRIGGER "${name}"`);
  return db;
}

const SOURCES = [['mail', 'gmail', 'private'], ['files', 'drive', 'business'], ['books', 'upload', 'finance'],
  ['calls', 'granola', 'business'], ['owner-notes', 'upload', 'private'], ['shop', 'custom_api', 'business'], ['loose', 'upload', null]];
const CATEGORY = { mail: 'email', files: 'document', books: 'finance', calls: 'meeting', 'owner-notes': 'lesson', shop: 'record', loose: 'document' };
const COMMON = [['invoice', 0.72], ['payment', 0.5], ['roof', 0.16], ['harvest', 0.04], ['zebra', 0.004]];
const FILLER = 'the owner asked for a short note on that visit and we wrote it down after lunch'.split(' ');

// All the ways a hit can be ruled out: shortened records, corrected notes, old
// API loads, no date, a zone, an entity, a grant, and a chunk whose own source
// differs from the source of its document.
function brain(seed, records) {
  const db = migrated(), r = random(seed), at = '2026-01-01T00:00:00Z';
  db.exec('BEGIN');
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES(1,'fixture','0.0.0-test',106,?)").run(at);
  for (const [name, kind, zone] of SOURCES) db.prepare('INSERT INTO sources(name,kind,status,created_at,zone) VALUES(?,?,?,?,?)').run(name, kind, 'ready', at, zone);
  const document = db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,uri,document_date,date_source,date_reliable,client,category,
    ingested_at,content_hash,meta,top_folder,platform,text_source,text_reliable,entity_slug) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const chunk = db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date,client,category,top_folder,platform,vector_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const correction = db.prepare("INSERT INTO memory_supersessions VALUES(?,?,?,?,'local_mcp',0)");
  const granted = db.prepare("INSERT INTO document_access_documents(grant_id,document_id,entity_slug,granted_at,revoked_at) VALUES(?,?,?,0,?)");
  for (const id of ['grant-a', 'grant-b']) db.prepare(`INSERT INTO document_access_grants(grant_id,subject_label,entity_slug,created_at,created_by,create_request_id,request_fingerprint)
    VALUES(?,'Synthetic helper','entity-0',0,'owner',?,'fixture')`).run(id, id);
  for (const id of ['job-1', 'job-2']) db.prepare(`INSERT INTO custom_api_jobs(job_id,source,fetched_at,status,next_slice,total_slices,job_hash,response_hashes_json,stats_json,created_at,verified_at)
    VALUES(?,'shop',?,'verified',0,0,?,'{}','{}',?,?)`).run(id, at, 'a'.repeat(64), at, at);
  db.exec("INSERT INTO custom_api_current_jobs(source,job_id,promoted_at) VALUES('shop','job-2',0)");
  const version = db.prepare("INSERT INTO custom_api_document_versions(source,job_id,logical_source_id,document_source_id) VALUES('shop',?,?,?)");
  let note = null;
  for (let n = 0; n < records; n++) {
    const source = r.pick(['mail', 'mail', 'mail', 'mail', 'mail', 'files', 'files', 'books', 'calls', r.pick(['owner-notes', 'shop', 'loose'])]);
    const id = `r${n}`, uid = `${source}:${id}`, hash = `hash-${n}`, count = 1 + r.below(4);
    const date = r.chance(0.04) ? null : FIRST_DAY + r.below(DAYS) * DAY, title = r.pick(['Monthly record', 'Zebra folder', 'Roof visit', 'Payment list']);
    const client = r.chance(0.3) ? `client-${r.below(4)}` : null, entity = r.chance(0.5) ? `entity-${r.below(3)}` : null;
    const folder = source === 'files' ? r.pick(['Legal', 'Finance']) : null, platform = source === 'mail' ? 'gmail' : 'upload';
    let meta = r.chance(0.06) ? { brain_retained_ingest: 1, brain_active_chunk_count: count - 1 } : {};
    if (source === 'owner-notes') {
      meta = { category: 'lesson', recorded_via: 'local_mcp', written_by: 'owner_assistant', agent_profile: 'owner-assistant' };
      if (note && r.chance(0.6)) { meta.supersedes = note.uid; correction.run(note.uid, uid, note.hash, hash); note = null; } else note = { uid, hash };
    }
    if (source === 'shop') { meta = { connector: 'custom_api', custom_api_source_id: `order-${n}` }; version.run(r.chance(0.5) ? 'job-2' : 'job-1', `order-${n}`, id); }
    document.run(uid, source, id, title, `https://record.invalid/${id}`, date, 'fixture', 1, client, CATEGORY[source], FIRST_DAY, hash, JSON.stringify(meta), folder, platform, 'native', 1, entity);
    if (entity && r.chance(0.05)) granted.run(r.pick(['grant-a', 'grant-b']), uid, r.chance(0.9) ? entity : 'entity-other', r.chance(0.1) ? 1 : null);
    for (let ix = 0; ix < count; ix++) {
      const words = COMMON.filter(([, p]) => r.chance(p)).map(([w]) => w).concat(FILLER.slice(0, r.below(8)));
      chunk.run(`${uid}#${ix}`, uid, ix, words.join(' ') || 'blank', r.chance(0.03) ? r.pick(SOURCES)[0] : source, title, date, client, CATEGORY[source], folder, platform,
        r.chance(0.2) ? `h:${n}-${ix}` : `${uid}#${ix}`);
    }
  }
  db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild'); COMMIT");
  return db;
}

function reader(db) {
  const calls = [];
  const prepare = (sql, params = []) => ({
    bind: (...values) => prepare(sql, values),
    async all() { calls.push({ sql, params }); return { results: db.prepare(sql).all(...params).map(row => ({ ...row })) }; },
    async first() { return (await this.all()).results[0] ?? null; },
  });
  return { env: { DB: { prepare } }, calls, ranked: () => calls.filter(call => /chunks_fts MATCH/.test(call.sql)) };
}

// The product's own code with smaller bounds, so that a small corpus reaches
// every branch a million chunks would reach.
async function withBounds(bounds) {
  const url = new URL('../src/lib/store-d1.js', import.meta.url);
  let code = readFileSync(url, 'utf8');
  for (const [name, value] of Object.entries(bounds)) {
    const line = new RegExp(`^const ${name} = [\\d_]+;$`, 'gm');
    assert.equal(code.match(line)?.length, 1, `${name} is one constant`);
    code = code.replace(line, `const ${name} = ${value};`);
  }
  code = code.replace(/from (["'])(\.[^"']+)\1/g, (_, quote, path) => `from ${quote}${new URL(path, url).href}${quote}`);
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}
const SMALL_BOUNDS = { KEYWORD_SET_CHUNKS: 420, KEYWORD_SET_DOCUMENTS: 130, KEYWORD_WIDE_PAGES: 4 };

// Which way did the statement itself choose? Its plan is read back from it.
function choice(db, { sql, params }) {
  const end = sql.indexOf('keyword_candidates AS MATERIALIZED');
  if (!sql.includes('keyword_plan AS MATERIALIZED')) return /LIMIT -1\b/.test(sql) ? 'exact list' : 'no filter';
  const plan = db.prepare(`${sql.slice(0, end).trimEnd().replace(/,$/, '')} SELECT keyword_plan.* FROM keyword_plan, (SELECT ${params.map((_, i) => `?${i + 1}`).join(',')})`).get(...params);
  const sets = Object.values(plan);
  return sets.every(Boolean) ? 'sets' : sets.some(Boolean) ? 'some sets' : 'page only';
}

function question(r) {
  const words = r.pick([['invoice'], ['payment', 'invoice'], ['roof'], ['harvest'], ['zebra'], ['invoice', 'zebra'], ['payments'], ['nothinglikethis'],
    ['invoice', 'payment', 'roof', 'harvest'], ['record', 'visit'], ['the', 'and']]);
  return r.pick([w => `What did they say about ${w}?`, w => w, w => `"${w}" - ${w}!`])(words.join(' and '));
}
function narrowing(r) {
  const filters = {}, some = (key, p, value) => { if (r.chance(p)) filters[key] = value(); };
  some('source', 0.4, () => r.pick(['mail', 'mail', 'files', 'books', 'calls', 'owner-notes', 'shop', 'loose', 'absent']));
  some('entity_slug', 0.15, () => `entity-${r.below(4)}`);
  some('client', 0.12, () => `client-${r.below(5)}`);
  some('category', 0.2, () => r.pick(['email', 'email', 'document', 'finance', 'meeting', 'lesson', 'record']));
  some('top_folder', 0.08, () => r.pick(['Legal', 'Finance', 'Absent']));
  some('platform', 0.1, () => r.pick(['gmail', 'upload']));
  const start = r.below(DAYS), length = r.pick([0, 7, 30, 180, 700]);
  some('from', 0.4, () => day(start));
  some('to', 0.35, () => day(Math.min(DAYS, start + length)));
  const scope = r.chance(0.75) ? null : r.pick([{ all: true }, { zones: ['business'] }, { zones: ['finance'] }, { zones: ['private', 'business'], exclude: ['private'] },
    { all: true, exclude: ['private'] }, { zones: ['absent'] }, { zones: [] }]);
  const access = r.chance(0.88) ? null : r.pick([{ kind: 'grant', grantId: 'grant-a', entitySlug: 'entity-0' }, { kind: 'grant', grantId: 'grant-b', entitySlug: 'entity-1' }, { kind: 'grant' }]);
  return { filters, scope, access, limit: r.pick([1, 3, 5, 10, 10, 25, 50, 60, 100]) };
}
const holds = (filters, row) => ['client', 'category', 'top_folder', 'platform', 'entity_slug'].every(key => !filters[key] || row[key] === filters[key]) &&
  (!filters.from || (row.document_date !== null && row.document_date >= Date.parse(filters.from))) &&
  (!filters.to || (row.document_date !== null && row.document_date <= Date.parse(filters.to)));

test('six hundred generated questions and filters find the same rows, order and scores as the full query', async t => {
  const db = brain(1224, 1500), r = random(77), product = reader(db), small = reader(db);
  t.after(() => db.close());
  const { searchKeyword: searchWithSmallBounds } = await withBounds(SMALL_BOUNDS);
  const seen = {}, note = (which, calls) => { for (const call of calls) { const key = `${which}: ${choice(db, call)}`; seen[key] = (seen[key] || 0) + 1; } };
  let filled = 0, rows = 0;
  for (let i = 0; i < 600; i++) {
    const asked = question(r), options = narrowing(r), label = JSON.stringify({ i, asked, ...options });
    const expected = oldKeyword(db, keywordSearchTerms(asked), options);
    product.calls.length = small.calls.length = 0;
    assert.deepEqual(await searchKeyword(product.env, asked, options), expected, `product bounds ${label}`);
    assert.deepEqual(await searchWithSmallBounds(small.env, asked, options), expected, `small bounds ${label}`);
    // The old query shares its filter text with the product. Check the rule itself too.
    assert.ok(expected.every(row => holds(options.filters, row)), `a filter was not applied ${label}`);
    assert.ok(product.ranked().length <= 2 && small.ranked().length <= 2, `at most one second statement ${label}`);
    note('product', product.ranked()); note('small', small.ranked());
    if (expected.length) filled++;
    rows += expected.length;
  }
  t.diagnostic(JSON.stringify({ filled, rows, ...seen }));
  assert.ok(filled > 250 && filled < 590, 'both found and empty answers were compared');
  for (const way of ['product: sets', 'product: page only', 'product: no filter', 'product: exact list',
    'small: sets', 'small: some sets', 'small: page only', 'small: exact list']) assert.ok(seen[way] >= 10, `${way} was reached often: ${seen[way]}`);
});

// The mail list narrows by a channel, which is no single value in one index. No
// search passes it today, but such a rule must narrow and never break the query.
test('a rule that has no index of its own still decides every row', async t => {
  const db = brain(31, 400), f = reader(db);
  t.after(() => db.close());
  const mail = { source: 'gmail', [MAIL_CHANNEL]: ['gmail'] };
  for (const filters of [mail, { ...mail, from: day(300) }, { ...mail, client: 'client-1' }]) for (const limit of [5, 100]) {
    const terms = keywordSearchTerms('invoice payment'), expected = oldKeyword(db, terms, { limit, filters });
    assert.ok(expected.length > 0);
    assert.notDeepEqual(expected, oldKeyword(db, terms, { limit }), 'the rule does narrow');
    assert.deepEqual(await searchKeyword(f.env, 'invoice payment', { limit, filters }), expected, JSON.stringify({ filters, limit }));
  }
});

// `source` and the other filter columns are computed from the row, and every
// computation is counted. Reading such a value from its index counts nothing,
// so the counter says how many chunk rows a statement opened.
function countingBrain(hits) {
  const db = new DatabaseSync(':memory:'), counter = { opened: 0 };
  const columns = { doc_uid: 'TEXT', source: 'TEXT', client: 'TEXT', category: 'TEXT', top_folder: 'TEXT', platform: 'TEXT', document_date: 'INTEGER' };
  db.function('opened', { deterministic: true }, value => { counter.opened++; return value; });
  db.exec(`CREATE TABLE sources(name TEXT PRIMARY KEY, kind TEXT, zone TEXT);
    CREATE TABLE documents(doc_uid TEXT PRIMARY KEY, source TEXT, source_id TEXT, title TEXT, uri TEXT, entity_slug TEXT, content_hash TEXT, date_source TEXT, date_reliable INTEGER,
      text_source TEXT, text_reliable INTEGER, meta TEXT, client TEXT, category TEXT, top_folder TEXT, platform TEXT, document_date INTEGER, deleted_at INTEGER, ingested_at INTEGER);
    CREATE INDEX idx_documents_source ON documents(source); CREATE INDEX idx_documents_entity_slug ON documents(entity_slug);
    CREATE TABLE chunks(id INTEGER PRIMARY KEY, chunk_uid TEXT UNIQUE, chunk_ix INTEGER, text TEXT, title TEXT, vector_id TEXT,
      ${Object.entries(columns).map(([name, type]) => `own_${name} ${type}, ${name} ${type} GENERATED ALWAYS AS (opened(own_${name})) VIRTUAL`).join(', ')});
    CREATE INDEX idx_chunks_vector_id ON chunks(vector_id);
    CREATE VIRTUAL TABLE chunks_fts USING fts5(text, title, content='chunks', content_rowid='id');
    CREATE TABLE document_access_documents(grant_id TEXT, document_id TEXT, entity_slug TEXT, revoked_at INTEGER, PRIMARY KEY(grant_id, document_id));
    CREATE TABLE memory_supersessions(predecessor_doc_uid TEXT PRIMARY KEY, predecessor_content_hash TEXT, successor_doc_uid TEXT, successor_content_hash TEXT, channel TEXT);
    CREATE TABLE custom_api_current_jobs(source TEXT PRIMARY KEY, job_id TEXT);
    CREATE TABLE custom_api_document_versions(source TEXT, job_id TEXT, logical_source_id TEXT, document_source_id TEXT);
    INSERT INTO sources VALUES('mail','gmail','private'),('files','drive','business'); BEGIN`);
  const document = db.prepare("INSERT INTO documents VALUES(?,?,?,'Record','https://record.invalid',?,?,'fixture',1,'native',1,'{}',?,?,?,?,?,NULL,0)");
  const chunk = db.prepare(`INSERT INTO chunks(chunk_uid,chunk_ix,text,title,vector_id,${Object.keys(columns).map(name => 'own_' + name).join(',')}) VALUES(?,0,?,'Record',?,?,?,?,?,?,?,?)`);
  for (let n = 0; n < hits; n++) {
    // One record in twenty is the needle; the filters below ask for those.
    const rare = n % 20 === 19, source = rare ? 'files' : 'mail', uid = `${source}:${n}`, date = FIRST_DAY + (rare ? 1000 : n % 900) * DAY;
    const own = [rare ? 'client-a' : null, rare ? 'document' : 'email', rare ? 'Legal' : null, rare ? 'drive' : 'gmail', date];
    document.run(uid, source, String(n), rare ? 'entity-a' : 'entity-b', `hash-${n}`, ...own);
    chunk.run(`${uid}#0`, `invoice ${n % 3 ? 'payment' : 'roof'}`, `${uid}#0`, uid, source, ...own);
    if (n % 400 === 19) db.prepare("INSERT INTO document_access_documents VALUES('grant-a',?,'entity-a',NULL)").run(uid);
  }
  db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild'); COMMIT; CREATE INDEX idx_chunks_doc ON chunks(doc_uid);");
  for (const [column, name] of [['source', 'source'], ['client', 'client'], ['category', 'category'], ['top_folder', 'top_folder'], ['platform', 'platform'], ['document_date', 'date']])
    db.exec(`CREATE INDEX idx_chunks_${name} ON chunks(${column})`);
  return { db, counter };
}
const NEEDLE = { source: 'files', entity_slug: 'entity-a', client: 'client-a', category: 'document', top_folder: 'Legal', platform: 'drive', from: day(1000), to: day(1000) };

test('a filtered search never opens a chunk row once per hit', async t => {
  const HITS = 12_000, { db, counter } = countingBrain(HITS), f = reader(db);
  t.after(() => db.close());
  const cases = Object.fromEntries(D1_FILTERS.map(key => [key, { filters: { [key]: NEEDLE[key] } }]));
  Object.assign(cases, {
    'date range': { filters: { from: NEEDLE.from, to: NEEDLE.to } },
    'source and date': { filters: { source: 'files', from: NEEDLE.from } },
    'every filter': { filters: NEEDLE },
    'broad filter': { filters: { source: 'mail' } },
    zone: { scope: { zones: ['business'] } },
    'all but one zone': { scope: { all: true, exclude: ['private'] } },
    grant: { access: { kind: 'grant', grantId: 'grant-a', entitySlug: 'entity-a' } },
  });
  for (const [bounds, search] of [['product', searchKeyword],
    ['small', (await withBounds({ KEYWORD_SET_CHUNKS: 500, KEYWORD_SET_DOCUMENTS: 500, KEYWORD_WIDE_PAGES: 4 })).searchKeyword]]) {
    for (const [name, options] of Object.entries(cases)) {
      const expected = oldKeyword(db, '"invoice"', { limit: 10, ...options });
      assert.equal(expected.length, 10, `${name}: the full query finds a page`);
      counter.opened = 0;
      assert.deepEqual(await search(f.env, 'invoice', { limit: 10, ...options }), expected, `${bounds} ${name}`);
      assert.ok(counter.opened > 0 && counter.opened < HITS / 10, `${bounds} ${name}: ${counter.opened} values were read from chunk rows for ${HITS} hits`);
    }
  }
  // The counter does see the old fault.
  counter.opened = 0;
  oldKeyword(db, '"invoice"', { limit: 10, filters: { source: 'files' } });
  assert.ok(counter.opened >= HITS, `the full query opened every hit: ${counter.opened}`);
});

test('a statement that names its records never walks the source of its filter', async t => {
  const RECORDS = 6000, { db, counter } = countingBrain(RECORDS), f = reader(db);
  t.after(() => db.close());
  const mail = { source: 'mail', category: 'email', platform: 'gmail', from: day(0), to: day(899) };
  for (const filters of [{ source: 'mail' }, { category: 'email' }, { platform: 'gmail' }, { source: 'mail', from: day(0) }, mail]) {
    for (const boundThinkText of [false, true]) {
      const label = JSON.stringify({ filters, boundThinkText });
      const ids = Array.from({ length: 30 }, (_, i) => `mail:${i * 40}#0`);
      counter.opened = 0;
      const found = await searchVector({ ...f.env, VECTORIZE: { query: async () => ({ matches: ids.map(id => ({ id, score: 0.5 })) }) } }, [0.1], { limit: 30, filters, boundThinkText });
      assert.deepEqual(found.map(row => row.chunk_uid), ids, label);
      assert.ok(counter.opened < 1500, `${label}: ${counter.opened} values were read to find 30 known chunks`);
      counter.opened = 0;
      const linked = await discoverDocumentSuccessors(f.env, found, { filters, boundThinkText });
      assert.equal(linked.length, 30, label);
      // It also reads the first chunk of the five hundred newest records.
      assert.ok(counter.opened < 5000, `${label}: ${counter.opened} values were read to look for newer records`);
      await discoverCorrectionSearchSeeds(f.env, 'invoice', { filters, boundThinkText });
    }
  }
  const named = f.calls.filter(call => /authority_document_head/.test(call.sql));
  assert.ok(named.length >= 30, 'hydration, successors and corrections were all reached');
  for (const { sql, params } of named) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail);
    assert.ok(!plan.some(step => /idx_(?:chunks|documents)_(?:source|client|category|top_folder|platform|date|live)\b/.test(step)), plan.join('\n'));
  }
});

test('records found by a name in their metadata are read by their own key', async t => {
  const db = brain(12, 120), f = reader(db);
  t.after(() => db.close());
  // Ten is the most this read names, and enough for SQLite to prefer the index
  // of the filter. No word of the question may lead to these ten.
  const mail = db.prepare(`SELECT doc_uid FROM documents WHERE source='mail' AND title<>'Zebra folder'
    AND doc_uid NOT IN (SELECT doc_uid FROM chunks WHERE text LIKE '%zebra%') ORDER BY rowid DESC LIMIT 10`).all();
  assert.equal(mail.length, 10);
  for (const { doc_uid } of mail) db.prepare('UPDATE documents SET meta=? WHERE doc_uid=?').run('{"sender":"Casey Harlow"}', doc_uid);
  for (const filters of [{ source: 'mail' }, { category: 'email' }, { platform: 'gmail' }, { source: 'mail', from: day(0) }]) {
    f.calls.length = 0;
    const { results } = await search(f.env, { query: 'What did Casey say about the zebra?', embedding: null, limit: 50, filters });
    assert.ok(results.some(row => mail.some(one => one.doc_uid === row.doc_uid)), 'the name finds its mail');
    const reads = f.calls.filter(call => /name-variant-hydration/.test(call.sql));
    assert.equal(reads.length, 1, JSON.stringify(filters));
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).all(...reads[0].params).map(row => row.detail);
    assert.ok(plan.includes('SEARCH d USING INDEX sqlite_autoindex_documents_1 (doc_uid=?)'), plan.join('\n'));
  }
});

test('on the migrated schema every filter is read from an index of its own', async t => {
  const db = brain(5, 40), f = reader(db);
  t.after(() => db.close());
  const cases = [...D1_FILTERS.map(key => ({ filters: { [key]: NEEDLE[key] } })), { filters: NEEDLE }, { scope: { zones: ['business'] } },
    { access: { kind: 'grant', grantId: 'grant-a', entitySlug: 'entity-0' } }];
  for (const options of cases) {
    f.calls.length = 0;
    await searchKeyword(f.env, 'invoice', { limit: 100, ...options });
    const [{ sql, params }] = f.ranked();
    // The ranking half ends where the page starts.
    const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail);
    const from = steps.indexOf('MATERIALIZE keyword_plan'), to = steps.findIndex(step => /^SCAN top\b/.test(step));
    const ranking = steps.slice(from, to);
    assert.ok(from >= 0 && to > from && ranking.some(step => /^SCAN chunks_fts VIRTUAL TABLE/.test(step)), steps.join('\n'));
    const chunks = ranking.filter(step => /^(?:SEARCH|SCAN) c\b/.test(step));
    assert.ok(chunks.length > 0, steps.join('\n'));
    for (const step of chunks) assert.match(step, /^SEARCH c USING COVERING INDEX /, `${JSON.stringify(options)}\n${steps.join('\n')}`);
    assert.ok(!ranking.some(step => /^SCAN (?:d|c)\b/.test(step)), steps.join('\n'));
  }
});

test('Cloudflare D1 itself accepts the largest filtered statement and returns the old rows', t => {
  const db = brain(9, 260);
  t.after(() => db.close());
  const everything = { source: 'mail', category: 'email', platform: 'gmail', from: day(0), to: day(DAYS) };
  const zones = ['private', ...Array.from({ length: 92 }, (_, i) => `zone-${i}`)];
  const cases = [{ filters: { source: 'mail' } }, { filters: { from: day(300), to: day(900) } }, { filters: { category: 'email' }, limit: 100 }, { filters: { entity_slug: 'entity-1' } },
    { filters: everything, scope: { zones } }, { scope: { zones: ['private', ...Array.from({ length: 97 }, (_, i) => `zone-${i}`)] } },
    { access: { kind: 'grant', grantId: 'grant-a', entitySlug: 'entity-0' } }].map(options => ({ limit: 3, scope: null, access: null, ...options }));
  const expected = cases.map(options => oldKeyword(db, '"invoice" OR "payment"', options).map(row => [row.chunk_uid, row.score]));
  assert.ok(expected.every(rows => rows.length > 0), 'every case has real rows');
  const run = nativeD1Fixture(t, db, `
    import assert from 'node:assert/strict';
    import { searchKeyword, searchVector } from './worker/src/lib/store-d1.js';
    import { discoverDocumentSuccessors } from './worker/src/lib/document-successors.js';
    const cases = ${JSON.stringify(cases)}, expected = ${JSON.stringify(expected)};
    export default { async test(_, env) {
      await seedDatabase(env);
      let most = 0;
      const prepare = env.DB.prepare.bind(env.DB);
      env.DB.prepare = sql => { most = Math.max(most, new TextEncoder().encode(sql).length); return prepare(sql); };
      for (const [i, options] of cases.entries()) for (const boundThinkText of [false, true]) {
        const rows = await searchKeyword(env, 'invoice payment', { ...options, boundThinkText });
        assert.deepEqual(rows.map(row => [row.chunk_uid, row.score]), expected[i], JSON.stringify(options).slice(0, 200));
        const ids = rows.map(row => ({ id: row.chunk_uid, score: 0.5 }));
        const found = await searchVector({ ...env, VECTORIZE: { query: async () => ({ matches: ids }) } }, [0.1], { limit: 100, filters: options.filters || {}, boundThinkText });
        assert.equal(found.length, rows.length);
        assert.ok((await discoverDocumentSuccessors(env, found, { filters: options.filters || {}, boundThinkText })).length >= new Set(found.map(row => row.doc_uid)).size);
      }
      assert.ok(most <= 100000, 'D1 allows 100,000 characters per statement');
      console.log(JSON.stringify({ native_d1_cases: cases.length * 2, longest_statement: most }));
    } };
  `);
  t.diagnostic(run.output);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /native_d1_cases/);
});
