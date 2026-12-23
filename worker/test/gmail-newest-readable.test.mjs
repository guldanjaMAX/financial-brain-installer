import assert from 'node:assert/strict';
import {WORKER_VERSION} from '../src/lib/version.js';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../src/index.js';
import { chunkText } from '../src/lib/store.js';

const now = Date.parse('2026-12-21T20:53:00Z');
const plain = 'What is the newest email I received?';
const named = 'What is the newest email in my Gmail?';
const migrations = new URL('../../migrations/d1/', import.meta.url);
const schema = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrations), 'utf8'));

function mailbox(t, { onRead, onQuery, onCoverage, onReceipt, onCorrection, onAdmission } = {}) {
  t.mock.timers.enable({ apis:['Date', 'setTimeout'], now });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const sql of schema) db.exec(sql);
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES (1,'fixture',?,106,?)")
    .run(WORKER_VERSION, new Date(now).toISOString());
  db.prepare("INSERT INTO sources(name,kind,created_at,status) VALUES ('gmail','gmail',?,'ready')")
    .run(new Date(now).toISOString());
  function save(id, clock, { title = id, from = id + '@example.invalid', body = 'Saved text.', meta = {} } = {}) {
    const date = Date.parse('2026-12-21T' + clock + ':00-07:00');
    const uid = 'gmail:' + id;
    const headers = [from && 'From: <' + from + '>', 'Subject: ' + title].filter(Boolean).join('\n');
    db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_source,date_reliable,
      ingested_at,content_hash,meta,text_source,text_reliable)
      VALUES (?,'gmail',?,?,?,'gmail_internal',1,?,?,?,'native',1)`)
      .run(uid, id, title, date, now, 'a'.repeat(64), JSON.stringify({ extracted_as:'gmail', ...meta }));
    const chunks = chunkText(headers + '\n\n' + body, { header:'[' + title + ']' });
    for (const [i, text] of chunks.entries()) {
      db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
        VALUES (?,?,?,?,'gmail',?,?)`).run(uid + '#' + i, uid, i, text, title, date);
    }
  }

  const calls = { reads:[], admissions:0, corrections:0, receipt:0, coverage:0, models:0, vectors:0, keyword:0, embeddings:0 };
  const DB = { prepare(sql) {
    let args = [];
    async function rows() {
      if (/UPDATE d1_turn/.test(sql)) { calls.admissions++; await onAdmission?.(); }
      if (/owner_saved_images|owner_correction\.version/.test(sql)) { calls.corrections++; await onCorrection?.(); }
      if (/newest stored gmail/.test(sql)) { calls.receipt++; await onReceipt?.(); }
      // The list of one sender's mail finds the name through the word index.
      // That is not ranked search: it still orders by arrival.
      if (/chunks_fts MATCH/.test(sql) && !/newest stored gmail/.test(sql)) calls.keyword++;
      if (/WITH authorized AS MATERIALIZED/.test(sql)) {
        calls.reads.push(args[0]);
        await onRead?.(args[0], db, calls);
      }
      if (/SELECT inventory\.\*/.test(sql)) {
        calls.coverage++;
        await onCoverage?.();
        throw new Error('fixture coverage unavailable');
      }
      if (/FROM vector_outbox/.test(sql) && /AS upserts/.test(sql))
        return [{ n:1, oldest:now - 60000, upserts:1, deletes:0, submitted:0 }];
      if (/AS live_vectors/.test(sql)) return [{ schema_version:106, projection_status:'pending',
        bootstrap_epoch:1, expected_vectors:1927551, live_vectors:1927552 }];
      const bindings = /\?1\b/.test(sql)
        ? [Object.fromEntries(args.map((arg,i) => ['?' + (i+1), arg]))] : args;
      return db.prepare(sql).all(...bindings);
    }
    return {
      bind(...values) { args = values; return this; },
      async all() { return { success:true, results:await rows() }; },
      async first() { return (await rows())[0] ?? null; },
      async run() { return this.all(); },
    };
  } };
  const env = { STORAGE:'d1', D1_TURNS:onAdmission ? 'on' : 'off', DB, ADMIN_KEY:crypto.randomUUID(), BRAIN_TIMEZONE:'America/Phoenix',
    AI:{ async run(model) {
      if (model.includes('bge-base')) { calls.embeddings++; return { data:[[1]] }; }
      calls.models++;
      throw new Error('unexpected answer model');
    } },
    VECTORIZE:{
      async describe() { return { vectorCount:1927551 }; },
      async query() { calls.vectors++; await onQuery?.(); return { matches:[] }; },
    } };
  async function ask(q, filters = {}, expectedStatus = 200) {
    const response = await worker.fetch(new Request('https://fixture.invalid/api/rag/think', {
      method:'POST', headers:{ 'X-Admin-Key':env.ADMIN_KEY, 'Content-Type':'application/json' },
      body:JSON.stringify({ q, limit:q === named ? 5 : 8, ...filters }),
    }), env);
    assert.equal(response.status, expectedStatus);
    return response.json();
  }
  return { save, ask, calls, db };
}

