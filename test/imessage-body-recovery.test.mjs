import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureOnce, loadCaptureState, parseAttributedBody } from '../connectors/imessage.mjs';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DATE = (Date.parse('2026-11-13T12:00:00Z') - Date.UTC(2001, 0, 1)) * 1e6;
function stream(text, { mutable = false, bigEndian = false, extra = Buffer.alloc(0) } = {}) {
  const bytes = Buffer.from(text);
  const length = Buffer.alloc(3); length[0] = 0x81;
  if (bigEndian) length.writeUInt16BE(bytes.length, 1); else length.writeUInt16LE(bytes.length, 1);
  return Buffer.concat([Buffer.from([4, 11]), Buffer.from(bigEndian ? 'typedstream' : 'streamtyped'),
    Buffer.from(mutable ? 'NSMutableString' : 'NSString'), Buffer.from([1, 43]), length, bytes, extra]);
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'messages-body-'));
  const chatDbPath = join(root, 'chat.db'), statePath = join(root, 'state.json');
  const db = new DatabaseSync(chatDbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid, text, attributedBody, date, is_from_me, handle_id);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id, service);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid, display_name);
    CREATE TABLE chat_message_join (chat_id, message_id);
    CREATE TABLE chat_handle_join (chat_id, handle_id);
    INSERT INTO handle VALUES (1, 'synthetic', 'iMessage');
    INSERT INTO chat VALUES (1, 'thread', 'Conversation'); PRAGMA wal_checkpoint(TRUNCATE);`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const add = (id, blob, text = null) => {
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, 0, 1)').run(id, `synthetic-${id}`, text, blob, DATE);
    db.prepare('INSERT INTO chat_message_join VALUES (1, ?)').run(id);
  };
  const docs = [];
  const run = extra => captureOnce({ chatDbPath, statePath, verifyLocalRange: true, now: () => NOW,
    sendEnvelopes: async batch => { docs.push(...batch); return { acceptedSourceIds: batch.map(d => d.source_id) }; }, ...extra });
  return { root, chatDbPath, statePath, db, add, docs, run };
}

test('UTF-16 attributedBody-only rows committed solely to WAL reach capture', async t => {
  const f = fixture(t), body = 'Synthetic receipt $12.03 🧾';
  f.add(1, Buffer.concat([Buffer.from([255, 254]), Buffer.from(body, 'utf16le')]));
  assert.ok(readFileSync(f.chatDbPath + '-wal').length > 32, 'the row is in the live WAL');
  const isolated = join(f.root, 'without-wal.db');
  const { copyFileSync } = await import('node:fs'); copyFileSync(f.chatDbPath, isolated);
  const base = new DatabaseSync(isolated, { readOnly: true });
  assert.equal(base.prepare('SELECT count(*) AS n FROM message').get().n, 0); base.close();
  const result = await f.run();
  assert.equal(result.rows_seen, 1, 'production SQLite page was reached');
  assert.ok(f.docs.some(d => d.content.includes(body)));
  assert.equal(loadCaptureState(f.statePath).last_rowid, 1);
});

test('the first mutable string is the body, not a later NSString attribute', async t => {
  const f = fixture(t), body = 'Synthetic receipt $12.03';
  f.add(1, stream(body, { mutable: true, extra: Buffer.concat([Buffer.from('NSString'), Buffer.from([1, 43, 5]), Buffer.from('style')]) }));
  const result = await f.run();
  assert.equal(result.rows_seen, 1);
  assert.ok(f.docs.some(d => d.content.includes(body)));
  assert.ok(f.docs.every(d => !d.content.includes('style')));
});

test('big-endian typedstream length framing preserves a long body and emoji', () => {
  const body = 'Synthetic receipt $12.03 🧾 '.repeat(16);
  assert.equal(parseAttributedBody(stream(body, { bigEndian: true })), body.trim());
});

test('ordinary attributedBody and WAL already work, including the private fallback', async t => {
  const f = fixture(t), body = 'Ordinary synthetic receipt $12.03';
  f.add(1, stream(body));
  const { openChatDbReadOnly } = await import('../connectors/imessage.mjs');
  let liveAttempts = 0, snapshotAttempts = 0;
  function LockedDatabase(path, options) {
    if (path === f.chatDbPath) { liveAttempts++; throw new Error('synthetic live lock'); }
    snapshotAttempts++; return new DatabaseSync(path, options);
  }
  const result = await f.run({ openDb: path => openChatDbReadOnly(path, { DatabaseSync: LockedDatabase, snapshotParent: f.root }) });
  assert.equal(liveAttempts, 1); assert.equal(snapshotAttempts, 1);
  assert.equal(result.rows_seen, 1);
  assert.ok(f.docs.some(d => d.content.includes(body)));
});

test('failed live and snapshot validation closes every allocated SQLite handle', async t => {
  const f = fixture(t), { openChatDbReadOnly } = await import('../connectors/imessage.mjs');
  let opened = 0, queried = 0, closed = 0;
  function UnreadableDatabase() {
    opened++;
    return { prepare() { queried++; throw new Error('synthetic query failure'); }, close() { closed++; } };
  }
  await assert.rejects(() => openChatDbReadOnly(f.chatDbPath, { DatabaseSync: UnreadableDatabase, snapshotParent: f.root }),
    { reason: 'chat_db_unreadable' });
  assert.equal(opened, 2); assert.equal(queried, 2, 'both SQLite validation decisions were reached');
  assert.equal(closed, opened);
});

test('truncated or invalid UTF-8 must never become an invented partial amount', () => {
  const broken = Buffer.concat([Buffer.from([4, 11]), Buffer.from('streamtypedNSString'), Buffer.from([1, 43, 40]), Buffer.from('Amount $1')]);
  assert.equal(parseAttributedBody(broken), null);
  const invalid = Buffer.concat([Buffer.from('NSString'), Buffer.from([1, 43, 3, 36, 49, 255])]);
  assert.equal(parseAttributedBody(invalid), null);
});

test('an unsupported archive cannot turn a string-like metadata value into money evidence', async t => {
  const f = fixture(t);
  f.add(1, Buffer.concat([Buffer.from('unsupported-archive NSString'), Buffer.from([1, 43, 4]), Buffer.from('$100')]));
  f.add(2, stream('Supported synthetic message'));
  const result = await f.run();
  assert.equal(result.rows_seen, 2, 'the real capture page was read');
  assert.ok(f.docs.some(d => d.content.includes('Supported synthetic message')), 'valid decoding and delivery were reached');
  assert.equal(result.pending_rows, 1);
  assert.ok(f.docs.every(d => !d.content.includes('$100')));
});

test('undecodable BLOB stays a visible retry gap, then a source correction is delivered', async t => {
  const f = fixture(t);
  f.add(1, Buffer.from('unsupported-archive'));
  f.add(2, null, 'Later synthetic message');
  const first = await f.run();
  assert.equal(first.rows_seen, 2, 'both the bad row and forward row were read');
  assert.ok(f.docs.some(d => d.content.includes('Later synthetic message')));
  assert.equal(first.pending_rows, 1);
  assert.equal(first.history_held, true);
  assert.equal((await f.run()).pending_rows, 1, 'a quiet pass cannot clear the gap');
  f.db.prepare('UPDATE message SET attributedBody = ? WHERE ROWID = 1').run(stream('Corrected synthetic receipt $12.03'));
  const repaired = await f.run();
  assert.ok(f.docs.some(d => d.content.includes('Corrected synthetic receipt $12.03')));
  assert.equal(repaired.pending_rows, 0);
  const count = f.docs.length;
  await f.run(); assert.equal(f.docs.length, count, 'the corrected body is not delivered twice');
});

test('decoder migration cannot leave an old accepted partial amount looking verified', async t => {
  const f = fixture(t);
  f.add(1, Buffer.concat([Buffer.from([4, 11]), Buffer.from('streamtypedNSString'), Buffer.from([1, 43, 40]), Buffer.from('Amount $1')]));
  // Frozen from a real captureOnce run on the pinned pre-fix reader. That run
  // accepted one partial document. These are synthetic row digests, not data.
  writeFileSync(f.statePath, JSON.stringify({ version: 1, last_rowid: 1, sessionizer: [],
    row_checks: { 1: { id: '46051caabdff2937f96bf826bf456fd219e6efdc814f47f8ec75ebc9c228faf6',
      digest: 'a4b970548ab7d277a05d485c07190affec8cbdde4c9737162feb1b9c2617af83' } } }), { mode: 0o600 });
  f.add(2, null, 'Current synthetic message');
  const result = await f.run();
  assert.equal(result.audit_rows, 1, 'the stored-prefix audit was reached');
  assert.ok(f.docs.some(d => d.content.includes('Current synthetic message')));
  assert.equal(result.history_held, true);
  assert.ok(result.history_gaps > 0);
  assert.equal(result.delivered_through, null);
  assert.ok((await f.run()).history_gaps > 0, 'a quiet tick cannot erase the old wrong-body hold');
});
