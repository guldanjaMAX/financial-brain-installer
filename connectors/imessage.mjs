/**
 * iMessage capture core — read the Mac's Messages database incrementally and
 * turn new rows into the same bounded conversation sessions every other chat
 * platform produces.
 *
 * WHERE THIS RUNS, AND WHERE IT CANNOT. Apple exposes message history to a
 * local process through ~/Library/Messages/chat.db, which exists on macOS and
 * nowhere else. Everything here is Mac-only by consequence, not by choice.
 * SMS conversations arrive in the same database when the owner's iPhone has
 * Text Message Forwarding on; they are tagged platform "sms" so they stay
 * distinguishable from real iMessage traffic.
 *
 * THE THREE INVARIANTS THIS FILE EXISTS TO KEEP TRUE
 *
 * 1. IDEMPOTENT ON MESSAGE GUID. chat.db's ROWID is only a local scan cursor;
 *    the message GUID is the durable identity, and it flows into the session
 *    document as part of its source_id (a session is keyed by its first
 *    message's GUID). Re-reading rows that were already sent produces
 *    byte-identical documents that the worker acknowledges as "unchanged".
 *    Re-running is therefore always safe, which is what makes every crash
 *    window below survivable.
 *
 * 2. THE WATERMARK ONLY ADVANCES PAST DURABLE WORK. The state file carries
 *    BOTH the highest ROWID processed AND the sessionizer's open-session
 *    snapshot, written atomically together (tmp + rename, owner-only), and
 *    only after the page's closed documents were acknowledged by the brain.
 *    A kill at any point resumes by replaying at most one page into the
 *    previous snapshot, producing the same sessions again — not a split
 *    conversation, not a gap.
 *
 * 3. ACCESS FAILURES ARE NAMED, NOT GUESSED AT. macOS TCC denies chat.db
 *    reads with EPERM unless Full Disk Access was granted to the exact
 *    binary; that case is reported as full_disk_access_denied with the real
 *    remediation, distinctly from "Messages has never been used here"
 *    (ENOENT) and from a locked or malformed database. The reference
 *    implementation logged all three as the same generic exception forever;
 *    this file's probe is the fix.
 */

