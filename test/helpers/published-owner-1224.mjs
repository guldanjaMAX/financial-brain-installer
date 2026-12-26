// Made-up owners of the published 0.4.80: one mailbox, one Google Drive, one folder on the computer.
// Their saved progress in test/fixtures/published-0480.json was written by 0.4.80 itself, through these helpers:
//   node test/helpers/published-owner-1224.mjs <folder of 0.4.80 with its packages>
// A test loads a state and goes on with this build. Every request for a mail, a file or a photo scan is counted.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { virtualClock, world } from "../fixtures/drive-fast-replay.mjs";

export const DAY = 86_400_000;
const FIRST = Date.parse("2026-12-01T16:00:00Z");
const json = (value, status = 200) => Response.json(value, { status });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const STORED = fileURLToPath(new URL("../fixtures/published-0480.json", import.meta.url));
export const published = () => JSON.parse(readFileSync(STORED, "utf8"));

/** The parts of one program version that the helpers use. */
export async function program(root) {
  const at = file => import(pathToFileURL(join(resolve(root), file)).href);
  return { brain: await at("brain.mjs"), run: await at("ingest/run.mjs"), lock: await at("operations/source-ingest-lock.mjs"),
    gmail: await at("connectors/gmail.mjs"), fixture: (await at("test/helpers/gmail-batch-fixture.mjs")).fixture };
}

// ---------------------------------------------------------------- Gmail
const CSV = "﻿Account,Amount\r\n\"Invented, checking\",\"1,234.56\"\r\nExpense,(45.67)\r\n";
/** `files` holds the attachments of every third mail. The newest mail comes first, as Google lists it. */
export const mails = (count, from = 0) => Array.from({ length: count }, (_, i) => from + i).map(n => ({ id: `mail-${n}`, ms: FIRST - (60 - n) * 3_600_000,
  text: `Invented mail number ${n}. The fence quote is ${100 + n} dollars.`, files: n % 3 === 1 ? ["report.csv"] : [] })).reverse();

function mailbox(owner, asked) {
  const b64 = text => Buffer.from(text).toString("base64url"), at = m => new Date(m.ms).toUTCString().replace("GMT", "+0000");
  const heads = m => [["From", "Office <office@example.invalid>"], ["To", "owner@example.invalid"], ["Date", at(m)], ["Subject", `Invented note ${m.id}`]];
  const named = rows => rows.map(([name, value]) => ({ name, value }));
  const attached = f => [["Content-Type", `text/csv; name="${f}"`], ["Content-Disposition", `attachment; filename="${f}"`], ["Content-Transfer-Encoding", "base64"]];
  const words = (m, partId) => ({ partId, mimeType: "text/plain", filename: "", headers: named([["Content-Type", "text/plain; charset=utf-8"]]), body: { size: m.text.length, data: b64(m.text) } });
  const full = m => m.files.length ? { partId: "", mimeType: "multipart/mixed", filename: "", headers: named([...heads(m), ["Content-Type", "multipart/mixed; boundary=\"edge\""]]), body: { size: 0 },
    parts: [words(m, "0"), ...m.files.map((f, i) => ({ partId: String(i + 1), mimeType: "text/csv", filename: f, headers: named(attached(f)), body: { attachmentId: `part-${i + 1}`, size: Buffer.byteLength(CSV) } }))] }
    : { ...words(m, ""), headers: named([...heads(m), ["Content-Type", "text/plain; charset=utf-8"]]) };
  const raw = m => [...heads(m).map(row => row.join(": ")), "MIME-Version: 1.0", ...(m.files.length
    ? ["Content-Type: multipart/mixed; boundary=\"edge\"", "", "--edge", "Content-Type: text/plain; charset=utf-8", "", m.text,
      ...m.files.flatMap(f => ["--edge", ...attached(f).map(row => row.join(": ")), "", Buffer.from(CSV).toString("base64")]), "--edge--", ""]
    : ["Content-Type: text/plain; charset=utf-8", "", m.text, ""])].join("\r\n");
  return async url => {
    const { hostname, pathname, searchParams: q } = new URL(url), path = pathname.replace("/gmail/v1/users/me/", "");
    if (hostname !== "gmail.googleapis.com") throw new Error(`unexpected request ${hostname}${pathname}`);
    if (path === "profile") return json({ emailAddress: "owner@example.invalid", historyId: String(owner.marker) });
    if (path === "messages") {
      const list = owner.mails.filter(m => !/has:attachment/.test(q.get("q") || "") || m.files.length), size = Number(q.get("maxResults") || 100), from = Number(q.get("pageToken") || 0);
      return json({ messages: list.slice(from, from + size).map(({ id }) => ({ id, threadId: id })), ...(from + size < list.length ? { nextPageToken: String(from + size) } : {}) });
    }
    if (path === "history") return json({ history: owner.records.filter(row => Number(row.id) > Number(q.get("startHistoryId"))), historyId: String(owner.marker) });
    const [, id, , part] = path.match(/^messages\/([^/]+)(\/attachments\/part-(\d+))?$/) || [], m = owner.mails.find(row => row.id === id);
    if (!m) return json({ error: { code: 404, message: "not found" } }, 404);
    if (part) { asked.files.push(`${id}#${part}`); return json({ size: Buffer.byteLength(CSV), data: b64(CSV) }); }
    const format = q.get("format") || "full", base = { id, threadId: id, historyId: "1", labelIds: ["INBOX"], internalDate: String(m.ms) };
    if (["minimal", "metadata"].includes(format)) return json(base);
    asked.mails.push(id); owner.clock += 60_000;
    return json(format === "raw" ? { ...base, sizeEstimate: raw(m).length, raw: b64(raw(m)) } : { ...base, payload: full(m) });
  };
}