// The mail before the readable one, in the owner's words. Mail that can still
// be read is named by the time it came in and by nothing else. Mail that the
// finished check keeps back, or that changed, is a number without a time.
function checkAnswer(result, count, { waiting = [], unsaved = false, together = 0, held = 0, changed = 0 }) {
  const lines = result.answer.split('\n');
  const line = (n, one, many) => n ? [n === 1 ? '1 ' + one : n + ' ' + many] : [];
  const others = [
    ...line(held, 'newer email is kept private by the safety check.', 'newer emails are kept private by the safety check.'),
    ...line(changed, 'newer email changed while I was looking. Please ask again in a minute.', 'newer emails changed while I was looking. Please ask again in a minute.'),
  ];
  const named = waiting.slice(0,5), times = named.length > 1 ? named.slice(0,-1).join(', ') + ' and ' + named.at(-1) : named[0];
  assert.equal(waiting.length + together + held + changed, count - 1, 'every message before the readable one is accounted for');
  assert.equal(result.answer_contract.read_count, 1, 'read ' + result.answer_contract.read_count + '/' +
    result.answer_contract.retrieved_count);
  assert.equal(result.answer_contract.retrieved_count, count);
  assert.equal(result.documents_set_aside, count - 1);
  assert.deepEqual(result.citations.map(c => c.ref), ['allowed']);
  assert.deepEqual(result.results.map(r => r.source_id), ['allowed']);
  const readable = '"Delivery update" [1] from "allowed@example.invalid"';
  if (waiting.length && !held && !changed) {
    assert.match(lines[0], new RegExp('^Your newest saved email (?:in Gmail )?came in today, Monday, December 21, at ' + waiting[0] + ", but I can't show it" +
      (unsaved ? '\\. Its text is not saved here\\.$' : ' yet\\. Its text is not ready\\.$')));
    assert.equal(lines[1], 'The newest one I can read is ' + readable + '. It came in today, Monday, December 21, at 12:33 PM.');
    if (waiting.length > 1) others.push(waiting.length + ' newer emails are not ready yet. ' + (waiting.length > 5 ? 'The newest 5' : 'They') +
      ' came in today, Monday, December 21, at ' + times + '.');
  } else {
    assert.match(lines[0], new RegExp('^Your newest saved email ' + (held || changed ? 'I can read ' : '') + '(?:in Gmail )?came in today, Monday, December 21, at 12:33 PM: '));
    assert.ok(lines[0].endsWith(': ' + readable + '.'));
    if (waiting.length) others.push(waiting.length + (waiting.length > 1 ? ' newer emails are not ready yet. They' : ' newer email is not ready yet. It') +
      ' came in today, Monday, December 21, at ' + times + '.');
  }
  if (together) others.push(together + ' more email came in at that same time, but is not ready yet.');
  for (const text of others) assert.ok(lines.includes(text), text + '\n---\n' + result.answer);
  // The mail before the readable one has no other trace: no subject, sender,
  // body or machine time.
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00|19:54:00|19:41:00/);
  assert.doesNotMatch(result.answer, waiting.length ? /UTC/ : /UTC|1:23 PM/);
  assert.doesNotMatch(result.answer, /confidence|\d+%|haven.t found a readable/i);
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:'])
    assert.ok(result.answer.includes('\n' + label));
  assert.ok(result.confidence.percent < 100);
}

for (const q of [plain, named]) test('three incomplete screens then a readable receipt: ' + q, async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id) {
    if (id.includes('sealed')) throw new Error('incomplete read');
  } });
  save('sealed1', '13:23');
  save('sealed2', '12:54');
  save('sealed3', '12:41');
  save('allowed', '12:33', { title:'Delivery update' });
  save('older', '12:30');
  const result = await ask(q);
  assert.equal(calls.receipt, 1);
  assert.deepEqual(calls.reads.slice(0,3), ['gmail:sealed1','gmail:sealed2','gmail:sealed3']);
  assert.equal(calls.coverage, 1);
  assert.equal(result.degraded, 'vector');
  assert.equal(result.degraded_reason, 'projection-catching-up');
  assert.equal(result.meaning_search.visible, 1927551);
  assert.equal(result.meaning_search.total, 1927552);
  for (const type of ['sensitive_screening_incomplete','gmail_receipt_withheld','coverage_unavailable','keyword_only_indexing'])
    assert.ok(result.gaps.some(g => g.type === type), type);
  checkAnswer(result, 4, { waiting:['1:23 PM','12:54 PM','12:41 PM'] });
  assert.deepEqual(calls.reads.slice(3), ['gmail:allowed']);
  assert.equal(calls.models, 0);
  assert.equal(calls.keyword + calls.embeddings + calls.vectors, 0);
});

