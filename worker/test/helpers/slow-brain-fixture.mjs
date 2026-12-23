// A made-up Brain on a fake clock, for one question: how long does an owner wait?
//
// The clock moves only when nothing can go on without waiting, so a test reads
// the same number of seconds on a fast and on a busy computer. The database is
// the shape the field showed on 2026-12-22: one lane. A statement waits for the
// one before it, other work can hold the lane, and D1 gives up on a statement
// that has queued for thirty seconds.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../../src/index.js';
import { chunkText } from '../../src/lib/store.js';
import { WORKER_VERSION } from '../../src/lib/version.js';

const migrations = new URL('../../../migrations/d1/', import.meta.url);
const schema = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrations), 'utf8'));
export const WRITER = 'claude-opus-5-5';
export const CHECKER = 'claude-sonnet-5-5';
export const QUESTION = 'What did the roofer say about the leak at the Maple house?';
export const RIGHT_FACT = 'The roofer said the leak at the Maple house comes from the loose chimney flashing.';
const D1_QUEUE_LIMIT_MS = 30_000;
// The spend guard keeps today's total for a minute in the running Worker, so
// every made-up Brain lives on its own day.
let day = 0;

export class SlowClock {
  timers = new Map();
  next = 0;
  hashing = 0;
  constructor(t) {
    this.started = Date.parse('2026-12-01T17:00:00Z') + day++ * 86_400_000;
    this.time = this.started;
    t.mock.timers.enable({ apis: ['Date'], now: this.time });
    this.set = ms => { this.time = ms; t.mock.timers.setTime(ms); };
    t.mock.method(globalThis, 'setTimeout', (run, ms = 0, ...args) => {
      const id = ++this.next;
      this.timers.set(id, { at: this.time + Math.max(0, Number(ms) || 0), run: () => run(...args) });
      return id;
    });
    t.mock.method(globalThis, 'clearTimeout', id => { this.timers.delete(id); });
    // Real hashing runs outside the event loop. Count it, or a busy computer
    // would let the fake clock jump ahead of it.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle, 'digest', async (...args) => {
      this.hashing++;
      try { return await digest(...args); } finally { this.hashing--; }
    });
    t.mock.method(AbortSignal, 'timeout', ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
      return controller.signal;
    });
  }
  now = () => this.time;
  seconds = () => Math.round((this.time - this.started) / 100) / 10;
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async finish(work) {
    let done = false, value, error;
    work.then(v => { done = true; value = v; }, e => { done = true; error = e; });
    for (let i = 0; i < 20_000 && !done; i++) {
      do {
        for (let j = 0; j < 60; j++) await Promise.resolve();
        await new Promise(setImmediate);
      } while (this.hashing && !done);
      if (done) break;
      const [id, next] = [...this.timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] || [];
      assert.ok(next, 'the answer waits for something that never comes');
      this.timers.delete(id);
      if (next.at > this.time) this.set(next.at);
      next.run();
    }
    assert.ok(done, 'the answer comes back');
    if (error) throw error;
    return value;
  }
}

// What a statement is for, so that a test can make one kind slow.
export function statementKind(sql) {
  if (/chunks_fts MATCH/.test(sql)) return 'keyword';
  if (/WITH authorized AS MATERIALIZED/.test(sql)) return 'page';
  if (/UPDATE d1_turn/.test(sql)) return 'admission';
  if (/CREATE TABLE IF NOT EXISTS llm_call_log/.test(sql)) return 'cost_table';
  if (/SUM\(est_cost_usd_micros\)/.test(sql)) return 'cost_read';
  if (/INSERT INTO llm_call_log/.test(sql)) return 'cost_write';
  if (/SELECT inventory\.\*/.test(sql)) return 'coverage';
  if (/AS live_vectors|FROM vector_outbox/.test(sql)) return 'readiness';
  if (/owner_saved_images|owner_correction\.version/.test(sql)) return 'corrections';
  return 'other';
}
const USUAL_MS = { keyword: 1100, page: 60, coverage: 700, readiness: 40, cost_table: 30, cost_read: 40, cost_write: 40, other: 40 };

