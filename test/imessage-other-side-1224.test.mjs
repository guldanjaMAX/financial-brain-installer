// A conversation must name the other side, also where only the owner wrote.
// Sent texts carry no sender, so the names come from the chat's own handles.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as imessage from "../connectors/imessage.mjs";
import { loadBackupHistory } from "../connectors/iphone-backup.mjs";
import { MessageSessionizer } from "../ingest/message-session.mjs";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const ns = iso => (Date.parse(iso) - Date.UTC(2001, 0, 1)) * 1e6;
const HANDLE = n => `+1555010${String(n).padStart(4, "0")}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "imessage-other-side-"));
  const chatDbPath = join(root, "chat.db"), statePath = join(root, "state.json");
  const db = new DatabaseSync(chatDbPath);
  db.exec(`PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, handle_id INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
  `);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  let chats = 0, rows = 0;
  // Handles 1 to 9 are nine people. Row 11 is person 1 again, for plain SMS.
  for (let n = 1; n <= 9; n++) db.prepare("INSERT INTO handle VALUES (?, ?, 'iMessage')").run(n, HANDLE(n));
  db.prepare("INSERT INTO handle VALUES (11, ?, 'SMS')").run(HANDLE(1));
  const chat = (members, name = null) => {
    db.prepare("INSERT INTO chat VALUES (?, ?, ?)").run(++chats, `chat-${chats}`, name);
    for (const member of members) db.prepare("INSERT INTO chat_handle_join VALUES (?, ?)").run(chats, member);
    return chats;
  };
  // `by` is the writer's handle. 0 is the owner; `handle` is what the row itself holds.
  const text = (chatId, by, at, { handle = by || 1, body = null } = {}) => {
    const guid = `text-${++rows}`;
    db.prepare("INSERT INTO message VALUES (?, ?, ?, NULL, ?, ?, ?)")
      .run(rows, guid, body ?? `Synthetic note ${rows}`, ns(at), by ? 0 : 1, handle);
    db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(chatId, rows);
    return guid;
  };
  // The Brain keeps one record per source_id, exactly as the real upsert does.
  const brain = new Map(), sends = [];
  const capture = (options = {}) => imessage.captureOnce({ chatDbPath, statePath, now: () => NOW, ownerLabel: "Owner",
    sendEnvelopes: async docs => {
      for (const doc of docs) {
        const before = brain.get(doc.source_id);
        sends.push({ id: doc.source_id, status: !before ? "created" : before.content === doc.content && before.title === doc.title ? "unchanged" : "updated" });
        brain.set(doc.source_id, doc);
      }
      return { acceptedSourceIds: docs.map(doc => doc.source_id) };
    }, ...options });
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  return { db, chatDbPath, statePath, chat, text, capture, brain, sends, state };
}
const header = doc => doc.content.split("\n\n")[0].split("\n");

for (const [name, handle] of [["the other side's handle", 2], ["no handle of its own", 0]]) {
  test(`a one-to-one stretch with only sent texts names the other side (a sent text has ${name})`, async t => {
    const f = fixture(t), chat = f.chat([2]);
    const first = f.text(chat, 0, "2026-12-01T10:00:00Z", { handle });
    f.text(chat, 0, "2026-12-01T10:05:00Z", { handle });
    await f.capture();
    assert.deepEqual([...f.brain.keys()], [first]);
    const doc = f.brain.get(first);
    assert.equal(doc.title, `Owner, ${HANDLE(2)} · 2026-12-01`);
    assert.equal(header(doc)[0], `Conversation: Owner, ${HANDLE(2)}`);
    assert.equal(header(doc)[3], `Participants: Owner, ${HANDLE(2)}`);
    assert.deepEqual(doc.metadata.participants, ["Owner", HANDLE(2)]);
    // Only the header names the other side. No line is put in their mouth.
    assert.doesNotMatch(doc.content.split("\n\n").slice(1).join("\n"), /\+1555/);
  });
}

test("both sides stay in one conversation title, whoever writes first", async t => {
  const f = fixture(t), chat = f.chat([2]);
  const asked = f.text(chat, 2, "2026-12-01T10:00:00Z");
  f.text(chat, 0, "2026-12-01T10:05:00Z", { handle: 2 });
  const opened = f.text(chat, 0, "2026-12-02T10:00:00Z", { handle: 2 });
  f.text(chat, 2, "2026-12-02T10:05:00Z");
  const unanswered = f.text(chat, 2, "2026-12-03T10:00:00Z");
  await f.capture();
  assert.deepEqual([...f.brain.values()].map(doc => [doc.source_id, doc.title, header(doc)[0]]), [
    [asked, `${HANDLE(2)}, Owner · 2026-12-01`, `Conversation: ${HANDLE(2)}, Owner`],
    [opened, `Owner, ${HANDLE(2)} · 2026-12-02`, `Conversation: Owner, ${HANDLE(2)}`],
    [unanswered, `${HANDLE(2)} · 2026-12-03`, `Conversation: ${HANDLE(2)}`],
  ]);
});

test("a received text without a sender comes from the only other side of a one-to-one chat", async t => {
  const f = fixture(t);
  const direct = f.text(f.chat([2]), 2, "2026-12-01T10:00:00Z", { handle: 0 });
  const group = f.text(f.chat([1, 2]), 2, "2026-12-01T10:01:00Z", { handle: 0 });
  await f.capture();
  assert.equal(header(f.brain.get(direct))[0], `Conversation: ${HANDLE(2)}`);
  assert.match(f.brain.get(direct).content, new RegExp(`\\] \\${HANDLE(2)}: Synthetic note`));
  // A group cannot say which member it was.
  assert.match(f.brain.get(group).content, /\] Incoming contact: Synthetic note/);
});

test("a group names its members: writers first, at most six handles, then how many more", async t => {
  const f = fixture(t);
  const small = f.text(f.chat([3, 1, 2]), 0, "2026-12-01T10:00:00Z", { handle: 0 });
  const six = f.text(f.chat([1, 2, 3, 4, 5, 6]), 0, "2026-12-01T10:01:00Z", { handle: 0 });
  const nine = f.chat([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const large = f.text(nine, 0, "2026-12-01T10:02:00Z", { handle: 0 });
  const answered = f.text(nine, 8, "2026-12-02T10:00:00Z");
  const named = f.text(f.chat([1, 2], "Synthetic team"), 0, "2026-12-01T10:03:00Z", { handle: 0 });
  await f.capture();
  const who = id => header(f.brain.get(id))[0].slice("Conversation: ".length);
  assert.equal(who(small), ["Owner", HANDLE(1), HANDLE(2), HANDLE(3)].join(", "));
  assert.equal(who(six), ["Owner", 1, 2, 3, 4, 5, 6].map(n => typeof n === "number" ? HANDLE(n) : n).join(", "));
  assert.equal(who(large), `Owner, ${[1, 2, 3, 4, 5, 6].map(HANDLE).join(", ")} and 3 more`);
  assert.equal(f.brain.get(large).title, `${who(large)} · 2026-12-01`);
  assert.equal(who(answered), `${[8, 1, 2, 3, 4, 5].map(HANDLE).join(", ")} and 3 more`);
  // A name that the owner gave the group stays its title. The members are still listed.
  assert.equal(who(named), "Synthetic team");
  assert.equal(header(f.brain.get(named))[3], `Participants: Owner, ${HANDLE(1)}, ${HANDLE(2)}`);
});

test("one person is named once, and an unclear chat names nobody new", async t => {
  const f = fixture(t);
  const twice = f.text(f.chat([1, 11]), 0, "2026-12-01T10:00:00Z", { handle: 0 });
  const nobody = f.text(f.chat([]), 0, "2026-12-01T10:01:00Z", { handle: 0 });
  const unclear = f.text(f.chat([1]), 0, "2026-12-01T10:02:00Z", { handle: 0 });
  f.db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(f.chat([2]), 3);
  await f.capture();
  assert.equal(header(f.brain.get(twice))[0], `Conversation: Owner, ${HANDLE(1)}`);
  assert.equal(header(f.brain.get(nobody))[0], "Conversation: Owner");
  assert.equal(header(f.brain.get(unclear))[0], "Conversation: Ambiguous chat attribution");
  assert.doesNotMatch(f.brain.get(unclear).content, /\+1555/);
});

test("a stretch that an earlier version left open gets the name before it is stored", async t => {
  const f = fixture(t), chat = f.chat([2]);
  const first = f.text(chat, 0, "2026-12-10T10:00:00Z", { handle: 2 });
  await f.capture({ now: () => Date.parse("2026-12-10T10:01:00Z") });
  assert.equal(f.brain.size, 0, "still open");
  // The earlier version saved no names with an open stretch.
  const saved = f.state();
  assert.equal(saved.sessionizer.length, 1);
  delete saved.sessionizer[0].members;
  imessage.saveCaptureState(f.statePath, saved);
  await f.capture({ now: () => Date.parse("2026-12-10T18:00:00Z") });
  assert.equal(header(f.brain.get(first))[0], `Conversation: Owner, ${HANDLE(2)}`);
});

test("records that are already stored: nothing is read again, and a full read replaces them under their own id", async t => {
  const f = fixture(t), direct = f.chat([2]), group = f.chat([1, 2, 3]);
  f.text(direct, 2, "2026-12-01T09:00:00Z");
  f.text(direct, 0, "2026-12-01T09:05:00Z", { handle: 2 });
  const alone = [f.text(direct, 0, "2026-12-02T09:00:00Z", { handle: 2 }), f.text(group, 0, "2026-12-02T10:00:00Z", { handle: 0 })];
  f.text(direct, 2, "2026-12-03T09:00:00Z");
  // The earlier version read no member list, which is what an empty one gives.
  f.db.exec("CREATE TABLE kept AS SELECT * FROM chat_handle_join; DELETE FROM chat_handle_join");
  await f.capture();
  const old = new Map(f.brain);
  assert.deepEqual(alone.map(id => header(old.get(id))[0]), ["Conversation: Owner", "Conversation: Owner"]);
  f.db.exec("INSERT INTO chat_handle_join SELECT * FROM kept");

  f.sends.length = 0;
  const next = await f.capture();
  assert.equal(next.rows_seen, 0, "the next pass reads no old text again");
  assert.deepEqual(f.sends, []);
  assert.equal(next.history_gaps, 0, "the names are no change of a stored text");

  await f.capture({ reset: true, readStoredSourceIds: async () => new Set(old.keys()) });
  assert.deepEqual([...f.brain.keys()].sort(), [...old.keys()].sort(), "no new id and no second copy");
  assert.deepEqual(f.sends.filter(row => row.status !== "unchanged").map(row => row.id).sort(), alone.sort());
  for (const id of alone) assert.match(header(f.brain.get(id))[0], /^Conversation: Owner, \+1555/);
});

test("an iPhone backup names the other side in the same way", async t => {
  const f = fixture(t), chat = f.chat([2]);
  f.text(chat, 0, "2026-12-01T10:00:00Z", { handle: 2 });
  const docs = [];
  await loadBackupHistory({ located: { path: f.chatDbPath }, ownerLabel: "Owner", sendEnvelopes: async rows => { docs.push(...rows); },
    openDb: async () => ({ db: f.db, copied: false, close() {} }) });
  assert.deepEqual(docs.map(doc => header(doc)[0]), [`Conversation: Owner, ${HANDLE(2)}`]);
});

test("a chat source that passes no member list keeps its records as they are", () => {
  const sessionizer = new MessageSessionizer();
  for (const [n, sender] of [[1, ""], [2, "A"], [3, "B"], [4, "C"]]) sessionizer.push({ id: `row-${n}`, ts: `2026-12-01T10:0${n}:00Z`,
    platform: "whatsapp", thread_id: "group", direction: sender ? "in" : "out", sender_name: sender, body: "Synthetic note" });
  assert.deepEqual(Object.keys(sessionizer.snapshot()[0]).includes("members"), false);
  const [doc] = sessionizer.finish();
  assert.equal(doc.title, "Owner, A, B · 2026-12-01");
  assert.equal(header(doc)[0], "Conversation: Owner, A, B, C");
});

import { writeFileSync } from "node:fs";
import { cmdIngestImessage } from "../brain.mjs";
import * as scheduler from "../operations/imessage-scheduler.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const route = "/api/admin/brain/refresh-laptop";
async function saved(t, count = 1, setup = () => {}) {
  const f = fixture(t);
  const direct = f.chat([2]), group = f.chat([1, 2, 3], "Practice group");
  const first = f.text(direct, 0, "2026-12-01T10:00:00Z", { handle: 0 });
  f.text(direct, 0, "2026-12-01T10:02:00Z", { handle: 0, body: "A long reply. ".repeat(260) });
  const team = f.text(group, 0, "2026-12-02T10:00:00Z", { handle: 0 });
  for (let n = 0; n < count; n++) f.text(f.chat([3]), 0, "2026-12-03T10:00:00Z");
  const onSend = setup(f);
  // Materialize pre-member records through capture, wire batching and real storage.
  f.db.exec("CREATE TABLE kept AS SELECT * FROM chat_handle_join; DELETE FROM chat_handle_join");
  const p = await createProductFixture();
  t.after(() => p.close());
  const manifest = { client: { slug: "fixture", display_name: "Owner" }, brain: { domain: "brain.invalid" },
    corpora: { imessage: { enabled: true } } };
  const path = join(f.statePath, "..", "fixture.json");
  const statePath = join(f.statePath, "..", ".brain-ingest-imessage.json");
  writeFileSync(path, JSON.stringify(manifest));
  const options = { platform: "darwin", chatDbPath: f.chatDbPath, resolveAdminKey: () => p.env.ADMIN_KEY,
    withBrainLifecycleLock: (_, run) => run({ assertOwned() {} }) };
  const post = (url, body) => p.post(url, body, { "X-Admin-Key": p.env.ADMIN_KEY });
  const calls = [];
  options.request = async (url, init) => {
    assert.equal(String(url), "https://brain.invalid" + route);
    const body = JSON.parse(init.body);
    calls.push(body.action);
    return p.worker.fetch(new Request(url, init), p.env, { waitUntil() {} });
  };
  const capture = () => cmdIngestImessage(manifest, path, { "chat-db": f.chatDbPath }, { ...options,
    scheduledCapture: true, resolveBaseUrl: async () => "https://brain.invalid",
    imessage: { ...imessage, captureOnce: args => imessage.captureOnce({ ...args, now: () => NOW }) },
    postSourceReceipt: async (_, __, body) => assert.equal((await post("/api/admin/brain/source-receipt", body)).status, 200),
    requestIngestBatch: async ({ docs }) => {
      onSend?.(docs);
      const res = await post("/api/admin/brain/ingest/batch", { docs });
      return { res, raw: await res.text() };
    } });
  await capture();
  f.db.exec("INSERT INTO chat_handle_join SELECT * FROM kept; DELETE FROM message WHERE ROWID IN (2,3)");
  const plan = scheduler.buildImessageSchedulerPlan(path, options);
  const at = new Date(NOW).toISOString();
  const proof = { complete: true, observed_at: at, schedulerPid: process.pid };
  const run = (extra = {}) => scheduler.repairAfterCapture({ ...plan, status: "complete", startedAt: at, finishedAt: at },
    proof, { ...options, ...extra });
  const words = () => p.rows(`SELECT d.doc_uid,d.content_hash,d.uri,d.document_date,c.chunk_uid,c.chunk_ix,
    hex(substr(CAST(c.text AS BLOB),length(CAST('['||d.title||']' AS BLOB))+1)) AS words FROM documents d JOIN chunks c USING(doc_uid) ORDER BY c.chunk_uid`);
  const docs = () => p.rows("SELECT source_id, title, meta FROM documents ORDER BY source_id");
  const find = n => p.rows(`SELECT DISTINCT d.source_id FROM chunks_fts f JOIN chunks c ON c.id=f.rowid
    JOIN documents d USING(doc_uid) WHERE chunks_fts MATCH ?`, '"' + HANDLE(n).slice(1) + '"').map(r => r.source_id).sort();
  const state = () => imessage.loadCaptureState(statePath, { strict: true });
  return { ...f, first, team, p, post, run, calls, state, docs, words, find, options, proof, capture };
}

test("the scheduled run leaves texts that are already saved as they are", async t => {
  const f = await saved(t);
  const docs = f.docs(), words = f.words();
  await f.capture();
  assert.deepEqual(f.docs(), docs);
  assert.deepEqual(f.words(), words);
  assert.deepEqual(f.find(2), []);
  assert.deepEqual(f.calls, []);
  const source = readFileSync(new URL("../operations/imessage-scheduler.mjs", import.meta.url), "utf8");
  assert.deepEqual(source.match(/.*repairAfterCapture\(.*/gu), ["export async function repairAfterCapture(result, proof, options = {}) {"],
    "the rewrite exists, but nothing in the scheduler starts it");
});

test("saved texts gain searchable people without replaying a deleted reply or a missing group message", async t => {
  const f = await saved(t);
  const before = f.docs(), words = f.words(), previous = f.state();
  assert.equal(before.length, 3);
  assert.ok(words.length > before.length);
  assert.deepEqual(f.find(2), []);
  const page = await f.post(route, { source: "imessage", action: "text-page", after: "" });
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /long reply|Synthetic note|Practice group/);
  await f.run();
  assert.ok(f.calls.includes("text-members"));
  assert.deepEqual(f.find(2), [f.first, f.team]);
  assert.deepEqual(f.find(1), [f.team]);
  assert.deepEqual(f.words(), words);
  assert.deepEqual(f.docs().map(d => d.source_id), before.map(d => d.source_id));
  const [one, group] = f.docs();
  assert.match(one.title, /15550100002/);
  assert.match(group.title, /Practice group/);
  assert.deepEqual(JSON.parse(group.meta).participants, ["Owner", ...[1, 2, 3].map(HANDLE)]);
  assert.deepEqual(JSON.parse(one.meta).participants, ["Owner", HANDLE(2)]);
  for (const field of Object.keys(previous)) assert.deepEqual(f.state()[field], previous[field]);
  const after = f.docs(), calls = f.calls.length;
  await f.capture();
  await f.run();
  assert.equal(f.calls.length, calls, "a complete pass stays complete through scheduled capture");
  assert.deepEqual(f.docs(), after);
  assert.deepEqual(f.words(), words);
});

test("a lost saved-text receipt rechecks the same page and moves on without a second change", async t => {
  const f = await saved(t, 12);
  const words = f.words(), previous = f.state();
  const generation = () => f.p.first("SELECT generation FROM ingest_removal_generation").generation;
  const original = generation();
  let committed = 0;
  await assert.rejects(f.run({ request: async (...args) => {
    const res = await f.options.request(...args);
    if (f.calls.at(-1) === "text-members" && res.ok) { committed++; throw new Error("lost receipt"); }
    return res;
  } }));
  assert.equal(committed, 1);
  assert.deepEqual(f.state(), previous);
  const after = generation();
  assert.ok(after > original);
  assert.ok(f.find(3).length < 13);
  await f.run();
  assert.equal(generation(), after);
  await f.capture();
  await f.run();
  assert.equal(f.find(3).length, 13);
  assert.deepEqual(f.words(), words);
});

test("text search keeps every byte including emoji and embedded zero, and queues each changed chunk", async t => {
  const f = await saved(t, 0, f => {
    // SQLite's ordinary TEXT reader stops at zero. Seed this edge case at
    // the wire boundary so the old stored body really includes both sides.
    const id = f.text(f.chat([4], "Practice 📚"), 0, "2026-12-03T11:00:00Z", { body: "A note" });
    return docs => {
      for (const doc of docs) if (doc.source_id === id) doc.content += "\0with more words 🎁";
    };
  });
  const before = f.words();
  assert.ok(before.some(row => row.words.includes("0077697468")), "embedded zero and the words after it were saved");
  const sent = f.p.rows("SELECT chunk_uid,generation FROM vector_outbox ORDER BY chunk_uid");
  assert.equal(before.length, sent.length);
  await f.run();
  assert.deepEqual(f.words(), before);
  assert.equal(f.find(4).length, 1);
  const queued = f.p.rows("SELECT chunk_uid,generation FROM vector_outbox ORDER BY chunk_uid");
  assert.equal(sent.length, queued.length);
  for (const [i, row] of queued.entries()) {
    assert.equal(row.chunk_uid, sent[i].chunk_uid);
    assert.ok(row.generation > sent[i].generation);
  }
});

test("a large saved group keeps the six-person limit even in the repair request", async t => {
  const f = await saved(t, 0, f => {
    f.text(f.chat([9, 8, 7, 6, 5, 4, 3, 2, 1]), 8, "2026-12-03T12:00:00Z");
  });
  let listed;
  await f.run({ request: (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "text-members") listed = body.rows.find(r => r.thread === "chat-3").members;
    return f.options.request(url, init);
  } });
  assert.deepEqual(listed, [8, 1, 2, 3, 4, 5].map(HANDLE));
  const large = f.docs().at(-1);
  assert.deepEqual(JSON.parse(large.meta).participants, listed);
  assert.match(large.title, /and 3 more/);
});

test("a conflicting or missing chat never borrows a name from another conversation", async t => {
  const f = await saved(t, 0);
  const before = f.docs();
  f.db.exec("INSERT INTO chat_message_join VALUES (2,1); INSERT INTO chat VALUES (3, 'chat-2', NULL)");
  await f.run();
  assert.deepEqual(f.calls, ["text-page", "text-members"]);
  assert.deepEqual(f.docs(), before);
  assert.deepEqual(f.find(2), []);
});

test("the saved text route checks ownership, pause, source and exact page identity", async t => {
  const f = await saved(t);
  const before = f.docs();
  const body = { source: "imessage", action: "text-page", after: "" };
  assert.equal((await f.p.post(route, body)).status, 401);
  f.p.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  assert.equal((await f.post(route, body)).status, 503);
  delete f.p.env.VECTOR_DRAIN_MODE;
  assert.equal((await f.post(route, { ...body, source: "other" })).ok, false);
  const { rows } = await (await f.post(route, body)).json();
  assert.equal(rows.length, 3);
  const edit = { ...body, action: "text-members", rows: rows.map(({ id, thread }) => ({ id, thread, members: [HANDLE(9)], omitted: 0 })) };
  for (const patch of [{ id: rows[0].id + " " }, { thread: rows[1].thread }, { content: "replacement" },
    { members: [HANDLE(4) + "\nOwner"] }]) {
    const attempt = structuredClone(edit);
    Object.assign(attempt.rows[0], patch);
    assert.equal((await f.post(route, attempt)).ok, false);
  }
  f.p.raw("UPDATE sources SET kind='upload' WHERE name='imessage'");
  assert.equal((await f.post(route, body)).ok, false);
  assert.deepEqual(f.docs(), before);
});

test("an interrupted index write or changed chunk header leaves the whole page and cursor intact", async t => {
  const f = await saved(t);
  const old = f.docs(), words = f.words(), state = f.state();
  f.p.control.failOn = /INSERT INTO vector_outbox/;
  await assert.rejects(f.run());
  assert.ok(f.calls.includes("text-members"));
  assert.match(f.p.seen.sql.at(-1), /INSERT INTO vector_outbox/);
  f.p.control.failOn = null;
  assert.deepEqual(f.state(), state);
  assert.deepEqual(f.docs(), old);
  assert.deepEqual(f.words(), words);
  f.p.raw("UPDATE chunks SET title='other revision' WHERE doc_uid=?", "imessage:" + f.team);
  await assert.rejects(f.run());
  assert.equal(f.calls.filter(c => c === "text-members").length, 2);
  assert.deepEqual(f.state(), state);
  assert.deepEqual(f.docs(), old);
  assert.deepEqual(f.words(), words);
});

test("a stale, partial or foreign capture cannot start an old-text repair", async t => {
  const f = await saved(t);
  let starts = 0;
  const options = { withBrainLifecycleLock: () => { starts++; } };
  const plan = { status: "complete", startedAt: f.proof.observed_at, finishedAt: f.proof.observed_at };
  for (const patch of [{ observed_at: new Date(NOW - 1).toISOString() }, { schedulerPid: process.pid + 1 }, { complete: false }]) {
    await scheduler.repairAfterCapture(plan, { ...f.proof, ...patch }, options);
  }
  assert.equal(starts, 0);
  await f.run(options);
  assert.equal(starts, 1);
  assert.deepEqual(f.calls, []);
});

test("a direct thread still links the reply after the phone lost the entire chat", async t => {
  const { textReviewNote } = await import("../worker/src/lib/text-conversations.js");
  const f = await saved(t, 0, f => {
    const id = f.chat([4]);
    f.db.prepare("UPDATE chat SET guid=? WHERE ROWID=?").run("iMessage;-;" + HANDLE(4), id);
    f.text(id, 4, "2026-12-03T12:00:00Z");
    f.text(id, 0, "2026-12-04T13:00:00Z", { handle: 4 });
  });
  f.db.exec("DELETE FROM message WHERE ROWID>=4; DELETE FROM chat WHERE ROWID=3");
  const replies = () => f.p.rows(`SELECT d.source,d.source_id,d.platform,d.date_source,
    strftime('%Y-%m-%dT%H:%M:%fZ',d.document_date/1000.0,'unixepoch') AS ts,
    d.date_reliable,d.text_reliable,d.uri,c.text AS snippet,1 AS read_complete
    FROM chunks_fts f JOIN chunks c ON c.id=f.rowid JOIN documents d USING(doc_uid)
    WHERE chunks_fts MATCH ? AND c.chunk_ix=0`, '"' + HANDLE(4).slice(1) + '"');
  const review = rows => textReviewNote({ request: { review: "replies" }, zone: "UTC", now: NOW, owner: "Owner" }, rows);
  assert.equal(replies().length, 1);
  assert.match(review(replies()).text, /no later reply/);
  await f.run();
  assert.equal(replies().length, 2);
  assert.match(review(replies()).text, /you wrote back/);
  assert.doesNotMatch(review(replies()).text, /no later reply/);
});

test("text review hides a bare number added to the search title and keeps other figures", async t => {
  const { textDisplayRows } = await import("../worker/src/lib/text-conversations.js");
  const number = HANDLE(5).slice(1);
  const f = await saved(t, 0, f => {
    f.db.prepare("UPDATE handle SET id=? WHERE ROWID=5").run(number);
    f.text(f.chat([5]), 0, "2026-12-03T11:00:00Z", { body: "Crate 8264197 is ready" });
  });
  await f.run();
  const row = f.p.first("SELECT title,platform,text AS snippet FROM chunks WHERE doc_uid='imessage:text-4'");
  assert.ok(row.title.includes(number));
  const [shown] = textDisplayRows({ request: { review: "replies" } }, [row]);
  assert.ok(!shown.title.includes(number));
  assert.ok(!shown.snippet.includes(number));
  assert.match(shown.snippet, /Crate 8264197/);
  assert.match(shown.title, /0005/);
});

test("a lost lease or changed scheduler pin stops the repair before the next operation", async t => {
  const f = await saved(t);
  const previous = f.state(), before = f.docs();
  let lookups = 0;
  await assert.rejects(f.run({ brainPath: join(f.statePath, "..", "other.mjs"),
    resolveAdminKey: () => { lookups++; return f.p.env.ADMIN_KEY; } }), /configuration changed/);
  assert.equal(lookups, 0);
  let checks = 0;
  await assert.rejects(f.run({ withBrainLifecycleLock: (_, fn) => fn({
    assertOwned: () => { checks++; if (f.calls.length) throw new Error("lease lost"); },
  }) }), /lease lost/);
  assert.ok(checks >= 2);
  assert.deepEqual(f.calls, ["text-page"]);
  assert.deepEqual(f.docs(), before);
  assert.deepEqual(f.state(), previous);
});

test("a saved-text receipt for other records cannot advance the local page", async t => {
  const f = await saved(t);
  const before = f.state();
  let receipts = 0;
  await assert.rejects(f.run({ request: async (url, init) => {
    const response = await f.options.request(url, init);
    if (f.calls.at(-1) !== "text-members") return response;
    assert.ok(response.ok);
    receipts++;
    return Response.json({ ...await response.json(), ids: ["other"] });
  } }));
  assert.equal(receipts, 1);
  assert.deepEqual(f.state(), before);
  assert.deepEqual(f.find(2), [f.first, f.team]);
  await f.run();
  assert.equal(f.state().text_participants.next, null);
});