test('received mail excludes sent-only copies before the twelve-message window', async t => {
  const { save, ask, calls } = mailbox(t);
  save('delivery','12:33',{ meta:{ labels:['INBOX'] } });
  for (let i=0; i<13; i++) save('outbound'+i,'13:'+(10+i),{ meta:{ labels:['SENT','STARRED'] } });
  for (const q of ['what is my newest email?',named,'Last email I got']) {
    const result = await ask(q);
    assert.deepEqual(result.citations.map(c=>c.ref),['delivery'],q);
    assert.doesNotMatch(JSON.stringify(result),/outbound/);
  }
  assert.deepEqual(calls.reads,Array(3).fill('gmail:delivery'));
  assert.equal(calls.keyword,0);
});

test('inbox requires inbox membership, sent copies stay out and newer archived mail is labelled', async t => {
  const { save, ask } = mailbox(t);
  save('delivery','12:33',{ meta:{ labels:['INBOX'] } });
  save('self','12:43',{ meta:{ labels:['SENT','INBOX'] } });
  save('archived','12:53',{ meta:{ labels:[] } });
  for (const q of ['show me the most recent message in my inbox','What is the latest email in my Gmail inbox?']) {
    assert.deepEqual((await ask(q)).citations.map(c=>c.ref),['delivery'],q);
  }
  assert.deepEqual((await ask(plain)).citations.map(c=>c.ref),['delivery','archived']);
});

test('legacy mail cannot establish inbox membership without labels', async t => {
  const { save, ask } = mailbox(t);
  save('legacy','12:33');
  const result = await ask('What is the newest message in my inbox?');
  assert.match(result.answer,/^Your newest saved email came in today, .*"legacy" \[1\].*\nI can't tell if this email is in your inbox\./);
});

test('a label-only change during screening cannot turn a sent copy into a delivery', async t => {
  const { save, ask } = mailbox(t,{ onRead(id,db) {
    if (id === 'gmail:outbound') db.prepare("UPDATE documents SET meta=json_set(meta,'$.labels',json_array('SENT')) WHERE doc_uid=?").run(id);
  } });
  save('outbound','13:23',{ meta:{ labels:['INBOX'] } });
  save('delivery','12:33',{ meta:{ labels:['INBOX'] } });
  const result = await ask(plain);
  assert.deepEqual(result.citations.map(c=>c.ref),['delivery']);
  assert.match(result.answer,/^Your newest saved email I can read came in .*"delivery" \[1\].*\n1 newer email changed while I was looking\./);
  assert.doesNotMatch(JSON.stringify(result),/outbound/);
});

test('a failed comparison cannot reintroduce a sent copy through ranked search', async t => {
  const { save, ask, calls } = mailbox(t,{ onReceipt(){ throw Error('unavailable'); } });
  save('outbound','13:23',{ meta:{ labels:['SENT'] }, body:'Newest email received in Gmail.' });
  const result = await ask(named);
  assert.ok(calls.keyword);
  assert.equal(result.citations.length,0);
  assert.doesNotMatch(JSON.stringify(result),/outbound/);
});

test('a private leader cannot supply a sender, title, time, citation or body', async t => {
  const { save, ask, calls } = mailbox(t);
  save('sealed', '13:23', { body:'Passport' });
  save('allowed', '12:33', { title:'Delivery update' });
  const result = await ask(named);
  assert.deepEqual(calls.reads, ['gmail:sealed','gmail:allowed']);
  assert.equal(result.withheld_documents.count, 1);
  checkAnswer(result, 2, { held:1 });
});

test('the exact receipt does not wait on ranked retrieval or ask a model', async t => {
  const { save, ask, calls } = mailbox(t, { onQuery() { t.mock.timers.tick(121_000); } });
  save('allowed', '13:23', { title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.deepEqual(calls.reads, ['gmail:allowed']);
  assert.ok(Date.now() - now < 120_000, 'ranked search exhausted the MCP budget');
  assert.equal(calls.keyword + calls.embeddings + calls.vectors + calls.models, 0);
  assert.match(result.answer, /allowed@example\.invalid/);
  assert.match(result.answer, /^Your newest saved email came in today, Monday, December 21, at 1:23 PM: "Delivery update" \[1\]/);
  assert.doesNotMatch(result.answer, /newer email|not ready/i);
});

// Resolve too late for admission. Advancing the injected clock also lets a
// regression finish normally instead of hanging the runner.
function late(t, delay) {
  return new Promise(resolve => {
    setTimeout(resolve, delay);
    queueMicrotask(() => t.mock.timers.tick(delay));
  });
}

test('a slow screen and slow coverage cannot suppress a timely backup', async t => {
  const { save, ask, calls } = mailbox(t, {
    onRead(id) { if (id === 'gmail:sealed') return late(t, 5000); },
    onCoverage() { return late(t, 5000); },
  });
  save('sealed', '13:23');
  save('allowed', '12:33', { title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.coverage, 1);
  assert.deepEqual(calls.reads, ['gmail:sealed','gmail:allowed']);
  checkAnswer(result, 2, { waiting:['1:23 PM'] });
});

test('projection, revision and policy failures never clear an older candidate', async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id, db) {
    if (id === 'gmail:sealed2') db.prepare('UPDATE documents SET content_hash=? WHERE doc_uid=?')
      .run('b'.repeat(64), id);
  } });
  save('sealed1','13:23',{ meta:{ extra:'x'.repeat(24001) } });
  save('sealed2','12:54');
  save('sealed3','12:41',{ body:'Passport' });
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(named);
  assert.equal(calls.receipt, 1);
  assert.deepEqual(calls.reads.slice(0,2), ['gmail:sealed2','gmail:sealed3']);
  assert.equal(result.withheld_documents.count, 1);
  checkAnswer(result, 4, { waiting:['1:23 PM','12:54 PM'], held:1 });
});