import {
  closeSync,
  chmodSync,
  copyFileSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { namedMembers, SAVED_TEXT_PAGE } from "../worker/src/lib/text-participants.js";
import { dedupeImessageEnvelopes } from "./imessage-documents.mjs";
import { dirname, join } from "node:path";
import {
  MESSAGE_SESSION_DEFAULTS,
  MessageSessionizer,
  messageRowDisposition,
  messageThreadKey,
  sessionEnvelope,
} from "../ingest/message-session.mjs";

/** One incremental page. Matches the reference implementation's scan unit. */
export const IMESSAGE_PAGE_SIZE = 5000;

/** Mac absolute time epoch (2001-01-01T00:00:00Z) as a Unix timestamp. */
const MAC_EPOCH_UNIX_SECONDS = 978_307_200;

export function defaultChatDbPath(home = homedir()) {
  return join(home, "Library", "Messages", "chat.db");
}

/**
 * iMessage stores timestamps as time since 2001-01-01 UTC — seconds in old
 * databases, nanoseconds in current ones. Values above ~1e12 can only be
 * nanoseconds (1e12 seconds is the year 33,658), so the magnitude decides.
 */
export function macAbsoluteToIso(value) {
  if (value === null || value === undefined || value === 0) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const seconds = n > 1_000_000_000_000 ? n / 1e9 : n;
  const date = new Date((MAC_EPOCH_UNIX_SECONDS + seconds) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * iMessage vs SMS is decided by the conversation partner's handle.service,
 * case-insensitively — not by any per-message column. "iMessage" means
 * iMessage; anything else ("SMS", null, or an unknown value) is SMS carried
 * in by Text Message Forwarding. Applied to outbound rows too, because the
 * joined handle is still the conversation partner's.
 */
export function platformOf(service) {
  return String(service || "").toLowerCase() === "imessage" ? "imessage" : "sms";
}

/**
 * Extract the text of a message whose `text` column is empty because the body
 * was serialized into the attributedBody typedstream BLOB (iOS 16+ / current
 * macOS). After the NSString (or NSMutableString) class marker and a '+'
 * (0x2b) byte comes a length-prefixed UTF-8 run: one plain length byte for
 * short strings, or a marker byte selecting a little-endian length field —
 * 0x81 (2 bytes), 0x82 (4 bytes), 0x83 (6 bytes).
 *
 * The naive printable-scan heuristic this replaces silently dropped every
 * long and emoji message (0/3000 decoded, verified against this parser's
 * 3000/3000 in the reference stack, June 2026). The bail-out below refuses a
 * decode that is more than ten percent replacement characters rather than
 * storing garbage as someone's words.
 */
export function parseAttributedBody(blob) {
  if (!blob || !blob.length) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const decode = (bytes, encoding) => {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes).trim();
      return text && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text) ? text : null;
    } catch { return null; }
  };
  // Some database writers preserve a BOM-prefixed UTF-16 string directly.
  if (buf[0] === 0xff && buf[1] === 0xfe) return decode(buf.subarray(2), "utf-16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return decode(buf.subarray(2), "utf-16be");

  // The first string is the body. A later NSString may only be an attribute
  // of an NSMutableString body; selecting it would invent different evidence.
  const markers = ["NSString", "NSMutableString"].map(marker => ({ marker, i: buf.indexOf(marker) }))
    .filter(entry => entry.i >= 0).sort((a, b) => a.i - b.i);
  const first = markers[0];
  const header = buf.subarray(2, 13).toString("ascii");
  const typed = buf[0] === 4 && buf[1] === 11 && ["streamtyped", "typedstream"].includes(header);
  // An arbitrary binary archive can contain NSString and printable amounts
  // as metadata. Class-marker coincidence cannot establish a message body.
  if (!typed) return null;
  const bigEndian = typed && header === "typedstream";
  // A class-reference archive can omit the literal class name. Its first
  // framed string still uses the same 01 '+' marker as native readers.
  const framed = typed ? buf.indexOf(Buffer.from([1, 0x2b]), 13) : -1;
  const literalPlus = first ? buf.indexOf(0x2b, first.i + first.marker.length) : -1;
  const plus = [framed >= 0 ? framed + 1 : -1, literalPlus].filter(i => i >= 0).sort((a, b) => a - b)[0] ?? -1;
  if (plus < 0 || plus + 1 >= buf.length) return null;
  let length = buf[plus + 1], start = plus + 2;
  const width = length === 0x81 ? 2 : length === 0x82 ? 4 : length === 0x83 ? 6 : 0;
  if (width) {
    if (width > buf.length - start) return null;
    length = bigEndian ? buf.readUIntBE(start, width) : buf.readUIntLE(start, width);
    start += width;
  } else if (length >= 0x80 && length <= 0x91) return null;
  // subarray silently clamps. Check framing before decoding so a truncated
  // amount can never become a shorter, apparently reliable money figure.
  if (length > buf.length - start) return null;
  return decode(buf.subarray(start, start + length), "utf-8");
}

// Historical comparison only. Never send this decoder's output: it intentionally
// reproduces the old truncation and string-choice bugs to invalidate old claims.
function legacyAttributedBodyForAudit(blob) {
  if (!blob || !blob.length) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  let i = buf.indexOf("NSString");
  let markerLength = "NSString".length;
  if (i < 0) {
    i = buf.indexOf("NSMutableString");
    markerLength = "NSMutableString".length;
    if (i < 0) return null;
  }
  const afterMarker = buf.subarray(i + markerLength);
  const plus = afterMarker.indexOf(0x2b);
  if (plus < 0) return null;
  const s = afterMarker.subarray(plus + 1);
  if (!s.length) return null;

  let length = s[0];
  let start = 1;
  if (length === 0x81) {
    if (s.length < 3) return null;
    length = s.readUInt16LE(1);
    start = 3;
  } else if (length === 0x82) {
    if (s.length < 5) return null;
    length = s.readUInt32LE(1);
    start = 5;
  } else if (length === 0x83) {
    if (s.length < 7) return null;
    length = s.readUIntLE(1, 6);
    start = 7;
  }

  const text = s.subarray(start, start + length).toString("utf-8").trim();
  if (!text) return null;
  let bad = 0;
  for (const ch of text) {
    if (ch === "�" || ch.codePointAt(0) < 0x09) bad++;
  }
  if (bad > Math.max(2, text.length * 0.1)) return null;
  return text;
}

/** Every access failure this connector can name. */
export const CHAT_DB_ACCESS_REASONS = Object.freeze([
  "full_disk_access_denied",
  "chat_db_missing",
  "chat_db_unreadable",
]);

export class ChatDbAccessError extends Error {
  constructor(reason, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ChatDbAccessError";
    this.reason = reason;
  }
}

/**
 * The exact walkthrough for a Full Disk Access denial, built around the ONE
 * binary a Node LaunchAgent chain needs (the reference stack needed three,
 * because a shell wrapper and a package launcher each sat in the spawn chain;
 * this connector invokes node directly, so only node itself is TCC-tracked).
 */
export function fdaRemediationSteps(execPath = process.execPath) {
  return [
    "macOS Full Disk Access has not been granted to this Node binary, so the",
    "Messages database cannot be read. To grant it (about 90 seconds):",
    "  1. Open System Settings, then Privacy & Security, then Full Disk Access",
    "  2. Click +, press Cmd+Shift+. to show hidden files, and add exactly:",
    `       ${execPath}`,
    "  3. Make sure its toggle is ON, then re-run this same command to verify.",
    "A grant given to Terminal does not carry over: macOS tracks each binary in",
    "a launchd chain independently. If this Node binary is version-managed (nvm,",
    "asdf), the grant must be repeated after switching Node versions, because",
    "the path above changes.",
  ];
}

/**
 * Attempt a real read of chat.db and name what happened. This is the honest
 * verification `brain connect imessage` runs, and the reason an FDA denial
 * never masquerades as a missing file or a corrupt database.
 */
export function probeChatDb(path, { open = openSync, close = closeSync } = {}) {
  let fd;
  try {
    fd = open(path, fsConstants.O_RDONLY);
    return { ok: true, path };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        ok: false,
        reason: "chat_db_missing",
        path,
        message:
          `no Messages database exists at ${path}. Messages.app has never been ` +
          "signed in for this macOS user (or a non-standard --chat-db path was given).",
      };
    }
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      return {
        ok: false,
        reason: "full_disk_access_denied",
        path,
        message: `macOS refused to open ${path} (${error.code}). ` +
          "This is the Full Disk Access gate, not a missing file.",
      };
    }
    return {
      ok: false,
      reason: "chat_db_unreadable",
      path,
      message: `the Messages database at ${path} could not be opened: ${error?.message || error}`,
    };
  } finally {
    if (fd !== undefined) close(fd);
  }
}

async function sqliteDatabaseSync() {
  // node:sqlite ships with Node 22+, which package.json already requires.
  // Imported lazily so merely loading this module never prints the
  // experimental-feature warning for commands that do not touch chat.db.
  const { DatabaseSync } = await import("node:sqlite");
  return DatabaseSync;
}

/**
 * Open chat.db read-only, falling back to a private snapshot copy when the
 * live database refuses a read-only open (macOS sometimes does while
 * Messages holds it). The fallback classifies its OWN copy errors: the copy
 * reads the same TCC-protected path, so a denied grant surfaces as the same
 * named full_disk_access_denied there, never as an anonymous copy failure.
 * The reference implementation copied into a world-readable /tmp path and
 * left the copy behind; this one uses an owner-only directory and removes it
 * on close().
 */