export function slowBrain(t, {
  records = 60, costMs = {}, busy = [], roundTripMs = 40, embedMs = 250, vectorMs = 350,
  writeMs = 7600, checkMs = 8400, drafts = null, check = null, models = 'claude', meaning = true,
  spentToday = 0, rightTitle = 'Roofer call notes', extraEnv = {},
} = {}) {
  const clock = new SlowClock(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const sql of schema) db.exec(sql);
  const iso = new Date(clock.started).toISOString();
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES (1,'fixture',?,106,?)")
    .run(WORKER_VERSION, iso);
  db.prepare("INSERT INTO sources(name,kind,created_at,status) VALUES ('drive','drive',?,'ready')").run(iso);
  if (spentToday) db.prepare("INSERT INTO llm_call_log(ts,day,label,model,status,est_cost_usd_micros) VALUES (?,?,'rag-think','fixture','ok',?)")
    .run(iso, iso.slice(0, 10), spentToday * 1_000_000);
  const saved = [];
  function save(id, text, { title = id, daysAgo = 30 } = {}) {
    const uid = 'drive:' + id, date = clock.started - daysAgo * 86_400_000;
    db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_source,date_reliable,
      ingested_at,content_hash,meta,text_source,text_reliable)
      VALUES (?,'drive',?,?,?,'drive:modified',1,?,?,'{}','native',1)`)
      .run(uid, id, title, date, clock.started, 'a'.repeat(64));
    for (const [i, chunk] of chunkText(text, { header: '[' + title + ']' }).entries()) {
      db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
        VALUES (?,?,?,?,'drive',?,?)`).run(uid + '#' + i, uid, i, chunk, title, date);
      saved.push(uid + '#' + i);
    }
  }
  // One record holds the fact; the others only share words with the question.
  if (records) save('note-1', `Call notes. ${RIGHT_FACT} He can fix it on a dry day.`, { title: rightTitle, daysAgo: 12 });
  for (let i = 2; i <= records; i++)
    save('note-' + i, `House diary page ${i}. The Maple house was painted and the garden was watered.`,
      { title: 'House diary ' + i, daysAgo: 40 + i });

  // `copies`: reads that were sent again while the same one was still open.
  const calls = { statements: [], models: [], vectors: 0, peak: 0, copies: [] };
  const unanswered = new Set();
  let laneFreeAt = clock.started, open = 0;
  const from = seconds => clock.started + seconds * 1000;
  async function lane(sql, run, args = []) {
    const kind = statementKind(sql), same = sql + JSON.stringify(args);
    const asked = clock.time;
    open++; calls.peak = Math.max(calls.peak, open);
    const entry = { kind, asked: clock.seconds() };
    calls.statements.push(entry);
    if (kind !== 'other' && unanswered.has(same)) calls.copies.push(kind);
    unanswered.add(same);
    try {
      let start = Math.max(laneFreeAt, asked);
      for (const [begin, end, kinds] of busy)
        if ((!kinds || kinds.includes(kind)) && start >= from(begin) && start < from(end)) start = from(end);
      if (start - asked > D1_QUEUE_LIMIT_MS) {
        await clock.sleep(D1_QUEUE_LIMIT_MS);
        throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
      }
      const ms = costMs[kind] ?? USUAL_MS[kind] ?? USUAL_MS.other;
      laneFreeAt = start + ms;
      await clock.sleep(laneFreeAt - asked + roundTripMs);
      return run();
    } finally { open--; unanswered.delete(same); entry.answered = clock.seconds(); }
  }
  const statement = (sql, args = []) => {
    const rows = () => {
      if (/AS live_vectors/.test(sql)) return [{ schema_version: 106, projection_status: 'verified',
        bootstrap_epoch: 1, expected_vectors: saved.length, live_vectors: saved.length, pending: 0, submitted: 0 }];
      const bindings = /\?1\b/.test(sql) ? [Object.fromEntries(args.map((arg, i) => ['?' + (i + 1), arg]))] : args;
      return db.prepare(sql).all(...bindings);
    };
    return {
      sql, rows,
      bind: (...values) => statement(sql, values),
      all: () => lane(sql, () => ({ success: true, results: rows(), meta: {} }), args),
      first: () => lane(sql, () => rows()[0] ?? null, args),
      run: () => lane(sql, () => ({ success: true, results: rows(), meta: { changes: 1 } }), args),
    };
  };
  const DB = {
    prepare: sql => statement(sql),
    exec: sql => lane(sql, () => { db.exec(sql); return {}; }),
    batch: list => lane(list[0].sql, () => list.map(item => ({ success: true, results: item.rows(), meta: { changes: 1 } }))),
  };

  let written = 0;
  const verdict = check || (() => ({ supported: true, complete: true, evidence: [1], accepted_sentences: [1], reason: 'the record says so' }));
  const reply = async (model, system, prompt) => {
    const checking = /You verify/.test(system);
    const ms = checking ? checkMs : writeMs;
    const entry = { model, checking, asked: clock.seconds() };
    calls.models.push(entry);
    const n = checking ? 0 : written++;
    const right = Number(new RegExp(`\\[(\\d+)\\][^\\n]*${rightTitle}`).exec(prompt)?.[1] || 1);
    const text = checking ? JSON.stringify(verdict({ system, prompt, right }))
      : (drafts ? drafts[Math.min(n, drafts.length - 1)] : `${RIGHT_FACT} [RIGHT]`).replaceAll('[RIGHT]', `[${right}]`);
    return { entry, ms: typeof ms === 'function' ? ms(n) : ms, text };
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages', 'no other place is called');
    const body = JSON.parse(init.body);
    const { entry, ms, text } = await reply(body.model, body.system, body.messages[0].content);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { entry.answered = clock.seconds(); resolve(); }, ms);
      const stop = () => {
        if (entry.answered) return;
        clearTimeout(timer); entry.stopped = clock.seconds(); reject(init.signal.reason);
      };
      if (init.signal?.aborted) stop();
      else init.signal?.addEventListener('abort', stop, { once: true });
    });
    return new Response(JSON.stringify({ model: body.model, stop_reason: 'end_turn',
      content: [{ type: 'text', text }], usage: { input_tokens: 4000, output_tokens: 200 } }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const env = {
    STORAGE: 'd1', DB, ADMIN_KEY: crypto.randomUUID(), BRAIN_TIMEZONE: 'America/Phoenix', D1_TURNS: 'on',
    ...(models === 'claude' ? { ANSWER_MODEL: WRITER, GATE_MODEL: CHECKER, ANTHROPIC_API_KEY: 'made-up' } : {}),
    AI: { async run(model, input) {
      if (model.includes('bge-')) { await clock.sleep(embedMs); return { data: [[0.1, 0.2]] }; }
      const { entry, ms, text } = await reply(model, input.messages[0].content, input.messages.at(-1).content);
      await clock.sleep(ms);
      entry.answered = clock.seconds();
      return { response: text, usage: { prompt_tokens: 4000, completion_tokens: 200 } };
    } },
    VECTORIZE: {
      async describe() { await clock.sleep(60); return { vectorCount: saved.length }; },
      async query() {
        calls.vectors++;
        await clock.sleep(vectorMs);
        return { matches: meaning ? saved.slice(0, 50).map((id, i) => ({ id, score: 0.9 - i / 200 })) : [] };
      },
    },
    ...extraEnv,
  };
  const later = [];
  const stayUp = { waitUntil: work => { later.push(Promise.resolve(work).catch(() => {})); } };
  // `seconds` is the wait of this one question. Without `staysUp` the platform
  // makes no promise to finish work after the answer.
  async function send(path, headers, message, { staysUp = true } = {}) {
    const asked = clock.time;
    const response = await clock.finish(worker.fetch(new Request('https://fixture.invalid' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(message),
    }), env, staysUp ? stayUp : undefined, { now: clock.now }));
    const seconds = Math.round((clock.time - asked) / 100) / 10;
    assert.equal(response.status, 200);
    return { seconds, body: await response.json() };
  }
  const ask = (q = QUESTION, { route = 'think', body = {}, ...options } = {}) =>
    send('/api/rag/' + route, { 'X-Admin-Key': env.ADMIN_KEY }, { q, limit: 8, ...body }, options);
  // The same Brain through Claude on the web or a phone.
  async function askRemote(name, args) {
    const token = randomBytes(32).toString('base64url');
    db.prepare(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
      VALUES (?,'fixture','librarian',1,?,?)`)
      .run(createHash('sha256').update(token).digest('hex'), clock.time, clock.time + 600_000);
    const { seconds, body } = await send('/mcp', { Authorization: 'Bearer ' + token,
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return { seconds, result: body.result };
  }
  // Work the Worker finishes after the owner has the answer.
  const afterwards = () => clock.finish(Promise.all(later));
  const costs = () => db.prepare('SELECT label, model, status, est_cost_usd_micros AS micros FROM llm_call_log ORDER BY rowid').all();
  return { clock, db, env, calls, save, ask, askRemote, afterwards, costs };
}