/** One daily Gmail run. `minutes` is the time it gets; a mail takes one minute here. */
export async function gmailDay({ fixture, gmail }, owner, { minutes = 60 } = {}) {
  const asked = { mails: [], files: [], sent: [] }, key = async () => "invented", read = { ...gmail };
  for (const name of ["listHistory", "listMessagePage", "currentHistoryId", "messagePolicy", "toEnvelope", "listMessages"]) read[name] = (_token, ...rest) => gmail[name](key, ...rest);
  await fixture(async f => {
    f.options = { gmail: read, ingestNowMs: () => owner.clock };
    f.providerFetch = mailbox(owner, asked);
    f.setState(owner.state); f.stored = new Set(owner.stored); f.remoteParts = new Map(owner.parts);
    f.respond = docs => { for (const { source_id } of docs) { f.stored.add(`gmail:${source_id.split(/#(?:part|mime)/)[0]}`); asked.sent.push(source_id); }
      return json({ results: docs.map(({ source_id }) => ({ source_id, status: "created", chunks: 1 })) }); };
    const { error } = await f.once({ only: "gmail" }, { deferGmailRemovals: true, allowPartialRefresh: true, ingestDeadlineAt: owner.clock + minutes * 60_000 });
    if (error) throw error;
    Object.assign(owner, { state: f.state(), stored: [...f.stored], parts: [...f.remoteParts] });
  });
  owner.clock += DAY;
  return asked;
}
export function mailArrives(owner, mail) {
  owner.mails.unshift(mail);
  owner.records.push({ id: String(++owner.marker), messagesAdded: [{ message: { id: mail.id, threadId: mail.id, labelIds: ["INBOX"] } }] });
}