export async function openChatDbReadOnly(path, {
  DatabaseSync = null,
  snapshotParent = tmpdir(),
} = {}) {
  const probe = probeChatDb(path);
  if (!probe.ok) throw new ChatDbAccessError(probe.reason, probe.message);
  const Database = DatabaseSync || (await sqliteDatabaseSync());

  const openAt = (dbPath) => {
    const db = new Database(dbPath, { readOnly: true });
    try {
      db.prepare("SELECT count(*) AS n FROM message").get();
      return db;
    } catch (error) {
      // A constructor can succeed before WAL/schema/lock validation fails.
      // Release that reader before fallback and before removing a snapshot.
      try { db.close(); } catch { /* Preserve the original read failure. */ }
      throw error;
    }
  };

  try {
    const db = openAt(path);
    return { db, snapshotDir: null, close: () => db.close() };
  } catch (liveOpenError) {
    let snapshotDir;
    try {
      snapshotDir = mkdtempSync(join(snapshotParent, "brain-imessage-snap-"));
      chmodSync(snapshotDir, 0o700);
      const snap = join(snapshotDir, "chat.db");
      copyFileSync(path, snap);
      chmodSync(snap, 0o600);
      for (const ext of ["-wal", "-shm"]) {
        const side = `${path}${ext}`;
        if (existsSync(side)) {
          copyFileSync(side, `${snap}${ext}`);
          chmodSync(`${snap}${ext}`, 0o600);
        }
      }
      const db = openAt(snap);
      return {
        db,
        snapshotDir,
        close: () => {
          try { db.close(); } finally { rmSync(snapshotDir, { recursive: true, force: true }); }
        },
      };
    } catch (copyError) {
      if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
      if (copyError?.code === "EPERM" || copyError?.code === "EACCES") {
        throw new ChatDbAccessError(
          "full_disk_access_denied",
          `macOS refused to read ${path} while snapshotting it (${copyError.code}). ` +
            "This is the Full Disk Access gate, not a missing file.",
          { cause: copyError }
        );
      }
      throw new ChatDbAccessError(
        "chat_db_unreadable",
        `the Messages database could not be opened directly (${String(liveOpenError?.message || liveOpenError)}) ` +
          `and its snapshot copy also failed (${String(copyError?.message || copyError)})`,
        { cause: copyError }
      );
    }
  }
}

/**
 * Who else is in a chat, by the chat's own handles. One person can hold an
 * iMessage and an SMS handle with the same address, so each address counts once.
 */
function chatMemberReader(db) {
  let members;
  try {
    members = db.prepare(`SELECT DISTINCT member.id AS id FROM chat_handle_join joins
      JOIN handle member ON member.ROWID = joins.handle_id
      WHERE joins.chat_id = ? AND member.id IS NOT NULL ORDER BY member.id`);
  } catch {
    // The names are an addition. A database that keeps no such list still
    // gives its texts, under the names of those who wrote.
    return () => [];
  }
  const known = new Map();
  return chatId => {
    if (!known.has(chatId)) known.set(chatId, members.all(chatId).map(row => String(row.id)));
    return known.get(chatId);
  };
}

/**
 * One incremental page, strictly after the watermark, in ROWID order. ROWID
 * is monotically assigned by SQLite, so "everything after the last one seen"
 * is a complete resume with no clock involved.
 */
export function fetchMessagesSince(db, sinceRowid, limit = IMESSAGE_PAGE_SIZE) {
  const rows = db.prepare(
    `SELECT
       m.ROWID          AS rowid,
       m.guid           AS guid,
       m.text           AS text,
       m.attributedBody AS attributed_body,
       -- Cast, deliberately: current chat.db stores nanosecond INTEGERs near
       -- 8e17, past JavaScript's safe-integer range. As a REAL the value
       -- round-trips as a double whose worst-case error (~128ns) is six
       -- orders of magnitude below the millisecond precision kept anyway.
       CAST(m.date AS REAL) AS date_raw,
       m.is_from_me     AS is_from_me,
       h.id             AS handle_identifier,
       h.service        AS handle_service,
       c.guid           AS chat_guid,
       (SELECT json_group_array(guid) FROM (
         SELECT DISTINCT linked.guid AS guid FROM chat_message_join joins
         JOIN chat linked ON linked.ROWID = joins.chat_id
         WHERE joins.message_id = m.ROWID AND linked.guid IS NOT NULL
         ORDER BY linked.guid
       )) AS chat_guids,
       c.display_name   AS chat_display_name,
       (SELECT COUNT(*) FROM chat_handle_join chj WHERE chj.chat_id = c.ROWID) AS chat_n_handles,
       c.ROWID          AS chat_rowid
     FROM message m
     LEFT JOIN handle h ON h.ROWID = m.handle_id
     -- Page messages, never joined pairs. A duplicate or multi-chat join must
     -- not turn one purchase into several independently keyed documents.
     LEFT JOIN chat c ON c.ROWID = (
       SELECT MIN(linked.ROWID) FROM chat_message_join joins
       JOIN chat linked ON linked.ROWID = joins.chat_id WHERE joins.message_id = m.ROWID
     )
     WHERE m.ROWID > ?
     ORDER BY m.ROWID ASC
     LIMIT ?`
  ).all(sinceRowid, limit);
  const membersOf = chatMemberReader(db);
  return rows.map(row => ({ ...row, chat_members: row.chat_rowid === null ? [] : membersOf(row.chat_rowid) }));
}

/** Map one chat.db row to the shape MessageSessionizer.push() consumes. */
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const chatGuids = row => JSON.parse(row.chat_guids || "[]");
const rowCheck = row => ({
  body_decoder: 2,
  id: digest(String(row.guid || "").trim()),
  // Titles and participant counts can change without changing attribution.
  // Body edits, deletion, date, direction, handle and chat associations affect
  // existing evidence. Detect them, retain a gap, and continue newer capture.
  digest: digest([row.guid, row.text, row.attributed_body ? Buffer.from(row.attributed_body).toString("base64") : null,
    row.date_raw, row.is_from_me, row.handle_identifier, platformOf(row.handle_service), chatGuids(row)]),
});

