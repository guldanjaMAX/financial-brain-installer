import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOnce, loadCaptureState, saveCaptureState } from "../connectors/imessage.mjs";
import * as imessage from "../connectors/imessage.mjs";
import { cmdIngest, cmdIngestImessage } from "../brain.mjs";
import { MessageSessionizer } from "../ingest/message-session.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const ns = iso => (Date.parse(iso) - Date.UTC(2001, 0, 1)) * 1e6;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "imessage-catchup-"));
  const path = join(root, "synthetic.db"), statePath = join(root, "state.json");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, handle_id INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    INSERT INTO handle VALUES (1, 'synthetic', 'iMessage');
    INSERT INTO chat VALUES (1, 'synthetic-thread', 'Conversation');
  `);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const add = (id, iso) => {
    db.prepare("INSERT INTO message VALUES (?, ?, ?, NULL, ?, 0, 1)")
      .run(id, `synthetic-${id}`, `Synthetic line ${id}`, ns(iso));
    db.prepare("INSERT INTO chat_message_join VALUES (1, ?)").run(id);
  };
  add(1, "2026-11-12T12:00:00Z");
  add(2, "2026-11-13T12:00:00Z");
  add(3, "2026-11-30T12:00:00Z");
  const stored = new Map(), calls = [];
  let reads = 0, failSend = false;
  const run = extra => captureOnce({ chatDbPath: path, statePath, now: () => NOW,
    verifyLocalRange: true, maxRows: 2, pageSize: 2,
    readStoredSourceIds: async () => { reads++; return new Set(stored.keys()); },
    sendEnvelopes: async docs => {
      calls.push(...docs);
      if (failSend) throw new Error("synthetic send failure");
      for (const doc of docs) stored.set(doc.source_id, doc);
      return { acceptedSourceIds: docs.map(doc => doc.source_id) };
    }, ...extra });
  return { add, run, stored, calls, statePath, path, root, db, reads: () => reads,
    failSend: value => { failSend = value; } };
}

test("cursor ahead of stored history catches up in bounded passes, once", async t => {
  const f = fixture(t);
  await f.run({ maxRows: 1 });
  assert.deepEqual([...f.stored.keys()], ["synthetic-1"]);
  const state = loadCaptureState(f.statePath);
  // Model an old capture that saved a scan position beyond durable delivery.
  delete state.stored_history_checked;
  state.last_rowid = 3;
  saveCaptureState(f.statePath, state);
  const first = await f.run();
  assert.equal(f.reads(), 1, "the stored-history decision must be reached");
  assert.ok(first.rows_seen > 0 && first.rows_seen <= 2);
  assert.equal(first.caught_up, false);
  await f.run();
  assert.deepEqual([...f.stored.keys()].sort(), ["synthetic-1", "synthetic-2", "synthetic-3"]);
  assert.equal(f.calls.filter(doc => doc.source_id === "synthetic-2").length, 1);
  assert.equal(f.calls.filter(doc => doc.source_id === "synthetic-3").length, 1);
  const sent = f.calls.length;
  await f.run();
  assert.equal(f.calls.length, sent, "a quiet rerun sends nothing");
  assert.equal(loadCaptureState(f.statePath).last_rowid, 3);
});

test("normal acknowledged checkpoint remains incremental", async t => {
  const f = fixture(t);
  await f.run({ maxRows: Infinity });
  assert.equal(f.stored.size, 3);
  const sent = f.calls.length;
  const quiet = await f.run();
  assert.equal(quiet.rows_seen, 0);
  assert.equal(f.calls.length, sent);
  assert.equal(f.reads(), 0);
  f.add(4, "2026-11-30T20:00:00Z");
  assert.equal((await f.run()).rows_seen, 1);
  assert.equal(f.stored.size, 4);
});

test("a legacy cursor beyond local ROWIDs recovers only from a stored GUID anchor", async t => {
  const f = fixture(t);
  await f.run({ maxRows: 1 });
  saveCaptureState(f.statePath, { version: 1, last_rowid: 900, sessionizer: [] });
  const first = await f.run();
  assert.equal(f.reads(), 1, "the actual stored-family comparison was reached");
  assert.ok(first.rows_seen > 0 && first.rows_seen <= 2);
  assert.equal(first.rebased_from, 900);
  assert.equal(first.history, "legacy_unverified");
  assert.equal(first.delivered_through, null, "recovery cannot promote the old history");
  await f.run();
  assert.deepEqual([...f.stored.keys()].sort(), ["synthetic-1", "synthetic-2", "synthetic-3"]);
  const state = loadCaptureState(f.statePath);
  assert.equal(state.last_rowid, 3);
  assert.equal(state.legacy_checkpoint.last_rowid, 900);
  assert.equal(state.legacy_history_unverified, true);
  const count = f.calls.length;
  await f.run(); assert.equal(f.calls.length, count);
});

test("unanchored or unavailable inventory never authorizes a legacy ROWID rebase", async t => {
  for (const arm of ['empty', 'unrelated', 'unavailable']) {
    const f = fixture(t);
    saveCaptureState(f.statePath, { version: 1, last_rowid: 900, sessionizer: [] });
    const before = readFileSync(f.statePath, 'utf8');
    let reads = 0;
    await assert.rejects(() => f.run({ readStoredSourceIds: async () => {
      reads++;
      if (arm === 'unavailable') throw new Error('synthetic inventory unavailable');
      return new Set(arm === 'empty' ? [] : ['unrelated-guid']);
    } }));
    assert.equal(reads, 1, 'the stored-family decision was reached');
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(f.statePath, 'utf8'), before);
  }
});

test("anchored rebase with a failed send leaves the original cursor retryable", async t => {
  const f = fixture(t); await f.run({ maxRows: 1 });
  saveCaptureState(f.statePath, { version: 1, last_rowid: 900, sessionizer: [] });
  const before = readFileSync(f.statePath, 'utf8'), count = f.calls.length;
  f.failSend(true);
  await assert.rejects(() => f.run(), /synthetic send failure/);
  assert.equal(f.reads(), 1);
  assert.ok(f.calls.length > count, 'the real delivery decision was reached');
  assert.equal(readFileSync(f.statePath, 'utf8'), before);
  f.failSend(false); await f.run(); await f.run();
  assert.equal(f.stored.size, 3);
});

test("failed reconciliation delivery keeps the original checkpoint retryable", async t => {
  const f = fixture(t);
  await f.run({ maxRows: 1 });
  const state = loadCaptureState(f.statePath);
  delete state.stored_history_checked;
  state.last_rowid = 3;
  saveCaptureState(f.statePath, state);
  const before = f.calls.length;
  f.failSend(true);
  await assert.rejects(() => f.run(), /synthetic send failure/);
  assert.ok(f.calls.length > before, "the send decision must be reached");
  assert.equal(loadCaptureState(f.statePath).last_rowid, 3);
  assert.equal(loadCaptureState(f.statePath).stored_history_checked, undefined);
  f.failSend(false);
  await f.run(); await f.run();
  assert.equal(f.stored.size, 3);
});

test("legacy checkpoint matching stored history does not replay", async t => {
  const f = fixture(t);
  await f.run({ maxRows: Infinity });
  const state = loadCaptureState(f.statePath);
  delete state.stored_history_checked;
  saveCaptureState(f.statePath, state);
  const sent = f.calls.length;
  const result = await f.run();
  assert.equal(f.reads(), 1);
  assert.equal(result.rows_seen, 0);
  assert.equal(f.calls.length, sent);
  assert.equal(loadCaptureState(f.statePath).stored_history_checked, true);
});

test("empty stored history replays from zero; failed inventory is not an empty inventory", async t => {
  const f = fixture(t);
  saveCaptureState(f.statePath, { version: 1, last_rowid: 3, sessionizer: [] });
  const before = readFileSync(f.statePath, "utf8");
  let reached = 0;
  await assert.rejects(() => f.run({ readStoredSourceIds: async () => {
    reached++; throw new Error("synthetic inventory unavailable");
  } }), /synthetic inventory unavailable/);
  assert.equal(reached, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(readFileSync(f.statePath, "utf8"), before);
  await f.run(); await f.run();
  assert.equal(f.stored.size, 3);
});

test("same-day stored starts and an overlapping saved session preserve identities", async t => {
  const f = fixture(t);
  f.db.prepare("UPDATE message SET date = ? WHERE ROWID = 2").run(ns("2026-11-12T12:01:00Z"));
  // A prior short run closed the first conversation, then another short run
  // closed the second within the same day. Preserve that original split.
  await f.run({ maxRows: 1 });
  await f.run({ maxRows: 1 });
  assert.deepEqual([...f.stored.keys()], ["synthetic-1", "synthetic-2"]);
  const originals = new Map(f.stored);
  const old = new MessageSessionizer();
  old.push(imessage.rowToSessionRow(imessage.fetchMessagesSince(f.db, 2, 1)[0]));
  saveCaptureState(f.statePath, { version: 1, last_rowid: 3, sessionizer: old.snapshot() });
  await f.run(); await f.run();
  assert.equal(f.reads(), 1);
  assert.equal(f.stored.size, 3);
  for (const [id, doc] of originals) assert.deepEqual(f.stored.get(id), doc);
  assert.equal(f.calls.filter(doc => doc.source_id === "synthetic-3").length, 1);
  assert.equal([...f.stored.values()].map(doc => doc.content).join("\n").split("Synthetic line 3").length - 1, 1);
  const sent = f.calls.length;
  await f.run();
  assert.equal(f.calls.length, sent);
});

test("scheduled CLI uses the real indexed inventory to recover a legacy gap", async t => {
  const f = fixture(t);
  await f.run({ maxRows: 1 });
  const manifestPath = join(f.root, "brain.manifest.json");
  const statePath = join(f.root, ".brain-ingest-imessage.json");
  saveCaptureState(statePath, { version: 1, last_rowid: 3, sessionizer: [] });
  writeFileSync(manifestPath, JSON.stringify({ manifest_version: 1,
    client: { slug: "synthetic", display_name: "Owner", timezone: "UTC" },
    brain: { version: "0.4.36", domain: "brain.example.invalid", worker_name: "synthetic" },
    corpora: { imessage: { enabled: true } }, operations: {} }));
  const originalFetch = globalThis.fetch;
  const requests = [], receipts = [];
  globalThis.fetch = async (url, opts) => {
    assert.equal(new URL(url).pathname, "/api/admin/brain/source-families");
    const body = JSON.parse(opts.body);
    requests.push(body);
    assert.equal(body.source, "imessage");
    assert.equal(body.require_index, true);
    if (!body.cursor) return new Response(JSON.stringify({ source: "imessage", indexed: true,
      families: ["imessage:synthetic-0"], next_cursor: "imessage:synthetic-0" }), { status: 200 });
    assert.equal(body.cursor, "imessage:synthetic-0");
    return new Response(JSON.stringify({ source: "imessage", indexed: true,
      families: [...f.stored.keys()].map(id => `imessage:${id}`).sort(), next_cursor: null }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  let leases = 0;
  const run = () => cmdIngest(manifestPath, {
    flags: { from: "imessage", "scheduled-capture": true }, platform: "darwin",
    withBrainLifecycleLock: (_opts, task) => { leases++; return task({ assertOwned() {} }); },
    resolveAdminKey: () => "synthetic-admin",
    resolveBaseUrl: async () => "https://brain.example.invalid",
    postSourceReceipt: async (_base, _key, receipt) => { receipts.push(receipt); },
    requestIngestBatch: async ({ docs }) => {
      for (const doc of docs) { f.calls.push(doc); f.stored.set(doc.source_id, doc); }
      return { res: { ok: true, status: 200 }, raw: JSON.stringify({
        results: docs.map(doc => ({ source_id: doc.source_id, status: "created" })),
      }) };
    },
    imessage: { ...imessage, IMESSAGE_PAGE_SIZE: 2, defaultChatDbPath: () => f.path,
      captureOnce: opts => captureOnce({ ...opts, now: () => NOW }) },
  });
  const bounded = await run();
  assert.equal(requests.length, 2, "both inventory pages must be reached");
  assert.equal(leases, 1);
  assert.equal(bounded.complete, false);
  assert.equal(bounded.reason, "backlog_pending");
  assert.equal(receipts.at(-1).provider_check_complete, false);
  assert.equal((await run()).complete, true);
  const sent = f.calls.length;
  await run();
  assert.equal(f.calls.length, sent);
  assert.equal(f.stored.size, 3);
  assert.equal(loadCaptureState(statePath).last_rowid, 3);
});

test("CLI dry run reaches capture without resolving credentials, inventory or writes", async t => {
  const f = fixture(t);
  const manifestPath = join(f.root, "brain.manifest.json");
  const statePath = join(f.root, ".brain-ingest-imessage.json");
  saveCaptureState(statePath, { version: 1, last_rowid: 1, sessionizer: [] });
  const before = readFileSync(statePath, "utf8");
  let captures = 0;
  const forbidden = () => assert.fail("a preview cannot resolve external state or write");
  const result = await cmdIngestImessage({ client: { timezone: "UTC" } }, manifestPath,
    { "chat-db": f.path, "dry-run": true }, { platform: "darwin",
      resolveAccount: forbidden, resolveBaseUrl: forbidden, resolveAdminKey: forbidden,
      listStoredSourceFamilies: forbidden, requestIngestBatch: forbidden, postSourceReceipt: forbidden,
      imessage: { ...imessage, captureOnce: opts => { captures++; return captureOnce({ ...opts, now: () => NOW }); } },
    });
  assert.equal(captures, 1);
  assert.equal(result.rows_seen, 2);
  assert.equal(readFileSync(statePath, "utf8"), before);
});

test("finding the stored anchor is bounded and resumes before replay", async t => {
  const f = fixture(t);
  await f.run({ maxRows: 1 });
  for (let id = 4; id <= 8; id++) f.add(id, `2026-11-30T${id + 9}:00:00Z`);
  const state = loadCaptureState(f.statePath);
  delete state.stored_history_checked;
  state.last_rowid = 8;
  saveCaptureState(f.statePath, state);
  const sent = f.calls.length;
  const first = await f.run({ reconcilePageSize: 2 });
  assert.equal(f.reads(), 1);
  assert.equal(first.reconciliation_rows, 2, "the bounded search decision must be reached");
  assert.equal(first.rows_seen, 0);
  assert.equal(first.caught_up, false);
  assert.equal(f.calls.length, sent);
  assert.equal(loadCaptureState(f.statePath).last_rowid, 8);
  assert.equal(loadCaptureState(f.statePath).stored_history_search_through, 6);
  let result = first;
  for (let attempt = 0; !result.caught_up && attempt < 10; attempt++) {
    result = await f.run({ reconcilePageSize: 2 });
    assert.ok(result.reconciliation_rows <= 2);
    assert.ok(result.rows_seen <= 2);
  }
  assert.equal(result.caught_up, true);
  const content = [...f.stored.values()].map(doc => doc.content).join("\n");
  for (let id = 1; id <= 8; id++) assert.equal(content.split(`Synthetic line ${id}`).length - 1, 1);
  assert.equal(loadCaptureState(f.statePath).stored_history_search_through, undefined);
  assert.equal((await f.run()).rows_seen, 0);
});