// ---------------------------------------------------------------- Google Drive
const DRIVE_FILES = [...Array.from({ length: 9 }, (_, n) => [`text${n}`, "text"]), ["doc0", "doc"], ["doc1", "doc"], ["photo0", "photo"], ["photo1", "photo"], ["film0", "media"], ["torn0", "torn"]];
/** One Drive run. `minutes` is the time it gets. The skip list holds text3 when `owner.exclude` says so. */
export async function driveDay({ brain, run, lock }, owner, { minutes = 25, added = [] } = {}) {
  const clock = virtualClock(owner.clock), dir = mkdtempSync(join(tmpdir(), "published-drive-")), manifestPath = join(dir, "manifest.json");
  const w = world({ clock, policy: { rootFolderIds: ["root0"] }, textOf: id => id === "torn0" ? "not a whole document" : null });
  const put = ([id, kind]) => { w.add(id, kind === "torn" ? "text" : kind, { at: FIRST - 40 * DAY });
    if (kind === "torn") Object.assign(w.files.get(id), { name: `${id}.docx`, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }); };
  DRIVE_FILES.forEach(put);
  for (const id of owner.added) w.add(id, "text", { at: FIRST });
  owner.feed.forEach(([id, time]) => w.change(id, time));
  for (const id of added) { w.add(id, "text"); w.change(id, clock.now()); owner.added.push(id); owner.feed.push([id, clock.now()]); }
  for (const [id, part] of owner.stored) w.stored.set(id, part);
  const manifest = { brain: { domain: "owner.invalid" }, corpora: { google_drive: { enabled: true, root_folder_ids: ["root0"], ...(owner.exclude ? { exclude_file_ids: ["text3"] } : {}) } },
    safety: { ocr: { enabled: true }, credential_scanner: { enabled: true } } };
  writeFileSync(manifestPath, JSON.stringify(manifest)); writeFileSync(join(dir, ".brain-admin-key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  const statePath = lock.canonicalSourceIngestStatePath({ manifestPath, sourceName: "drive" }), asked = { files: [], scans: [], sent: [] };
  if (owner.state) writeFileSync(statePath, JSON.stringify(owner.state));
  const saved = { fetch: globalThis.fetch }, print = ["log", "warn", "error", "info"];
  for (const name of print) { saved[name] = console[name]; console[name] = () => {}; }
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), path = u.pathname.split("/");
    if (u.hostname.endsWith("googleapis.com")) {
      if (path.at(-1) === "export") asked.files.push(path.at(-2)); else if (u.searchParams.get("alt") === "media") asked.files.push(path.at(-1));
      return w.google(url, init);
    }
    if (u.pathname.endsWith("/brain/ocr")) return json({ ocr_acknowledged: JSON.parse(init.body).acknowledge_request_ids?.length ?? 0 });
    if (u.pathname.endsWith("/ingest/batch")) { await clock.wait(8000); return json({ results: JSON.parse(init.body).docs.map(doc => { asked.sent.push(doc.source_id);
      return { source_id: doc.source_id, source_type: doc.source_type, status: w.accept(doc), ...(doc.photo_original ? { original_sha256: doc.photo_original.sha256 } : {}) }; }) }); }
    if (/\/(ingest-part-proof|drive-family)$/.test(u.pathname)) return w.args.request(String(url), init);
    throw new Error(`unexpected request ${u.pathname}`);
  };
  const ocr = Object.assign(async () => { throw new Error("no PDF here"); }, { model: "made-up", maxPages: 40,
    photo: async (bytes, type, identity) => { asked.scans.push(identity.sourceItemId); return w.args.ocr.photo(bytes, type, identity); } });
  const has = uids => new Set((uids ?? [...w.stored.keys()].map(id => `drive:${id}`)).filter(uid => w.stored.has(uid.slice(6))));
  try {
    await clock.run(() => brain.cmdIngestRemote(manifest, manifestPath, { from: "drive" }, { driveNow: clock.now, ingestDeadlineAt: clock.now() + minutes * 60_000, getAccessToken: async () => "example",
      resolveBaseUrl: async () => "https://owner.invalid", resolveAdminKey: () => "example", verifyDriveIncrementalWorker: async () => {}, withSourceIngestLock: async (_input, work) => work({ assertOwned() {} }),
      listStoredSourceFamilies: async ({ uids }) => has(uids), listOwnerRemovedFamilies: async () => new Set(), makeOcrCallback: () => ocr, postSourceReceipt: async () => {}, ingestRetrySleep: clock.wait, write() {} }));
    Object.assign(owner, { state: run.loadState(statePath, { strict: true }), stored: [...w.stored], clock: clock.now() + DAY });
  } finally {
    globalThis.fetch = saved.fetch; for (const name of print) console[name] = saved[name];
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  return asked;
}

// ---------------------------------------------------------------- A folder on the computer
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
export async function folderDay({ brain, run }, owner, { added = [] } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "published-folder-"))), folder = join(dir, "files"), manifestPath = join(dir, "brain.manifest.json");
  mkdirSync(folder); owner.added.push(...added);
  const put = (name, bytes) => { writeFileSync(join(folder, name), bytes); utimesSync(join(folder, name), new Date(FIRST), new Date(FIRST)); };
  for (const n of [0, 1]) put(`letter${n}.txt`, `Invented letter number ${n} about a garden fence, paid with ${10 + n} dollars by card. `.repeat(3));
  for (const name of owner.added) put(name, `Invented later letter ${name} about the same garden fence and its gate. `.repeat(3));
  put("table.csv", "Account,Amount\nChecking,12.50\nSavings,99.10\n");
  put("photo1.png", Buffer.concat([PNG, Buffer.from("invented photo 1")]));
  const manifest = { brain: { domain: "fixture.invalid" }, client: { slug: "fixture" }, safety: { ocr: { enabled: true }, credential_scanner: { enabled: true } },
    corpora: { local_folder: { enabled: true, path: folder, source: "documents" } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const asked = { scans: [], sent: [] }, stored = new Set(owner.stored);
  const ocr = Object.assign(async () => { throw new Error("no PDF here"); }, { model: "made-up", maxPages: 40, photo: async bytes => {
    const hash = sha(bytes); asked.scans.push(bytes.toString("latin1").match(/invented (photo \d)/)[1]);
    return { text: "Invented coffee receipt, total 4.50 dollars paid by card on 2 December.", ocr_page_request_ids: [sha(`request ${hash}`)],
      provenance: { text_source: "ocr", text_reliable: false, pages_read: 1, pages_blank: 0, pages_unreadable: 0, pages_total: 1, per_page: [{ page: 1, unreadable_marks: 0 }], original_binary_sha256: hash },
      photo_original: { media_type: "image/png", sha256: hash, content_base64: bytes.toString("base64") } };
  } });
  const saved = { fetch: globalThis.fetch }, print = ["log", "warn", "error", "info"];
  for (const name of print) { saved[name] = console[name]; console[name] = () => {}; }
  globalThis.fetch = async (url, init) => { if (!new URL(url).pathname.endsWith("/brain/ocr")) throw new Error(`unexpected request ${url}`);
    return json({ ocr_acknowledged: JSON.parse(init.body).acknowledge_request_ids?.length ?? 1 }); };
  try {
    await brain.cmdIngestLocal(manifest, manifestPath, { path: folder, source: "documents" }, { ingestNowMs: () => owner.clock, withSourceIngestLock: async (_options, work) => work({ assertOwned() {} }),
      ingestLib: async () => ({ ...run, loadState: () => structuredClone(owner.state), saveState: (_path, next) => { owner.state = structuredClone(next); }, prepare: (file, options) => run.prepare(file, { ...options, ocr }) }),
      resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "invented", postSourceReceipt: async () => ({}), listStoredSourceFamilies: async () => new Set(stored), reportBacklog: async () => {},
      removalPlanRuntime: () => "fixture-runtime", removalPlanRequest: async () => ({ marker: { instance: "fixture", nonce: "fixture", generation: 1, runtime: "fixture" }, targets: [], documents: 0 }),
      sendBatches: async ({ groups, onResult }) => { const items = groups.flat();
        for (const item of items) { const id = item.envelope?.source_id ?? item.stateKey; asked.sent.push(id); stored.add(`documents:${id.split("#part")[0]}`); onResult(item, { status: "created" }); }
        return { created: items.length, updated: 0, unchanged: 0, refused: 0, failed: 0 }; } });
    Object.assign(owner, { stored: [...stored], clock: owner.clock + DAY });
  } finally {
    globalThis.fetch = saved.fetch; for (const name of print) console[name] = saved[name];
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  return asked;
}

const empty = () => ({ version: 1, done: {}, skipped: {} });
export const newOwner = Object.freeze({
  gmail: () => ({ clock: FIRST, marker: 5000, records: [], mails: mails(14), state: empty(), stored: [], parts: [] }),
  drive: (exclude = false) => ({ clock: FIRST, exclude, added: [], feed: [], state: null, stored: [] }),
  folder: () => ({ clock: FIRST, added: [], state: empty(), stored: [] }),
});

/** Written once, with the published program. */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const old = await program(process.argv[2]), keep = owner => structuredClone(owner), states = {};
  const mail = newOwner.gmail();
  await gmailDay(old, mail, { minutes: 5 }); states.gmail_loading = keep(mail);
  for (let n = 0; n < 3; n++) await gmailDay(old, mail); states.gmail_finished = keep(mail);
  for (const [name, exclude] of [["drive", false], ["drive_skip_list", true]]) {
    const drive = newOwner.drive(exclude);
    await driveDay(old, drive, { minutes: 1.7 }); states[`${name}_loading`] = keep(drive);
    for (let n = 0; n < 2; n++) await driveDay(old, drive); states[`${name}_finished`] = keep(drive);
  }
  const folder = newOwner.folder();
  for (let n = 0; n < 2; n++) await folderDay(old, folder); states.folder_finished = keep(folder);
  writeFileSync(STORED, `${JSON.stringify(states)}\n`);
  for (const [name, owner] of Object.entries(states)) console.log(name, Object.keys(owner.state.done).length, "saved", JSON.stringify(owner).length, "bytes");
}