export function rowToSessionRow(row) {
  const text = row.text && String(row.text).trim() ? String(row.text) : null;
  const body = text || parseAttributedBody(row.attributed_body) || "";
  const ambiguous = chatGuids(row).length > 1;
  const members = ambiguous ? [] : row.chat_members || [];
  return {
    id: String(row.guid || "").trim(),
    ts: macAbsoluteToIso(row.date_raw),
    body,
    platform: platformOf(row.handle_service),
    // Ambiguous attribution is explicit and isolated. Choosing either chat
    // would attach one fact to an arbitrary preceding conversation.
    thread_id: ambiguous ? `ambiguous:${digest(String(row.guid || "").trim())}` : String(row.chat_guid || "unknown"),
    thread_title: ambiguous ? "Ambiguous chat attribution" : String(row.chat_display_name || ""),
    // A sent text has no sender. Only the chat itself says who it went to.
    thread_members: members,
    direction: row.is_from_me ? "out" : "in",
    // No contact-name resolution exists in this connector. Inbound speakers
    // appear as their raw handle (a phone number or an email address); the
    // source matrix says so plainly rather than this file pretending.
    sender_name: row.is_from_me ? "" : String(row.handle_identifier || (members.length === 1 ? members[0] : "")),
  };
}

const FRESH_CAPTURE_STATE = () => ({ version: 1, last_rowid: 0, sessionizer: [] });

export function loadCaptureState(path, { strict = false } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed && parsed.version === 1 && Number.isSafeInteger(parsed.last_rowid) &&
        parsed.last_rowid >= 0 && Array.isArray(parsed.sessionizer)) {
      return parsed;
    }
  } catch (error) {
    if (error.code === "ENOENT") return FRESH_CAPTURE_STATE();
  }
  if (strict) throw Object.assign(new Error("capture checkpoint is unreadable"), { reason: "capture_checkpoint_unreadable" });
  // A corrupt state file must not abort capture. Restarting from ROWID zero
  // costs one long re-scan of already-sent rows (all acknowledged unchanged);
  // refusing to run costs every message from now on.
  return FRESH_CAPTURE_STATE();
}

export function saveCaptureState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  // The snapshot carries message text from open conversations, so the file is
  // owner-only, and it is replaced atomically so a kill mid-write can never
  // leave half-written JSON that silently restarts capture from zero.
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* original error wins */ }
    throw error;
  }
}

// Look up the saved thread, not the latest text. Even a session whose first
// message has left the phone can still have an exact chat and member list.
function savedChatReader(db) {
  const chats = db.prepare("SELECT ROWID AS id FROM chat WHERE guid COLLATE BINARY = ? LIMIT 2");
  const links = db.prepare(`SELECT DISTINCT c.guid FROM message m
    JOIN chat_message_join j ON j.message_id=m.ROWID JOIN chat c ON c.ROWID=j.chat_id
    WHERE m.guid COLLATE BINARY = ? LIMIT 2`);
  const membersOf = chatMemberReader(db);
  return ({ id, thread }) => {
    const chat = chats.all(thread);
    const linked = links.all(id);
    if (chat.length > 1 || linked.some(row => row.guid !== thread)) return [];
    const members = chat.length ? membersOf(chat[0].id) : [];
    // Only an explicit direct-chat address can replace a missing roster.
    const direct = /^(?:any|imessage|sms);-;(\+?\d{7,15}|[^\s;@]+@[^\s;@]+)$/i.exec(thread)?.[1];
    if (direct) return members.some(member => member !== direct) ? [] : [direct];
    return members;
  };
}

export async function repairSavedTexts({ chatDbPath = defaultChatDbPath(), statePath, binding,
  requestPage, assertOwned, openDb = openChatDbReadOnly }) {
  const state = loadCaptureState(statePath, { strict: true });
  const progress = state.text_participants?.binding === binding ? state.text_participants : null;
  if (progress?.next === null) return;
  const after = progress?.next ?? "";
  const invalid = () => { throw new Error("Saved text names could not be checked."); };
  assertOwned();
  const page = await requestPage({ action: "text-page", after });
  if (page?.code !== "text-page" || !Array.isArray(page.rows) || page.rows.length > SAVED_TEXT_PAGE ||
      !(page.next === null || (typeof page.next === "string" && page.next && page.next !== after))) invalid();
  if (page.rows.length) {
    const opened = await openDb(chatDbPath);
    let rows;
    try {
      const lookup = savedChatReader(opened.db);
      rows = page.rows.map(({ id, thread, writers }) => {
        const roster = lookup({ id, thread });
        const byKey = new Map(roster.map(name => [digest([id, name]), name]));
        const members = namedMembers(roster, writers.map(key => byKey.get(key)));
        return { id, thread, members, omitted: roster.length - members.length };
      });
    } finally { opened.close(); }
    assertOwned();
    const receipt = await requestPage({ action: "text-members", after, rows });
    if (receipt?.code !== "text-members" || receipt.next !== page.next ||
        !Array.isArray(receipt.ids) || receipt.ids.length !== rows.length ||
        rows.some(({ id }, i) => receipt.ids[i] !== id) ||
        !Number.isSafeInteger(receipt.updated) || receipt.updated < 0 || receipt.updated > rows.length) invalid();
  }
  // A lost acknowledgement leaves the page eligible. Repeating it can only
  // add missing members. The capture watermark and history holds are separate.
  assertOwned();
  saveCaptureState(statePath, { ...state, text_participants: { binding, next: page.next } });
}

/**
 * Close sessions that can no longer grow. push()'s own eviction only fires
 * when a NEW row arrives, so the last conversation before a quiet spell would
 * stay open — and therefore unsearchable — forever in a tick-based capture.
 * Any future row for these threads would arrive more than maxGapMs after
 * last_ts and would evict them anyway, so closing them now produces exactly
 * the documents the sessionizer would eventually have produced.
 */