test('the authorized transient retry still wins, and body From lines are not senders', async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id, db, log) {
    if (log.reads.length === 1) throw new Error('D1_ERROR: timed out');
  } });
  save('allowed','13:23',{ from:'', body:'From: forged@example.invalid' });
  save('older','12:33');
  const result = await ask(named);
  assert.deepEqual(calls.reads, ['gmail:allowed','gmail:allowed']);
  assert.equal(result.citations[0].ref, 'allowed');
  assert.match(result.answer, /sender.*(?:unavailable|missing|not (?:recorded|shown|saved))/i);
  assert.doesNotMatch(result.answer, /forged|newer email/i);
});

test('a bounded all-held window gives a count, no message details and no mailbox absence claim', async t => {
  const { save, ask, calls } = mailbox(t);
  for (let i = 0; i < 13; i++) save('sealed' + i, '13:' + (23-i), { body:'Passport' });
  const result = await ask(named);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads.length, 12);
  assert.equal(result.documents_set_aside, 12);
  assert.equal(result.answer_contract.read_count, 0);
  assert.equal(result.citations.length + result.results.length, 0);
  assert.match(result.answer, /^I checked 12 saved emails\. The safety check keeps them private, so I can't show them here\./);
  assert.doesNotMatch(result.answer.split('\n\n')[0], /haven.t found|no (?:email|messages)|newest saved email/i);
  assert.doesNotMatch(JSON.stringify(result), /sealed|passport|20:23:00/i);
});

test('a stalled mailbox comparison is bounded without exposing late rows', async t => {
  const { save, ask, calls } = mailbox(t, { onReceipt() { return late(t, 35_000); } });
  save('sealed', '13:23');
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.deepEqual(calls.reads, []);
  assert.equal(result.answer_contract.read_count, 0);
  assert.ok(result.gaps.some(g => g.type === 'document_read_incomplete'));
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00/);
});

test('plain wording takes the newest mail of every mailbox in scope', async t => {
  const { save, ask, calls, db } = mailbox(t);
  save('allowed','13:23');
  save('other','13:24', { meta:{ extracted_as:'imap', folder:'INBOX' } });
  db.exec(`INSERT INTO sources(name,kind,created_at) VALUES ('other','imap','2026-12-21');
    UPDATE documents SET source='other',date_source='imap_internaldate' WHERE source_id='other';
    UPDATE chunks SET source='other' WHERE doc_uid='gmail:other';`);
  const result = await ask(plain);
  assert.equal(calls.keyword, 0);
  assert.equal(calls.receipt, 1);
  assert.deepEqual(result.citations.map(c => [c.source, c.ref]), [['other','other']]);
  assert.match(result.answer, /^Your newest saved email came in today, .* at 1:24 PM: "other" \[1\] from "other@example\.invalid"/);
  assert.deepEqual((await ask(named)).citations.map(c => c.ref), ['allowed']);
});

test('tied leaders remain tied and never borrow a sender from each other', async t => {
  const { save, ask, calls } = mailbox(t);
  save('first', '13:23');
  save('second', '13:23');
  save('older', '12:54');
  const result = await ask(named);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads.length, 2);
  assert.equal(result.citations.length, 2);
  assert.ok(result.gaps.some(g => g.type === 'gmail_receipt_tie'));
  assert.match(result.answer, /"first" \[1\].*first@example\.invalid.*"second" \[2\].*second@example\.invalid.*tie for newest/);
});

