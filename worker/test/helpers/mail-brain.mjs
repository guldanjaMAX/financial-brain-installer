// A made-up Brain with saved mail, on the real schema and the real Worker
// routes. D1 answers one statement at a time, so a statement that the Worker
// gave up on still holds up every later one. The fixture keeps that rule.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../../src/index.js';
import { handleMcp } from '../../src/lib/mcp-endpoint.js';
import { chunkText } from '../../src/lib/store.js';
import { WORKER_VERSION } from '../../src/lib/version.js';
import { sourceModuleHarness } from '../../../test/helpers/source-module-harness.mjs';

export const NOW = Date.parse('2026-12-21T13:53:00-07:00');
export const at = (day, clock) => `2026-12-${day}T${clock}:00-07:00`;
export const today = clock => at('21', clock);
export const yesterday = clock => at('20', clock);

const migrations = new URL('../../../migrations/d1/', import.meta.url);
const schema = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrations), 'utf8'));
const KIND = { gmail:'gmail', outlook:'microsoft', imap:'imap', drive:'drive', calendar:'calendar', texts:'imessage' };

export function mailBrain(t, {
  zone = 'America/Phoenix', now = NOW, sources = { gmail:today('13:40') },
  coverageMs = 0, readMs = 0, onRead, onListing,
} = {}) {
  t.mock.timers.enable({ apis:['Date', 'setTimeout'], now });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const sql of schema) db.exec(sql);
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES (1,'fixture',?,106,?)")
    .run(WORKER_VERSION, new Date(now).toISOString());
  for (const [name, loaded] of Object.entries(sources)) {
    db.prepare("INSERT INTO sources(name,kind,created_at,status,last_ingest_at) VALUES (?,?,'2026-01-01','ready',?)")
      .run(name, KIND[name.split('-')[0]], loaded && new Date(loaded).toISOString());
  }

  function save(id, when, {
    source = 'gmail', from = 'Quartz Roofing <quartz@example.invalid>', subject = 'Subject ' + id,
    body = 'Saved text.', labels = ['INBOX'], meta = {}, dateSource, reliable = 1, hash = 'a'.repeat(64), text = true,
    sourceId = source.startsWith('outlook') ? 'outlook:message:' + id : id,
  } = {}) {
    const kind = KIND[source.split('-')[0]];
    const outlook = kind === 'microsoft';
    const uid = source + ':' + sourceId;
    const head = outlook
      ? ['Subject: ' + subject, 'From: ' + from.replace(/^.*<(.+)>$/, '$1'), 'To: owner@example.invalid', 'Cc: ', 'Date: ' + new Date(when).toISOString(), '']
      : ['From: ' + from, 'To: owner@example.invalid', 'Date: ' + new Date(when).toISOString(), 'Subject: ' + subject];
    const date = when === null ? null : Date.parse(when);
    db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_source,date_reliable,
      ingested_at,content_hash,meta,text_source,text_reliable) VALUES (?,?,?,?,?,?,?,?,?,?,'native',1)`)
      .run(uid, source, sourceId, subject, date,
        dateSource ?? { gmail:'gmail_internal', imap:'imap_internaldate' }[kind] ?? 'provider', reliable, now, hash,
        JSON.stringify({ ...(kind === 'gmail' ? { extracted_as:'gmail', labels } : kind === 'imap' ? { extracted_as:'imap', folder:'INBOX' }
          : outlook ? { workload:'outlook' } : {}), ...meta }));
    if (!text) return uid;
    const chunks = chunkText((['drive', 'calendar', 'imessage'].includes(kind) ? '' : head.join('\n') + '\n\n') + body, { header:'[' + subject + ']' });
    for (const [i, chunk] of chunks.entries()) {
      db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
        VALUES (?,?,?,?,?,?,?)`).run(uid + '#' + i, uid, i, chunk, source, subject, date);
    }
    return uid;
  }

  const calls = { sql:[], reads:[], listing:0, coverage:0, keyword:0, vectors:0, models:0 };
  let line = Promise.resolve();
  const wait = ms => ms ? new Promise(resolve => setTimeout(resolve, ms)) : null;
  const DB = { prepare(sql) {
    let args = [];
    async function rows() {
      calls.sql.push(sql);
      let cost = 0;
      if (/newest stored gmail/.test(sql)) { calls.listing++; await onListing?.(db, calls); }
      else if (/chunks_fts MATCH/.test(sql)) calls.keyword++;
      if (/WITH authorized AS MATERIALIZED/.test(sql)) {
        calls.reads.push(args[0]);
        cost = readMs;
        await onRead?.(args[0], db, calls);
      }
      if (/SELECT inventory\.\*/.test(sql)) { calls.coverage++; cost = coverageMs; }
      if (cost) await wait(cost);
      if (/FROM vector_outbox/.test(sql) && /AS upserts/.test(sql)) return [{ n:0, oldest:null, upserts:0, deletes:0, submitted:0 }];
      if (/AS live_vectors/.test(sql)) return [{ schema_version:106, projection_status:'verified',
        bootstrap_epoch:1, expected_vectors:10, live_vectors:10 }];
      const bindings = /\?1\b/.test(sql) ? [Object.fromEntries(args.map((arg, i) => ['?' + (i + 1), arg]))] : args;
      return db.prepare(sql).all(...bindings);
    }
    const queued = () => {
      const result = line.then(rows);
      line = result.catch(() => {});
      return result;
    };
    return {
      bind(...values) { args = values; return this; },
      async all() { return { success:true, results:await queued() }; },
      async first() { return (await queued())[0] ?? null; },
      async run() { return this.all(); },
    };
  } };
  const env = { STORAGE:'d1', D1_TURNS:'off', DB, ADMIN_KEY:crypto.randomUUID(), BRAIN_TIMEZONE:zone,
    AI:{ async run(model) { if (model.includes('bge-')) return { data:[[1]] }; calls.models++; throw new Error('unexpected answer model'); } },
    VECTORIZE:{ async describe() { return { vectorCount:10 }; }, async query() { calls.vectors++; return { matches:[] }; } } };

  async function settle(reading) {
    let done, value, error;
    reading.then(v => { done = true; value = v; }, e => { done = true; error = e; });
    for (let turn = 0; turn < 20_000 && !done; turn++) {
      await new Promise(resolve => setImmediate(resolve));
      if (!done) t.mock.timers.tick(50);
    }
    assert.ok(done, 'the request never finished');
    if (error) throw error;
    return value;
  }
  const post = async (path, body) => {
    const response = await worker.fetch(new Request('https://fixture.invalid' + path, {
      method:'POST', headers:{ 'X-Admin-Key':env.ADMIN_KEY, 'Content-Type':'application/json' }, body:JSON.stringify(body),
    }), env);
    assert.equal(response.status, 200);
    return response.json();
  };
  const think = (q, filters = {}) => settle(post('/api/rag/think', { q, limit:8, ...filters }));
  const search = (q, filters = {}) => settle(post('/api/rag/unified', { q, limit:50, ...filters }));

  // The two ways Claude reaches the Brain: the desktop connector, and the
  // phone and claude.ai one.
  async function desktop(tool, args) {
    const harness = await sourceModuleHarness(new URL('../../../components/brain-mcp.mjs', import.meta.url));
    const run = harness({ PROFILE:'owner-assistant', call:(path, { body }) => post(path, body) }, 'runTool').result;
    return settle(run(tool, args));
  }
  async function phone(tool, args) {
    const url = new URL('https://fixture.invalid/mcp');
    const request = new Request(url, { method:'POST', body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call',
      params:{ name:tool, arguments:args } }) });
    const response = await settle(handleMcp(env, request, url, { grant:{ profile:'librarian' },
      think:body => post('/api/rag/think', body), search:body => post('/api/rag/unified', body) }));
    return (await response.json()).result.content[0].text;
  }
  return { save, think, search, desktop, phone, calls, db, env };
}