export function finishStaleSessions(sessionizer, {
  nowMs = Date.now(),
  maxGapMs = MESSAGE_SESSION_DEFAULTS.maxGapMs,
} = {}) {
  const out = [];
  for (const [key, session] of sessionizer.active) {
    const last = Date.parse(session.last_ts);
    if (Number.isFinite(last) && nowMs - last > maxGapMs) {
      const envelope = sessionEnvelope(session);
      if (envelope) out.push(envelope);
      sessionizer.active.delete(key);
    }
  }
  return out;
}

/** Older scan checkpoints are not delivery proof. Rebase them once against
 * live stored conversation identities, then use the normal atomic checkpoint.
 * A conversation is keyed by its FIRST message, so replay its whole local day:
 * starting at its last row could split another thread into a duplicate session.
 */
async function reconcileStoredHistory(previous, { readStoredSourceIds, chatDbPath, openDb, groupingTimezone, reconcilePageSize }) {
  if (!readStoredSourceIds || previous.stored_history_checked === true) return previous;
  if (previous.last_rowid === 0) return { ...previous, stored_history_checked: true };
  const opened = await openDb(chatDbPath);
  try {
    const high = opened.db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS high_water FROM message").get().high_water;
    const legacyRewind = high < previous.last_rowid && !Object.keys(previous.row_checks || {}).length;
    const stored = await readStoredSourceIds();
    if (!(stored instanceof Set) || [...stored].some(id => typeof id !== "string" || !id)) {
      throw new Error("stored Messages history is unverified");
    }
    const ids = [...stored];
    const through = previous.stored_history_search_through ?? high;
    const rows = stored.size ? opened.db.prepare(`SELECT ROWID AS rowid, guid, CAST(date AS REAL) AS date_raw
      FROM message WHERE ROWID <= ? ORDER BY ROWID DESC LIMIT ?`).all(through, reconcilePageSize) : [];
    const newest = rows.find(row => stored.has(row.guid));
    if (!newest && rows.length === reconcilePageSize && rows.at(-1).rowid > 1) {
      // Search progress is separate from the delivery watermark. Never hold
      // the Brain's lease for a whole large history just to find its anchor.
      return { ...previous, stored_history_search_through: rows.at(-1).rowid - 1,
        capture_reconcile_rows: rows.length, capture_reconcile_high: high };
    }
    // ROWIDs can change after restoring/rebuilding the local database. A
    // legacy scan cursor can recover only when an indexed family GUID still
    // anchors this database. Empty/unavailable/unrelated inventory is not
    // authority to replay a different history. Keep the old checkpoint and
    // its historical hold even after anchored current capture resumes.
    if (legacyRewind && (!newest || !macAbsoluteToIso(newest.date_raw))) {
      throw Object.assign(new Error("capture history is unverified"), { reason: "history_rewind" });
    }
    if (newest?.rowid >= previous.last_rowid) return { ...previous, stored_history_checked: true,
      capture_reconcile_rows: rows.length };
    let before = 0;
    if (newest && macAbsoluteToIso(newest.date_raw)) {
      const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: groupingTimezone,
        year: "numeric", month: "2-digit", day: "2-digit" });
      const day = formatter.format(new Date(macAbsoluteToIso(newest.date_raw)));
      // Bound boundary discovery too. An exceptionally busy day falls back to
      // zero, still replayed in ordinary bounded capture pages.
      const rows = opened.db.prepare(`SELECT ROWID AS rowid, CAST(date AS REAL) AS date_raw
        FROM message WHERE ROWID <= ? ORDER BY ROWID DESC LIMIT ?`).all(newest.rowid, IMESSAGE_PAGE_SIZE + 1);
      let earliest = newest.rowid, foundBoundary = false;
      for (const row of rows) {
        const ts = macAbsoluteToIso(row.date_raw);
        if (ts && formatter.format(new Date(ts)) !== day) { foundBoundary = true; break; }
        earliest = row.rowid;
      }
      if (foundBoundary || rows.length <= IMESSAGE_PAGE_SIZE) before = earliest - 1;
    }
    return { ...previous, last_rowid: before, sessionizer: [], stored_history_checked: true,
      replay_source_ids: ids, capture_reconcile_rows: rows.length };
  } finally { opened.close(); }
}

/**
 * One complete capture pass: read every page strictly after the watermark,
 * sessionize, send closed documents, persist. Returns honest counts so an
 * initial history load can report what it actually did.
 *
 * Unlike the reference daemon, a full page triggers an IMMEDIATE next read
 * rather than a sleep — a first historical load proceeds at disk speed, and
 * only a short or empty page means "caught up".
 */
import { nextItemRetry } from "../worker/src/lib/item-retry.js";