test('a stored pending Gmail body is a placeholder, not a receipt to cite', async t => {
  const { save, ask, calls } = mailbox(t);
  save('sealed', '13:23', { title:'Email body withheld for credential safety',
    meta:{ gmail_attachment_body_pending:true, gmail_attachment_manifest:[] } });
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(named);
  assert.equal(calls.receipt, 1);
  assert.equal(result.citations[0]?.ref, 'allowed');
  checkAnswer(result, 2, { waiting:['1:23 PM'], unsaved:true });
});

test('a receipt only supports its saved headers and keeps the coverage limits visible', async t => {
  const { save, ask, calls } = mailbox(t);
  save('sealed','13:23',{ body:'Passport' });
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.equal(result.citations[0].ref, 'allowed');
  assert.doesNotMatch(result.answer, /lease, contract|currency or nonmonetary|monthly, weekly/);
  assert.equal(result.evidence_gate?.supported, true);
  assert.equal(result.evidence_gate.complete, false);
  assert.deepEqual(result.evidence_gate.evidence, [1]);
  assert.match(result.answer, /coverage|sync/i);
});

test('a readable message after a failed revision check stays within the requested source', async t => {
  const { save, ask, calls, db } = mailbox(t, { onRead(id, db) {
    if (id === 'gmail:sealed') db.prepare('UPDATE documents SET deleted_at=? WHERE doc_uid=?').run(now, id);
  } });
  save('sealed', '13:23');
  save('external', '12:54');
  save('allowed', '12:33', { title:'Delivery update' });
  db.exec(`INSERT INTO sources(name,kind,created_at) VALUES ('extra','gmail','2026-12-21');
    UPDATE documents SET source='extra' WHERE source_id='external';
    UPDATE chunks SET source='extra' WHERE doc_uid='gmail:external';`);
  const result = await ask(plain, { source:'gmail' });
  assert.deepEqual(calls.reads, ['gmail:sealed','gmail:allowed']);
  checkAnswer(result, 2, { changed:1 });
  assert.doesNotMatch(JSON.stringify(result), /external@example/);
});

test('a late tied read does not discard a timely co-leader', async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id) {
    if (id.includes('sealed')) return new Promise(resolve => {
      setTimeout(resolve, 5000);
      setImmediate(() => t.mock.timers.tick(5000));
    });
  } });
  save('sealed', '12:33');
  save('allowed', '12:33', { title:'Delivery update' });
  save('older', '12:30');
  const result = await ask(plain);
  assert.deepEqual(calls.reads.slice(0, 2).sort(), ['gmail:allowed','gmail:sealed']);
  checkAnswer(result, 2, { together:1 });
  assert.equal(calls.reads.length, 2);
});