export async function captureOnce({
  chatDbPath = defaultChatDbPath(),
  statePath,
  sendEnvelopes,
  ownerLabel = "Owner",
  groupingTimezone = "UTC",
  pageSize = IMESSAGE_PAGE_SIZE,
  maxRows = Infinity,
  maxGapMs = MESSAGE_SESSION_DEFAULTS.maxGapMs,
  now = () => Date.now(),
  openDb = openChatDbReadOnly,
  flushOnly = false,
  dryRun = false,
  reset = false,
  verifyLocalRange = false,
  onPage = () => {},
  auditPageSize = 128,
  readStoredSourceIds = null,
  reconcilePageSize = IMESSAGE_PAGE_SIZE,
} = {}) {
  if (!statePath) throw new Error("captureOnce requires a statePath");
  if (typeof sendEnvelopes !== "function") throw new Error("captureOnce requires a sendEnvelopes function");
  if (!Number.isSafeInteger(reconcilePageSize) || reconcilePageSize < 1 || reconcilePageSize > IMESSAGE_PAGE_SIZE) {
    throw new Error("capture reconciliation page size is invalid");
  }

  const previous = loadCaptureState(statePath, { strict: verifyLocalRange });
  const state = reset ? { ...FRESH_CAPTURE_STATE(), ...(readStoredSourceIds ? { stored_history_checked: true } : {}) }
    : flushOnly ? previous : await reconcileStoredHistory(previous,
    { readStoredSourceIds, chatDbPath, openDb, groupingTimezone, reconcilePageSize });
  const reconciling = state.stored_history_checked !== true && state.stored_history_search_through !== undefined;
  const replayStarts = new Set(state.replay_source_ids || []);
  const checks = structuredClone(state.row_checks || {});
  // ROWIDs page the database; GUIDs identify evidence. Older snapshots and
  // repeated source rows can cross a page boundary with the same GUID. Do not
  // append an already represented purchase to a conversation a second time.
  const knownGuids = new Map(Object.entries(checks).map(([rowid, check]) => [check.id, { rowid: Number(rowid), ...check }]));
  const pending = structuredClone(state.pending_rows || {});
  const rowRetries = structuredClone(state.row_retries || {});
  // Keep an undelivered closed session under the same owner-only atomic
  // checkpoint as open sessions. No body is copied into a receipt or a log.
  const deliveries = new Map((previous.delivery_retries ?? []).map(r => [r.envelope.source_id,r]));
  const historyGaps = structuredClone(previous.history_gaps || {});
  const refused = new Set(previous.refused_documents || []);
  // A replay can prove the CURRENT local database. It cannot prove that old
  // remotely stored sessions, deletions or changed history were reconciled.
  // Preserve those holds across --reset; no automatic reset or remote removal.
  const legacyUnverified = previous.legacy_history_unverified === true ||
    (previous.last_rowid > 0 && (!previous.row_checks || reset));
  const legacyCheckpoint = previous.legacy_checkpoint || (legacyUnverified && previous.last_rowid > 0 ? {
    last_rowid: previous.last_rowid,
    ...(previous.anchor ? { anchor: structuredClone(previous.anchor) } : {}),
    ...(previous.prefix ? { prefix: structuredClone(previous.prefix) } : {}),
  } : null);
  let auditCursor = state.audit_cursor || 0;
  let auditPending = false;
  const sessionizer = new MessageSessionizer({
    ownerLabel,
    groupingTimezone,
    active: state.sessionizer,
  });

  const counts = {
    pages: 0,
    rows_seen: 0,
    rows_pushed: 0,
    rows_skipped: { no_guid: 0, no_timestamp: 0, no_text: 0 },
    documents_sent: 0,
    documents_would_send: 0,
    sessions_open: 0,
    started_watermark: state.last_rowid,
    watermark: state.last_rowid,
    caught_up: false,
    first_row_at: null,
    last_row_at: null,
    // What this pass READ is never what it DELIVERED. A conversation stays in
    // local state until it goes quiet for maxGapMs or the day turns, so on a
    // Mac in daily use the newest rows above are routinely still unsent. These
    // two bound the messages a caller may claim are searchable now: everything
    // strictly older than the earliest message of any still-open session was
    // sent, because rows arrive chronologically and no held row precedes it.
    first_delivered_at: null,
    delivered_through: null,
    dry_run: dryRun,
    pending_rows: 0,
    history_gaps: 0,
    history: "verified",
    refused_documents: 0,
    audit_rows: 0,
    reconciliation_rows: state.capture_reconcile_rows ?? 0,
    duplicate_rows: 0,
    duplicate_documents: 0,
    ...(state.last_rowid < previous.last_rowid ? { rebased_from: previous.last_rowid } : {}),
  };

  const sentDocuments = new Map();
  const dispatch = async (envelopes, final = false) => {
    const unique = dedupeImessageEnvelopes(envelopes, { seen: sentDocuments });
    counts.duplicate_documents += unique.duplicates;
    // A complete-looking copy cannot establish which conflicting old window
    // was authoritative. Continue delivery while keeping historical coverage
    // held, including on later quiet runs.
    for (const id of unique.conflicts) historyGaps[`duplicate:${digest(id)}`] = true;
    envelopes = unique.envelopes;
    if (!envelopes.length) return;
    if (dryRun) {
      counts.documents_would_send += envelopes.length;
      return;
    }
    const annotated = envelopes.map(envelope => envelope.metadata?.thread_id?.startsWith("ambiguous:")
      ? { ...envelope, content: `${envelope.content}\n\nChat attribution is ambiguous; this message is represented once.`,
        metadata: { ...envelope.metadata, chat_attribution: "ambiguous" } } : envelope);
    // A last batch with no other delivered work can still use the
    // original checkpoint for immediate replay. Earlier pages and due
    // retries must never keep a later session from being processed.
    const receipt = await sendEnvelopes(annotated, {
      finalOnly: final && !counts.documents_sent && !deliveries.size && !sessionizer.active.size,
    });
    for (const id of receipt?.conflictingSourceIds || []) historyGaps[`duplicate:${digest(id)}`] = true;
    for (const id of receipt?.refusedSourceIds || []) refused.add(id);
    for (const id of receipt?.acceptedSourceIds || []) refused.delete(id);
    const failed = new Set(receipt?.failedSourceIds ?? []);
    for (const envelope of envelopes) {
      const id = envelope.source_id;
      if (failed.has(id)) {
        deliveries.set(id,{envelope,...nextItemRetry(deliveries.get(id),"delivery_failed",now())});
      } else if (!deliveries.has(id) || receipt?.acceptedSourceIds?.includes(id) || receipt?.refusedSourceIds?.includes(id)) {
        deliveries.delete(id);
        counts.documents_sent++;
      }
    }
  };
  // Delivery bookkeeping for the two counts above. `pushedThrough` is the
  // newest message this pass handed to the sessionizer; `sessionOpenedAfter`
  // remembers, per open session, what had been delivered before it began.
  let pushedThrough = null;
  const sessionOpenedAfter = new Map();
  const settleDeliveredRange = () => {
    let earliestOpen = null;
    let deliveredThrough = pushedThrough;
    for (const [key, session] of sessionizer.active) {
      if (earliestOpen && !(Date.parse(session.first_ts) < Date.parse(earliestOpen))) continue;
      earliestOpen = session.first_ts;
      const before = sessionOpenedAfter.get(key) ?? null;
      // Strictly before, so a message sharing an instant with a held one can
      // never be inside the claim.
      deliveredThrough = before && Date.parse(before) < Date.parse(session.first_ts) ? before : null;
    }
    counts.delivered_through = deliveredThrough;
    if (!deliveredThrough) counts.first_delivered_at = null;
  };

  const settleGaps = () => {
    counts.pending_rows = Object.keys(pending).length;
    counts.history_gaps = Object.keys(historyGaps).length;
    counts.refused_documents = refused.size;
    counts.history = legacyUnverified ? "legacy_unverified" : counts.history_gaps ? "changed" : auditPending ? "checking" : "verified";
    counts.history_pending = legacyUnverified || auditPending;
    counts.pending_deliveries = deliveries.size;
    counts.withheld = counts.pending_rows + counts.history_gaps + refused.size + deliveries.size;
    counts.history_held = counts.withheld > 0 || counts.history_pending;
  };
  const persist = () => {
    settleGaps();
    if (dryRun) return;
    saveCaptureState(statePath, {
      version: 1,
      ...(previous.text_participants ? { text_participants: previous.text_participants } : {}),
      row_checks: checks, pending_rows: pending, history_gaps: historyGaps,
      row_retries: rowRetries, delivery_retries: [...deliveries.values()],
      refused_documents: [...refused], legacy_history_unverified: legacyUnverified,
      ...(legacyCheckpoint ? { legacy_checkpoint: legacyCheckpoint } : {}),
      audit_cursor: auditCursor,
      last_rowid: counts.watermark,
      ...(state.stored_history_checked ? { stored_history_checked: true } : {}),
      ...(reconciling ? { stored_history_search_through: state.stored_history_search_through } : {}),
      ...(!counts.caught_up && replayStarts.size ? { replay_source_ids: [...replayStarts] } : {}),
      sessionizer: sessionizer.snapshot(),
      updated_at: new Date(now()).toISOString(),
    });
  };

  if (flushOnly) {
    const envelopes = sessionizer.finish();
    await dispatch(envelopes, true);
    counts.sessions_open = 0;
    persist();
    return counts;
  }

  if (reconciling) {
    counts.high_water = state.capture_reconcile_high;
    counts.sessions_open = sessionizer.active.size;
    persist();
    return counts;
  }

  const opened = await openDb(chatDbPath);
  try {
    // An earlier version saved open stretches without the chat's members, and
    // such a stretch can close without another text.
    const membersOf = chatMemberReader(opened.db);
    for (const session of sessionizer.active.values()) if (!session.members) {
      const chat = opened.db.prepare("SELECT MIN(ROWID) AS id FROM chat WHERE guid = ?").get(session.thread_id);
      const members = chat.id === null ? [] : membersOf(chat.id);
      if (members.length) session.members = members;
    }
    if (verifyLocalRange) {
      counts.high_water = opened.db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS high_water FROM message").get().high_water;
      if (!Number.isSafeInteger(counts.high_water) || (counts.high_water < counts.started_watermark && !Object.keys(state.row_checks || {}).length)) {
        throw Object.assign(new Error("capture history is unverified"), { reason: "history_rewind" });
      }
      // Retention can remove the newest row. Never rewind the scan checkpoint.
      // Its missing/changed evidence is audited separately from new progress.
      counts.high_water = Math.max(counts.high_water, counts.started_watermark);
    }
    // A bounded audit reads pages before any network send. It never keeps a
    // SQLite read transaction open while waiting for the Brain. Large histories
    // stay visibly under review until the audit reaches the prior checkpoint.
    const oldRows = Object.keys(checks).map(Number).sort((a, b) => a - b);
    const auditRows = oldRows.filter(rowid => rowid > auditCursor).slice(0, auditPageSize);
    for (const rowid of auditRows) {
      const raw = fetchMessagesSince(opened.db, rowid - 1, 1)[0];
      counts.audit_rows++;
      if (!raw || raw.rowid !== rowid || rowCheck(raw).digest !== checks[rowid].digest) {
        historyGaps[rowid] = true;
        // A reused ROWID with a new GUID is new evidence, not the old message.
        if (raw?.rowid === rowid && rowCheck(raw).id !== checks[rowid].id &&
            !Object.values(checks).some(check => check.id === rowCheck(raw).id)) pending[rowid] = "reused_rowid";
      }
      if (raw?.rowid === rowid && rowCheck(raw).digest === checks[rowid].digest && checks[rowid].body_decoder !== 2) {
        if ((!raw.text || !String(raw.text).trim()) && raw.attributed_body?.length &&
            legacyAttributedBodyForAudit(raw.attributed_body) !== parseAttributedBody(raw.attributed_body)) {
          // The old session may already contain a partial or wrong body.
          // Do not add a second copy or certify it from unchanged source bytes.
          historyGaps[`body_decoder:${rowid}`] = true;
        }
        checks[rowid] = { ...checks[rowid], body_decoder: 2 };
      }
      auditCursor = rowid;
    }
    auditPending = oldRows.some(rowid => rowid > auditCursor);
    if (!auditPending) auditCursor = 0;

    const due = [...deliveries.values()].filter(r => r.retry_at <= now())
      .sort((a,b) => a.retry_at-b.retry_at).slice(0, auditPageSize);
    if (due.length) await dispatch(due.map(r => r.envelope));

    // Bad rows live in a durable side queue rather than holding every newer
    // page. Recheck from the real database; never guess a date or identity.
    // Local rows can be corrected between ticks. Prioritize untried
    // rows, then use spare slots to see corrections without a delay.
    const dueRows = Object.keys(pending).map(Number)
      .sort((a,b) => (rowRetries[a]?.retry_at ?? 0)-(rowRetries[b]?.retry_at ?? 0) || a-b);
    for (const rowid of dueRows.slice(0, auditPageSize)) {
      rowRetries[rowid] = nextItemRetry(rowRetries[rowid],pending[rowid],now());
      const raw = fetchMessagesSince(opened.db, rowid - 1, 1)[0];
      if (!raw || raw.rowid !== rowid) continue;
      const row = rowToSessionRow(raw);
      if (!row.id || !row.ts) continue;
      if (!row.body && raw.attributed_body?.length) continue;
      if (messageRowDisposition(row) === "represented") {
        const retry = new MessageSessionizer({ ownerLabel, groupingTimezone });
        retry.push(row);
        await dispatch(retry.finish());
      }
      checks[rowid] = rowCheck(raw);
      knownGuids.set(checks[rowid].id, { rowid, ...checks[rowid] });
      delete pending[rowid];
      delete rowRetries[rowid];
    }
    let remaining = maxRows;
    for (;;) {
      const limit = Math.min(pageSize, remaining);
      if (limit <= 0) {
        if (verifyLocalRange && counts.watermark >= counts.high_water) counts.caught_up = true;
        break;
      }
      const rows = fetchMessagesSince(opened.db, counts.watermark, limit);
      if (!rows.length) {
        counts.caught_up = true;
        break;
      }
      counts.pages++;
      counts.rows_seen += rows.length;
      remaining -= rows.length;

      const closed = [];
      let pageMaxRowid = counts.watermark;
      for (const raw of rows) {
        pageMaxRowid = Math.max(pageMaxRowid, Number(raw.rowid) || 0);
        const row = rowToSessionRow(raw);
        if (row.ts) {
          if (!counts.first_row_at || Date.parse(row.ts) < Date.parse(counts.first_row_at)) counts.first_row_at = row.ts;
          if (!counts.last_row_at || Date.parse(row.ts) > Date.parse(counts.last_row_at)) counts.last_row_at = row.ts;
        }
        if (!row.id) { counts.rows_skipped.no_guid++; pending[raw.rowid] = "no_guid"; continue; }
        if (!row.ts) { counts.rows_skipped.no_timestamp++; pending[raw.rowid] = "no_timestamp"; continue; }
        const check = rowCheck(raw);
        const represented = knownGuids.get(check.id);
        if (represented && represented.rowid !== raw.rowid) {
          counts.duplicate_rows++;
          // Identical repeats need no second amount. Changed copies cannot
          // safely amend a session that may already be stored; expose a gap
          // instead of silently presenting either version as verified history.
          if (represented.digest !== check.digest) historyGaps[raw.rowid] = true;
          checks[raw.rowid] = check;
          continue;
        }
        if (!row.body && raw.attributed_body?.length) {
          // An unsupported archive is missing evidence, not proof of a
          // tapback. Retry its real source bytes without blocking newer rows.
          counts.rows_skipped.no_text++;
          pending[raw.rowid] = "undecodable_body";
          continue;
        }
        checks[raw.rowid] = check;
        knownGuids.set(check.id, { rowid: raw.rowid, ...check });
        if (!row.body) {
          // Tapbacks, attachment-only rows and undecodable bodies land here.
          // They are counted, not silently dropped, so "why is this thread
          // thinner than my phone shows" has an answer.
          counts.rows_skipped.no_text++;
          continue;
        }
        // The sessionizer, not this loop, decides what becomes a document, and
        // it drops a row whose whole text is a media marker ("[image]",
        // "[audio]", "[video]") — an attachment-only row that arrived with a
        // placeholder body rather than with no body at all. Ask its own
        // classifier BEFORE pushing: counting such a row as delivered moved
        // `pushedThrough`, and with it delivered_through and the receipt's
        // target_range.through, onto a message that was never sent and can
        // never be searched. It belongs in the same attachment bucket as the
        // bodyless rows above.
        if (messageRowDisposition(row) !== "represented") {
          counts.rows_skipped.no_text++;
          continue;
        }
        counts.rows_pushed++;
        // The newest message delivered before this session opened, recorded as
        // it opens because only then is "before" still known. A session
        // restored from a previous pass's snapshot gets no entry, and reports
        // no delivered bound rather than a guessed one.
        const key = messageThreadKey(row);
        const deliveredBefore = pushedThrough;
        // Earlier manual flushes or quiet ticks may have closed a session
        // inside this day. Preserve every stored start during recovery so a
        // replay cannot merge that document into its predecessor.
        const active = sessionizer.active.get(key);
        if (replayStarts.has(row.id) && active && active.first_id !== row.id) {
          const envelope = sessionEnvelope(active);
          if (envelope) closed.push(envelope);
          sessionizer.active.delete(key);
        }
        closed.push(...sessionizer.push(row));
        if (sessionizer.active.get(key)?.first_id === row.id) {
          sessionOpenedAfter.set(key, deliveredBefore);
        }
        if (!counts.first_delivered_at || Date.parse(row.ts) < Date.parse(counts.first_delivered_at)) {
          counts.first_delivered_at = row.ts;
        }
        if (!pushedThrough || Date.parse(row.ts) > Date.parse(pushedThrough)) pushedThrough = row.ts;
      }

      // Documents first, then the watermark+snapshot pair, atomically. A kill
      // between the two re-sends this page's documents (acknowledged
      // unchanged) instead of ever skipping rows.
      await dispatch(closed);
      counts.watermark = pageMaxRowid;
      // The scheduled final page also waits for the end-of-pass stale-session send.
      if (!verifyLocalRange || (rows.length === limit && remaining > 0)) persist();
      onPage({ page: counts.pages, rows: rows.length, watermark: counts.watermark });

      // A short page proves the scan is caught up; a full page means known
      // backlog, so continue immediately rather than sleeping on it.
      if (rows.length < limit) {
        counts.caught_up = true;
        break;
      }
    }

    const stale = finishStaleSessions(sessionizer, { nowMs: now(), maxGapMs });
    await dispatch(stale, true);
    counts.sessions_open = sessionizer.active.size;
    settleDeliveredRange();
    settleGaps();
    if (counts.history_held) { counts.delivered_through = null; counts.first_delivered_at = null; }
    persist();
    return counts;
  } finally {
    opened.close();
  }
}