test('a pending attachment does not hide a screened sender', async t => {
  const { save, ask, calls, db } = mailbox(t);
  save('allowed', '12:33', { title:'Delivery update', body:'From: forged@example.invalid' });
  db.exec(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode)
    VALUES('gmail','gmail','fixture','fixture','fixture','fixture','cloud');
    INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
    VALUES('gmail','allowed',1,'blocked','GMAIL_CLOUD_ATTACHMENTS_PENDING');`);
  const result = await ask(named);
  assert.deepEqual(calls.reads, ['gmail:allowed']);
  assert.equal(result.results[0].google_content_obligation, 'GMAIL_CLOUD_ATTACHMENTS_PENDING');
  assert.match(result.answer, /allowed@example\.invalid/);
  assert.doesNotMatch(result.answer, /forged/);
});

test('the first nonblank, dated reading wins over an empty stored chunk', async t => {
  const { save, ask, calls, db } = mailbox(t);
  save('sealed','13:23');
  db.exec("UPDATE chunks SET text='  ' WHERE doc_uid='gmail:sealed'");
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads[0], 'gmail:sealed');
  checkAnswer(result, 2, { waiting:['1:23 PM'] });
});

for (const q of [plain, named]) test('a ranked fallback cannot republish a held placeholder or claim newest: ' + q, async t => {
  const { save, ask, calls } = mailbox(t, { onReceipt() { throw new Error('comparison unavailable'); } });
  save('sealed','13:23',{ title:'Email body withheld for credential safety',
    meta:{ gmail_attachment_body_pending:true }, body:'newest email in Gmail' });
  save('allowed','12:33',{ title:'Delivery update', body:'email in Gmail' });
  const result = await ask(q);
  assert.equal(calls.receipt, 2);
  assert.ok(calls.keyword > 0);
  assert.equal(result.citations[0]?.ref, 'allowed');
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00|1:23 PM|newest saved email/);
  assert.ok(result.gaps.some(g => g.type === 'gmail_receipt_lookup_failed'));
});

test('the last permitted candidate still fits the read budget after eleven slow screens', async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id) {
    if (id.includes('sealed')) return late(t, 3001);
  } });
  for (let i = 0; i < 11; i++) save('sealed' + i, '13:' + (23-i));
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads.length, 12);
  assert.ok(Date.now() - now < 36_000);
  checkAnswer(result, 12, { waiting:elevenTimes });
});

const elevenTimes = Array.from({ length:11 }, (_, i) => '1:' + (23-i) + ' PM');

// Advance real pending promises on an injected clock, including the D1 busy
// backoff. A missing timeout must fail, even if the test runner stays idle.
async function advance(t, reading, budget, shouldTick = () => true) {
  let result;
  reading.then(value => { result = value; });
  for (let turn = 0; turn < 10000; turn++) {
    await new Promise(resolve => setImmediate(resolve));
    if (result) return result;
    assert.ok(Date.now() - now < budget, 'route exceeded ' + budget + ' ms');
    if (shouldTick()) t.mock.timers.tick(100);
  }
  assert.fail('request did not reach the expected wait');
}

for (const q of [plain, named]) test('busy database, lost connection and oversize metadata: ' + q, async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id) {
    if (id === 'gmail:sealed1') throw new Error('D1_ERROR: D1 DB is overloaded');
    if (id === 'gmail:sealed2') throw new Error('D1_ERROR: Network connection lost.');
  } });
  save('sealed1','13:23');
  save('sealed2','12:54');
  save('sealed3','12:41',{ meta:{ extra:'x'.repeat(24001) } });
  save('allowed','12:33',{ title:'Delivery update' });
  save('older','11:00');
  const result = await advance(t, ask(q), 5000, () => calls.reads.at(-1) === 'gmail:sealed1');
  assert.equal(calls.receipt, 1);
  assert.deepEqual([...new Set(calls.reads)].slice(0,2), ['gmail:sealed1','gmail:sealed2']);
  assert.equal(result.degraded_reason, 'projection-catching-up');
  assert.equal(calls.coverage, 1);
  checkAnswer(result, 4, { waiting:['1:23 PM','12:54 PM','12:41 PM'] });
  assert.equal(calls.reads.at(-1), 'gmail:allowed');
  assert.equal(calls.keyword + calls.embeddings + calls.vectors + calls.models, 0);
});

const stalled = () => new Promise(() => {});

test('one route deadline covers admission, comparison, screens, coverage and corrections', async t => {
  const { save, ask, calls } = mailbox(t, {
    onAdmission:() => late(t, 1000),
    onReceipt:() => late(t, 29000),
    onRead(id) { if (id.includes('sealed')) return late(t, 3000); },
    onCoverage:() => late(t, 3000),
    onCorrection() { return calls.corrections === 1 ? late(t, 2900) : stalled(); },
  });
  for (let i = 0; i < 11; i++) save('sealed' + i, '13:' + (23-i));
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await advance(t, ask(named), 70_000, () => calls.corrections === 2);
  assert.equal(calls.admissions, 1);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads.length, 12);
  assert.equal(calls.coverage, 1);
  assert.equal(calls.corrections, 2);
  assert.ok(Date.now() - now <= 70_000);
  assert.match(result.answer, /corrections could not be checked/i);
  checkAnswer(result, 12, { waiting:elevenTimes });
});

test('a stalled interactive turn cannot block the mailbox read', async t => {
  const { save, ask, calls } = mailbox(t, { onAdmission:stalled });
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await advance(t, ask(plain), 70_000, () => !calls.receipt);
  assert.equal(calls.admissions, 1);
  assert.deepEqual(calls.reads, ['gmail:allowed']);
  assert.match(result.answer, /allowed@example\.invalid/);
});

test('a failed comparison and stalled ranked fallback share the same route deadline', async t => {
  const { save, ask, calls } = mailbox(t, {
    onReceipt() { throw new Error('comparison unavailable'); }, onQuery:stalled,
  });
  save('sealed','13:23',{ body:'newest email in Gmail' });
  const result = await advance(t, ask(named), 70_000, () => calls.vectors > 0);
  assert.equal(calls.receipt, 2);
  assert.equal(calls.vectors, 1);
  assert.equal(result.citations.length + result.results.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00/);
  assert.match(result.answer, /^I could not look up your mail by time just now\. Please ask again in a minute\./);
  assert.ok(result.gaps.some(g => g.type === 'document_read_incomplete'));
});

test('all incomplete reads report the count without returning any message', async t => {
  const { save, ask, calls } = mailbox(t, { onRead() { throw new Error('incomplete'); } });
  for (let i = 0; i < 5; i++) save('sealed' + i, '13:' + (23-i));
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads.length, 5);
  assert.equal(result.documents_set_aside, 5);
  assert.equal(result.citations.length + result.results.length, 0);
  assert.equal(result.evidence_gate.supported, false);
  assert.equal(result.evidence_gate.complete, false);
  assert.match(result.answer, /^Your newest saved email came in today, Monday, December 21, at 1:23 PM, but I can't show it yet\. Its text is not ready\.\n5 emails are not ready yet\. They came in .*\nPlease ask again in a few minutes\./);
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00|passport/i);
  assert.doesNotMatch(result.answer, /confidence|\d+%|haven.t found/i);
});

test('a placeholder in one mailbox and older mail in another are both told as they are', async t=>{
  const { save, ask, calls,db }=mailbox(t);
  save('sealed','13:23',{ title:'Email body withheld for credential safety',
    meta:{ gmail_attachment_body_pending:true }, body:'newest email in Gmail' });
  save('other','12:54',{ meta:{ extracted_as:'imap', folder:'INBOX' } });
  db.exec(`INSERT INTO sources(name,kind,created_at) VALUES ('other','imap','2026-12-21');
    UPDATE documents SET source='other',date_source='imap_internaldate' WHERE source_id='other';
    UPDATE chunks SET source='other' WHERE doc_uid='gmail:other';`);
  const r=await ask(plain);
  assert.equal(calls.keyword,0);
  assert.equal(calls.receipt,1);
  assert.doesNotMatch(JSON.stringify(r),/sealed|20:23:00|withheld for credential/);
  assert.deepEqual(r.citations.map(c=>c.ref),['other']);
  assert.match(r.answer,/^Your newest saved email came in today, .* at 1:23 PM, but I can't show it\. Its text is not saved here\.\nThe newest one I can read is "other" \[1\]/);
});

test('the pending-body marker can change during refresh without a text revision', async t => {
  const { save, ask, calls } = mailbox(t, { onRead(id, db) {
    if (id === 'gmail:sealed') db.prepare("UPDATE documents SET meta=json_set(meta,'$.gmail_attachment_body_pending',1) WHERE doc_uid=?").run(id);
  } });
  save('sealed','13:23');
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await ask(plain);
  assert.equal(calls.receipt, 1);
  assert.equal(calls.reads[0], 'gmail:sealed');
  checkAnswer(result, 2, { changed:1 });
});

test('a failed receipt comparison still screens a fourth ranked Gmail body without asserting newest', async t => {
  const { save, ask, calls } = mailbox(t, {
    onReceipt() { throw new Error('comparison unavailable'); },
    onRead(id) { if (id.includes('sealed')) throw new Error('incomplete read'); },
  });
  for (let i = 0; i < 3; i++) save('sealed' + i, '13:' + (23-i), {body:'newest email in Gmail'});
  save('allowed','12:33',{ title:'Delivery update',body:'email' });
  const result = await ask(named);
  assert.equal(calls.receipt, 2);
  assert.ok(calls.keyword);
  assert.equal(calls.reads.filter(id=>id.includes('sealed')).length,3);
  assert.equal(result.citations[0]?.ref,'allowed');
  assert.doesNotMatch(JSON.stringify(result), /sealed|20:23:00|1:23 PM|newest saved email/);
  assert.ok(result.gaps.some(g => g.type === 'gmail_receipt_lookup_failed'));
});

test('a total timeout during coverage retains the screened receipt and its evidence limits', async t => {
  const { save, ask, calls } = mailbox(t, {
    onAdmission:() => late(t, 2900),
    onReceipt:() => late(t, 33000),
    onRead(id) { if (id.includes('sealed')) return late(t, 3000); },
    onCoverage:stalled,
  });
  for (let i = 0; i < 11; i++) save('sealed' + i, '13:' + (23-i));
  save('allowed','12:33',{ title:'Delivery update' });
  const result = await advance(t, ask(plain), 70_000, () => calls.coverage > 0);
  assert.equal(calls.coverage,1);
  assert.equal(calls.reads.length,12);
  checkAnswer(result, 12, { waiting:elevenTimes });
  assert.equal(result.evidence_gate.supported,true);
  assert.equal(result.evidence_gate.complete,false);
  assert.ok(result.gaps.some(g=>g.type==='document_read_incomplete'));
  assert.ok(Date.now()-now <= 70_000);
});

test('all unreadable messages with missing dates still report a count', async t => {
  const { save, ask, calls, db } = mailbox(t);
  save('sealed','13:23',{ body:'Passport' });
  db.exec("UPDATE documents SET date_reliable=0 WHERE doc_uid='gmail:sealed'");
  const result = await ask(named);
  assert.deepEqual(calls.reads,['gmail:sealed']);
  assert.equal(result.documents_set_aside,1);
  assert.equal(result.citations.length + result.results.length,0);
  assert.match(result.answer,/^I checked 1 saved email\. The safety check keeps it private, so I can't show it here\./);
  assert.match(result.answer,/no time I can trust, so one of them could be newer/);
  assert.doesNotMatch(JSON.stringify(result),/sealed|passport|20:23:00/i);
});

// Exercise the receipt path, not just its parser. All dates are Phoenix dates.
const ownerMailQuestions = [
  'What is my newest email?', 'latest emails', 'last 5 emails', 'What emails did I get today?',
  'any new email this morning?', 'newest email from Quartz', 'newest email in December',
  'newest email December 2026', 'newest email received today', 'last email Gmail',
  'latest Gmail messages', 'what are my newest emails', 'last five emails',
  'do I have any new email', 'show recent emails', 'show me the latest email',
  'email today', 'today’s emails', 'did I get any mail today?', 'my most recent email',
  'what was the last email I got', 'newest email in my Gmail', 'latest email from Quartz today',
  'what is the latest message in my inbox?', 'newest emails this morning',
];
test('25 owner phrasings read incoming mail by receipt, including sender and local dates', async t => {
  const { save, ask, calls } = mailbox(t);
  for (const label of ['SENT','DRAFT','SPAM','TRASH'])
    save('excluded'+label, '13:23', { meta:{labels:[label]} });
  for (let i=0;i<6;i++) save('note'+i,'10:0'+i,{meta:{labels:['INBOX']},from:'quartz@example.invalid'});
  assert.equal(new Set(ownerMailQuestions).size,25);
  for (const q of ownerMailQuestions) {
    const before = calls.receipt;
    const r = await ask(q);
    assert.equal(calls.receipt,before+1,q);
    assert.equal(r.citations[0]?.ref,'note5',q);
    assert.match(r.answer,/quartz@example.invalid/);
    assert.match(r.answer,/(?:December 21, at |- )10:05 AM/,q);
    assert.doesNotMatch(r.answer,/excluded|confidence|\d+%/i);
    for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:'])
      assert.ok(r.answer.includes('\n'+label),q);
    if (/5|five|latest emails/.test(q)) {
      assert.deepEqual(r.citations.map(c=>c.ref),['note5','note4','note3','note2','note1'],q);
      assert.ok(r.answer.indexOf('note5') < r.answer.indexOf('note1'));
      assert.match(r.answer,/\n- Mon, Dec 21, 10:01 AM: "note1" \[5\]/,q);
    }
  }
  assert.equal(calls.keyword+calls.models+calls.vectors,0);
});

test('one failed comparison retries before ranking',async t=>{
  let reads=0;
  const {save,ask,calls}=mailbox(t,{async onReceipt(){
    if (++reads===1) {
      await late(t,12000);
      throw Error('D1_ERROR: timed out');
    }
  }});
  save('incoming','10:00',{meta:{labels:['INBOX']}});
  const r=await ask(plain);
  assert.equal(reads,2);
  assert.equal(calls.keyword,0);
  assert.deepEqual(r.citations.map(c=>c.ref),['incoming']);
});

test('sender and day are applied before the screen window, with a labelled fallback',async t=>{
  const {save,ask,db,calls}=mailbox(t);
  save('wanted','09:00',{from:'quartz@example.invalid',meta:{labels:['INBOX']}});
  for (let i=0;i<14;i++) save('later'+i,'12:'+(10+i),{body:'From: quartz@example.invalid',meta:{labels:['INBOX']}});
  const first=await ask('newest email from Quartz');
  assert.equal(calls.receipt,1);
  assert.deepEqual(first.citations.map(c=>c.ref),['wanted']);
  const morning=await ask('any new email this morning?');
  assert.deepEqual(morning.citations.map(c=>c.ref),['wanted']);
  db.exec('UPDATE documents SET document_date=document_date-86400000');
  for (const q of ['newest email today','newest email from Zircon','newest email in November']) {
    const r=await ask(q);
    assert.match(r.answer,/^I found no saved email /,q);
    assert.deepEqual(r.citations.map(c=>c.ref),['later13'],q);
    assert.match(r.answer,/\nThe newest one .*came in yesterday, Sunday, December 20, at 12:23 PM: "later13" \[1\]/,q);
    assert.ok(r.confidence.percent<100);
  }
});

test('newer non-inbox mail gets one extra line even outside the twelve most recent messages',async t=>{
  const {save,ask,calls}=mailbox(t);
  save('delivery','08:30',{meta:{labels:['INBOX']}});
  for (let i=0;i<14;i++) save('archive'+i,'10:'+(10+i),{meta:{labels:[]}});
  const r=await ask(plain);
  assert.equal(calls.receipt,1);
  assert.deepEqual(r.citations.map(c=>c.ref),['delivery','archive13']);
  assert.match(r.answer.split('\n')[0],/^Your newest saved email in the inbox came in .*"delivery" \[1\]/);
  assert.match(r.answer.split('\n')[1],/^A newer email outside the inbox came in .*"archive13" \[2\]/);
});
