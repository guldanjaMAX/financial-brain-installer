import { GMAIL_ATTACHMENT_POLICY_VERSION } from '../ingest/email-attachments.mjs';
import { recordUnreadInput, resolveUnreadInput, unreadEntry } from '../ingest/unread-inputs.mjs';
import { GMAIL_QUOTA_EXHAUSTED } from './gmail-quota.mjs';
import { isGmailItemFailure } from './gmail-batch-window.mjs';
import { splitOversized } from '../ingest/envelope-batching.mjs';

const statuses = new Set(['waiting', 'extracted', 'inline_excluded', 'unsupported', 'file_limit', 'message_limit',
  'file_count_limit', 'type_mismatch', 'encrypted', 'scan_only', 'unreadable', 'incomplete', 'credential_withheld', 'text_limit', 'fetch_missing']);

// A run may end inside a message. Reuse its prefix only after current
// readback, with the same policy and MIME order. No message text is saved.
// Reading ends a little before the run does: what was read must also be stored,
// or a message with more files than one run can read never gets on.
const STORE_MS = 10_000;
export function gmailAttachmentBudget(now = Date.now, deadlineAt = Infinity, yielded = () => false) {
  return { expired: () => now() >= deadlineAt - STORE_MS || yielded() };
}

export async function gmailAttachmentPrefix(state, key, { policyFingerprint, readCurrentParts }) {
  const saved = state.gmail_attachment_prefix?.[key];
  if (!saved || saved.policy !== policyFingerprint || !Array.isArray(saved.outcomes)) return null;
  if (!saved.proof) return saved.outcomes.every(x => statuses.has(x.status) && !['waiting','extracted'].includes(x.status)) ? saved : null;
  const current = await readCurrentParts({ proof: saved.proof });
  return current?.parts.length === saved.proof.parts.length ? saved : null;
}

const policyMark = policy => policy?.slice(0, 16);

/** Content-free inventory. Save pending BEFORE delivery and settle it only
 * after the complete message/child set has current database readback. A mail
 * without one stored file has no proof: `settledBy` then marks the policy. */
export function recordGmailAttachments(state, key, attachments, revision, pending, settledBy) {
  const outcomes = attachments.map(part => {
    if (!statuses.has(part.status) || !/^1(?:\.\d+)*$/.test(part.mime_part_path)) {
      throw new Error('Invalid Gmail attachment outcome');
    }
    return { path: part.mime_part_path, status: part.status };
  });
  if (!pending && state.gmail_attachment_prefix) delete state.gmail_attachment_prefix[key];
  state.gmail_attachment_messages ||= {};
  const saved = state.gmail_attachment_messages[key];
  state.gmail_attachment_messages[key] = {
    version: GMAIL_ATTACHMENT_POLICY_VERSION, revision, pending, outcomes,
    ...(saved?.received_ms != null ? { received_ms: saved.received_ms } : {}),
    ...(pending && saved?.tries && [null, revision].includes(saved.revision)
      ? { tries: saved.tries, tried_ms: saved.tried_ms } : {}),
    ...(settledBy ? { policy: policyMark(settledBy) } : {}),
  };
}

/** Whether an earlier run settled this mail's files under the same policy. */
function settledBefore(state, key, policyFingerprint) {
  const record = state.gmail_attachment_messages?.[key], proof = state.gmail_attachment_accepted_parts?.[key];
  if (record?.pending !== false) return false;
  return proof?.parts?.length ? proof.policy_fingerprint === policyFingerprint && proof.revision === record.revision
    : record.policy === policyMark(policyFingerprint);
}

const FILE_TRIES = 5;
const FAILURES_IN_A_ROW = 5;
const HOUR = 60 * 60 * 1000;

/** The mails whose files failed in one run. A bad mail must not stop the files
 * behind it, and it must not be tried for ever. A run charges it with one try
 * only when the same run also stored another mail's file, or when just one or
 * two mails failed: then the mailbox and the Brain did work. Short runs can
 * follow each other within minutes, so tries are at least an hour apart. After
 * five tries its unread files count as unreadable, where the owner can see
 * them. The mail itself stays stored, and a changed mail starts again. */
export function gmailFileFailures(policyFingerprint) {
  const failed = new Set();
  let worked = false, row = 0;
  return {
    /** A mail is through. Only a stored file shows that both ends work. */
    worked: result => {
      if (result.attachments.some(part => part.envelope)) worked = true;
      row = 0;
    },
    hasFailed: key => failed.has(key),
    /** True when so many failed in a row that this is no single bad mail. */
    failed: key => { failed.add(key); return ++row >= FAILURES_IN_A_ROW; },
    /** Returns whether the caller has something to save. */
    charge(state, now) {
      let charged = false;
      if (!worked && failed.size > 2) return charged;
      for (const key of failed) {
        const record = state.gmail_attachment_messages?.[key];
        if (!record?.pending || now - (record.tried_ms ?? -Infinity) < HOUR) continue;
        charged = true;
        const tries = (record.tries || 0) + 1;
        const prefix = state.gmail_attachment_prefix?.[key];
        if (tries < FILE_TRIES) state.gmail_attachment_messages[key] = { ...record, tries, tried_ms: now };
        else {
          const read = prefix?.outcomes.length || 0;
          // A legacy prefix has no inventory for the tail. It still needs
          // one successful message read to identify the outstanding files.
          if (prefix && read === record.outcomes.length) continue;
          // Files that were already stored keep their proof for later checks.
          if (prefix?.proof) (state.gmail_attachment_accepted_parts ||= {})[key] = { ...prefix.proof,
            revision: record.revision, policy_fingerprint: prefix.policy };
          recordGmailAttachments(state, key, record.outcomes.map((part, index) => ({ mime_part_path: part.path,
            status: part.status === 'waiting' || (part.status === 'extracted' && index >= read) ? 'unreadable' : part.status })),
          record.revision, false, prefix?.proof ? null : policyFingerprint);
        }
      }
      failed.clear();
      return charged;
    },
  };
}

// Check before the request, including before offering the last-try reader.
function retryLater(state, key, failures, now) {
  const record = state.gmail_attachment_messages?.[key];
  return record?.pending && (failures.hasFailed?.(key) ||
    (record.tries > 0 && Number.isSafeInteger(record.tried_ms) && now() - record.tried_ms < HOUR));
}

const stops = error => ['requestDeadline', GMAIL_QUOTA_EXHAUSTED].includes(error?.reason);

// On its last try a mail gives up the one file that fails, not all its files.
const triesLeft = (state, key, budget, itemFailure) => (state.gmail_attachment_messages?.[key]?.tries || 0) < FILE_TRIES - 1
  ? budget : { ...budget, giveUp: error => !stops(error) && itemFailure(error) };

export function gmailAttachmentSummary(state) {
  let missing = 0, unsupported = 0, waiting = 0, read = 0, cannot_read = 0;
  const reasons = {};
  const setAside = new Set();
  for (const [key, record] of Object.entries(state.gmail_attachment_messages || {})) {
    if (record?.version !== GMAIL_ATTACHMENT_POLICY_VERSION || !Array.isArray(record.outcomes)) {
      throw new Error('Saved Gmail attachment outcomes are invalid');
    }
    const prefix = state.gmail_attachment_prefix?.[key]?.outcomes || [];
    for (const [index, part] of record.outcomes.entries()) {
      if (!statuses.has(part.status)) throw new Error('Invalid Gmail attachment status');
      if (part.status === 'waiting' || (record.pending && part.status === 'extracted' && index >= prefix.length)) waiting++;
      else if (part.status === 'extracted') read++;
      else { cannot_read++; reasons[part.status] = (reasons[part.status] || 0) + 1; }
    }
    if (record.pending) {
      // Pre-upgrade prefixes do not enumerate their remaining MIME suffix.
      if (prefix.length === record.outcomes.length) waiting++;
      continue;
    }
    const gaps = record.outcomes.filter(part => !['extracted', 'inline_excluded'].includes(part.status));
    const aside = gaps.filter(part => part.status === 'unsupported').length;
    unsupported += aside;
    missing += gaps.length - aside;
    // Keep the private recovery entry. Only a matching, fully settled
    // inventory can explain an old attachment-only omission on a quiet day.
    const entry = unreadEntry(state, key);
    if (aside && aside === gaps.length && entry?.reason === 'attachment' && entry.status === 'review' &&
        entry.revision === record.revision && entry.coverage.attachments === aside) setAside.add(key);
  }
  return { missing, unsupported, waiting, read, cannot_read, reasons, setAside };
}

export const gmailAttachmentMissing = state => gmailAttachmentSummary(state).missing;

const NOT_READ = [
  ['with nothing to read, like a logo or a mail report', 'inline_excluded'],
  ['of a type your Brain does not read', 'unsupported'],
  ['too big', 'file_limit', 'message_limit', 'file_count_limit', 'text_limit'],
  ['locked with a password', 'encrypted'],
  ['scanned without readable text', 'scan_only'],
  ['could not be opened', 'type_mismatch', 'unreadable', 'incomplete', 'fetch_missing'],
  ['held back for safety', 'credential_withheld'],
];

/** The same counts in the owner's words. The help note keeps the short codes. */
export function gmailAttachmentOwnerLine({ read, waiting, cannot_read, reasons }, older = false) {
  const number = value => value.toLocaleString('en-US');
  const groups = NOT_READ.map(([words, ...codes]) => [codes.reduce((sum, code) => sum + (reasons[code] || 0), 0), words])
    .filter(([count]) => count).map(([count, words]) => `${number(count)} ${words}`);
  return `Gmail attachments: ${number(read)} read, ${number(waiting)} waiting.` +
    (older ? ' Older ones are still loading.' : '') +
    (cannot_read ? ` Not read: ${number(cannot_read)} (${groups.join('; ')}).` : '');
}

/** Every save writes the whole state file, and a large mailbox makes that file
 * large: the saves for one old mail then take longer than reading its files.
 * Let them take about a tenth of the time. A stop repeats the reading since the
 * last save, and the exact readback keeps a stored file from being sent again.
 * A small file is still saved after every mail. */
async function withPacedSaves(options, pass) {
  const { save, now = Date.now } = options;
  let next = -Infinity, owed = false;
  const write = () => {
    const started = now();
    save();
    owed = false;
    next = now() + 9 * (now() - started);
  };
  try { return await pass({ ...options, save: () => { owed = true; if (now() >= next) write(); } }); }
  finally { if (owed) write(); }
}

function childEnvelopes(key, result) {
  const id = result.envelope?.source_id;
  if (typeof id !== 'string' || key !== `${result.envelope.source_type}:${id}`) {
    throw new Error('Gmail attachment parent identity is unavailable');
  }
  if (!Array.isArray(result.attachments)) throw new Error('Gmail attachment inventory is unavailable');
  return result.attachments.flatMap(part => part.envelope ? splitOversized(part.envelope) : []);
}

/** Send only what current readback does not show, then confirm every part. */
async function storeChildren(envelopes, { readCurrentParts, deliver }) {
  const current = await readCurrentParts({ envelopes });
  const confirmed = new Set(current?.parts.map(part => part.source_id) || []);
  const pending = envelopes.filter(envelope => !confirmed.has(envelope.source_id));
  if (pending.length) await deliver(pending);
  const fresh = await readCurrentParts({ envelopes });
  if (fresh?.parts.length !== envelopes.length) throw new Error('Gmail attachment storage is not confirmed');
  return fresh;
}

/** A missing child must never invalidate an accepted body. Audit the child
 * proof independently, including historical and refused parents. */
async function confirmChildren(proof, { readCurrentParts, policyFingerprint }) {
  if (!/^[a-f0-9]{64}$/.test(policyFingerprint || '')) throw new Error('Gmail attachment proof policy is unavailable');
  const complete = await readCurrentParts({ proof });
  if (complete?.parts.length !== proof.parts.length) throw new Error('Gmail attachment family storage is not confirmed');
  return complete;
}

function finishGmailAttachments(state, key, result, complete, policyFingerprint) {
  if (complete) (state.gmail_attachment_accepted_parts ||= {})[key] = { ...complete, revision: result.version,
    policy_fingerprint: policyFingerprint };
  // A successful backfill can retire an older names-only receipt only
  // after confirming every child. It cannot clear missing body evidence.
  const previous = unreadEntry(state, key);
  if (!previous || previous.reason === 'attachment') {
    if (result.unread?.reason === 'attachment') recordUnreadInput(state, key, result.version, result);
    else if (result.attachments.length && result.attachments.every(part =>
      ['extracted', 'inline_excluded'].includes(part.status))) resolveUnreadInput(state, key);
  }
  recordGmailAttachments(state, key, result.attachments, result.version, false, complete ? null : policyFingerprint);
}

/** Settle already-scanned MIME children independently of their parent body.
 * The body credential decision remains intact; one unsafe body or filename
 * cannot silently discard readable siblings. A failed child leaves pending
 * inventory and the exact current-database proof makes replay idempotent. */
async function settleGmailAttachments({ state, key, result, readCurrentParts, deliver, save,
  assertOwned = () => {}, policyFingerprint }) {
  const envelopes = childEnvelopes(key, result);
  const previousParts = state.gmail_attachment_messages?.[key]?.outcomes || [];
  const pending = result.pendingAttachmentPaths?.map(mime_part_path => ({ mime_part_path, status: 'waiting' }));
  recordGmailAttachments(state, key, pending ? [...result.attachments, ...pending] : result.attachments, result.version, true);
  const inventory = state.gmail_attachment_messages[key];
  if (result.attachmentsPending && !pending) {
    inventory.outcomes.push(...previousParts.slice(result.attachments.length));
  }
  assertOwned(); save();
  let proof = result.attachmentProof;
  if (envelopes.length) {
    const fresh = await storeChildren(envelopes, { readCurrentParts, deliver });
    proof = proof ? { ...fresh, parts: [...proof.parts, ...fresh.parts] } : fresh;
  }
  if (result.attachmentsPending) {
    state.gmail_attachment_prefix ||= {};
    state.gmail_attachment_prefix[key] = { policy: policyFingerprint, revision: result.version,
      proof, outcomes: inventory.outcomes.slice(0, result.attachments.length) };
    assertOwned(); save();
    return;
  }
  const complete = proof ? await confirmChildren(proof, { readCurrentParts, policyFingerprint }) : null;
  finishGmailAttachments(state, key, result, complete, policyFingerprint);
  assertOwned(); save();
}

const GROUP_MAILS = 8;
const GROUP_READS = 4;
const GROUP_MS = 45_000;

/** The files of the next few mails together. Each request to the Brain and each
 * wait for Google then serves up to eight mails instead of one. No check is
 * left out: removed mail, exact readback before the write, after it, and the
 * final audit. Until the caller saves, all these mails are still owed.
 *
 * Only mail without a history is taken. The group ends in front of the first
 * mail that is anything but plain: the single path knows how to wait and count
 * tries. When the group's time is over inside a mail, the files read so far are
 * stored and the single path reads the rest. `settled` counts mails from the
 * front of `ids`; `alone` says how many after them go through one by one. A
 * failure that is thrown belongs to the first mail. `drop` handles mail that
 * has no place in this pass. */
async function settleTogether(ids, { state, sourceName, policyFingerprint, now, deadlineAt, budget, read, readCurrentParts,
  deliver, ownersRemoved, save, assertOwned = () => {}, itemFailure, failures, outside = () => false, drop }) {
  if (!ownersRemoved) return { settled: 0, alone: 1 };
  const keyOf = id => sourceName + ':' + id;
  let plain = ids.slice(0, GROUP_MAILS);
  const known = plain.findIndex(id => {
    const record = state.gmail_attachment_messages?.[keyOf(id)];
    return state.gmail_attachment_prefix?.[keyOf(id)] || (record && (!record.pending || record.tries || failures.hasFailed?.(keyOf(id))));
  });
  if (known >= 0) plain = plain.slice(0, known);
  const until = Math.min(now() + GROUP_MS, deadlineAt - STORE_MS);
  if (plain.length < 2 || until - now() < STORE_MS) return { settled: 0, alone: 1 };
  const gone = await ownersRemoved(plain);
  const together = { expired: () => budget.expired?.() || now() >= until };
  const answers = new Map(), toRead = plain.filter(id => !gone.has(id));
  const readNext = async () => {
    const id = toRead.shift();
    try { answers.set(id, { result: await read(id, together, null) }); }
    catch (error) { toRead.length = 0; answers.set(id, { error }); }
  };
  // One request first. A mailbox that does not answer is asked only once, and
  // a run that must end or give way asks for no further mail.
  if (toRead.length) await readNext();
  await Promise.all(Array.from({ length: GROUP_READS }, async () => { while (toRead.length && !together.expired()) await readNext(); }));
  assertOwned();
  const mails = [];
  let half = null;
  for (const id of plain) {
    const { result, error } = answers.get(id) ?? {};
    if (gone.has(id) || result?.source_deleted || result?.policy_skip) { mails.push({ id }); continue; }
    if (error && (!mails.length || stops(error) || !itemFailure(error))) throw error;
    if (!result?.envelope || result.skip) break;
    try {
      if (outside(result)) { mails.push({ id }); continue; }
      if (result.attachmentsPending) {
        if (result.attachments.length) half = { key: keyOf(id), result };
        break;
      }
      mails.push({ id, result, envelopes: childEnvelopes(keyOf(id), result) });
    } catch { break; }
  }
  const envelopes = mails.flatMap(mail => mail.envelopes ?? []);
  let complete = null;
  if (envelopes.length) {
    const brain = { readCurrentParts, deliver, policyFingerprint };
    try { complete = await confirmChildren(await storeChildren(envelopes, brain), brain); }
    catch (error) {
      if (stops(error) || !itemFailure(error)) throw error;
      return { settled: 0, alone: mails.length };
    }
  }
  assertOwned();
  for (const mail of mails) {
    if (!mail.result) { drop(mail.id); continue; }
    const own = new Set(mail.envelopes.map(envelope => envelope.source_id));
    finishGmailAttachments(state, keyOf(mail.id), mail.result,
      own.size ? { ...complete, parts: complete.parts.filter(part => own.has(part.source_id)) } : null, policyFingerprint);
    failures.worked(mail.result);
  }
  if (half) {
    try {
      await settleGmailAttachments({ state, ...half, readCurrentParts, deliver, save, assertOwned, policyFingerprint });
      failures.worked(half.result);
    } catch (error) {
      // The mail is still owed, and the single path meets the same trouble.
      if (!stops(error) && !itemFailure(error)) throw error;
    }
  }
  return { settled: mails.length, alone: 0 };
}

const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value);
const validToken = value => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 8192);
function validateCheckpoint(value) {
  if (!value || value.version !== GMAIL_ATTACHMENT_POLICY_VERSION ||
      !Number.isSafeInteger(value.lower_ms) || !Number.isSafeInteger(value.upper_ms) || value.lower_ms > value.upper_ms ||
      typeof value.policy !== 'string' || !/^[a-f0-9]{64}$/.test(value.policy) || typeof value.query !== 'string' ||
      typeof value.complete !== 'boolean' || typeof value.page_loaded !== 'boolean' ||
      !validToken(value.page_token) || !validToken(value.next_page_token) ||
      !Array.isArray(value.remaining_ids) || value.remaining_ids.length > 500 ||
      !value.remaining_ids.every(validId) || new Set(value.remaining_ids).size !== value.remaining_ids.length ||
      !Number.isSafeInteger(value.pages) || value.pages < 0 ||
      !Number.isSafeInteger(value.excluded) || value.excluded < 0) {
    throw new Error('Saved Gmail attachment backfill is invalid; no cursor was changed');
  }
  return value;
}

/** A distinct, fixed-bound pass. It never changes done, history_id, the body
 * window or the body policy. Its queue contains provider ids only. A saved
 * child inventory and exact current readback must precede queue advancement. */
export const runGmailAttachmentBackfill = options => withPacedSaves(options, backfillPages);

async function backfillPages(options) {
  const { now = Date.now, deadlineAt = Infinity, maxMessages = Infinity, yielded = () => false } = options;
  const failures = options.failures ?? gmailFileFailures();
  let processed = 0, startedOver = -1;
  // A run starts its list over again only after it got on since the last time.
  const mayStartOver = () => startedOver !== processed && (startedOver = processed, true);
  // A safety bound for one invocation must not cap the lifetime of a mailbox.
  for (let pages = 0; pages < 2000; pages++) {
    if (yielded()) break;
    const page = await attachmentPage({ ...options, failures, mayStartOver, maxMessages:maxMessages - processed });
    processed += page.processed;
    if (page.complete || processed >= maxMessages || now() >= deadlineAt ||
        options.state.gmail_attachment_backfill.page_loaded || !page.advanced) return {complete:page.complete,processed};
  }
  return {complete:false,processed};
}

async function attachmentPage({ state, sourceName, policyFingerprint, query, since = null,
  now = Date.now, deadlineAt = Infinity, maxMessages = Infinity, budget = gmailAttachmentBudget(), list, read, deliver, readCurrentParts,
  isOwnerRemoved, ownersRemoved, save, assertOwned = () => {}, failures, refused = () => false, mayStartOver, itemFailure = isGmailItemFailure }) {
  if (maxMessages !== Infinity && (!Number.isSafeInteger(maxMessages) || maxMessages < 1)) throw new TypeError('Invalid attachment backfill bound');
  let checkpoint = state.gmail_attachment_backfill;
  if (checkpoint !== undefined) validateCheckpoint(checkpoint);
  // A completed or partial legacy 90-day pass proves nothing about the
  // remainder. Re-enumerate once, retaining exact child proofs and IDs.
  if (!checkpoint || checkpoint.policy !== policyFingerprint || checkpoint.scope !== 'corpus') {
    const upper = now();
    const floor = since ? Date.parse(`${since}T00:00:00.000Z`) : 0;
    if (!Number.isSafeInteger(upper) || !Number.isFinite(floor)) throw new Error('Invalid attachment backfill clock or date floor');
    const lower = Math.min(upper, floor);
    checkpoint = { version: GMAIL_ATTACHMENT_POLICY_VERSION, policy: policyFingerprint,
      scope:'corpus', lower_ms: lower, upper_ms: upper,
      query: `${query} has:attachment before:${Math.ceil(upper / 1000)}`,
      page_token: null, next_page_token: null, page_loaded: false, remaining_ids: [], complete: false, pages: 0, excluded: 0 };
    state.gmail_attachment_backfill = checkpoint;
    assertOwned(); save();
  }
  if (checkpoint.complete) return { complete: true, processed: 0 };
  if (now() >= deadlineAt) return { complete: false, processed: 0 };
  if (!checkpoint.page_loaded) {
    let page;
    try { page = await list({ query: checkpoint.query, pageToken: checkpoint.page_token }); }
    catch (error) {
      if (checkpoint.page_token === null || !refused(error)) throw error;
      if (!mayStartOver()) return { complete: false, processed: 0 };
      // Google no longer accepts the saved mark. The bounds are frozen, so the
      // same list from its start shows the same mail. Drop the mark only after
      // that start has answered, then pass what this pass has settled.
      page = await list({ query: checkpoint.query, pageToken: null });
      if (page) Object.assign(checkpoint, { page_token: null, started_over: true, excluded: 0 });
    }
    if (!page) return { complete: false, processed: 0 };
    if (!Array.isArray(page.ids) || page.ids.length > 500 || !page.ids.every(validId) ||
        new Set(page.ids).size !== page.ids.length || !validToken(page.nextPageToken) ||
        (page.nextPageToken !== null && page.nextPageToken === checkpoint.page_token)) {
      throw new Error('Invalid Gmail attachment backfill page');
    }
    checkpoint.remaining_ids = [...page.ids];
    checkpoint.next_page_token = page.nextPageToken;
    checkpoint.page_loaded = true;
    checkpoint.pages++;
    assertOwned(); save();
  }
  let processed = 0, stop = false, alone = 0;
  const outside = result => {
    const received = Date.parse(result.envelope?.occurred_at || '');
    if (!Number.isFinite(received)) throw new Error('Gmail attachment backfill needs a verified received date');
    return received < checkpoint.lower_ms || received >= checkpoint.upper_ms;
  };
  // New mail can have delivered a whole page before the historical walk
  // reaches it. Share the removal check and exact proof for a bounded prefix.
  // On any discrepancy let the ordinary single-message path repair the gap.
  const verifySaved = async ids => {
    if (!ownersRemoved || ids.length < 2) return 0;
    const group = [];
    let geometry, count = 0;
    for (const id of ids) {
      const key = sourceName + ':' + id;
      const proof = state.gmail_attachment_accepted_parts?.[key];
      if (!proof?.parts?.length || !proof.geometry || !settledBefore(state, key, policyFingerprint) ||
          count + proof.parts.length > 50 || (geometry &&
          (proof.geometry.size !== geometry.size || proof.geometry.overlap !== geometry.overlap))) break;
      geometry = proof.geometry;
      count += proof.parts.length;
      group.push({ id, parts: proof.parts });
    }
    if (group.length < 2) return 0;
    const gone = await ownersRemoved(group.map(item => item.id));
    const parts = group.flatMap(item => gone.has(item.id) ? [] : item.parts);
    if (parts.length) {
      if (new Set(parts.map(part => part.source_id)).size !== parts.length) return 0;
      const current = await readCurrentParts({ proof: { geometry, parts } });
      if (current?.parts.length !== parts.length) return 0;
    }
    checkpoint.excluded += group.filter(item => gone.has(item.id)).length;
    return group.length;
  };
  const readFiles = async (id, key) => {
    const inventory = state.gmail_attachment_messages?.[key];
    const proof = state.gmail_attachment_accepted_parts?.[key];
    if (await isOwnerRemoved(id)) { checkpoint.excluded++; return true; }
    // Already settled by the independent new-mail queue. Its body and
    // individual attachment payloads need no second provider download.
    if (inventory?.pending === false && proof?.policy_fingerprint === policyFingerprint &&
        proof.revision === inventory.revision && proof.parts?.length &&
        (await readCurrentParts({proof}))?.parts?.length === proof.parts.length) return true;
    const result = await read(id, triesLeft(state, key, budget, itemFailure),
      await gmailAttachmentPrefix(state, key, { policyFingerprint, readCurrentParts }));
    if (!result) return false;
    if (result.skip) {
      if (result.source_deleted || result.policy_skip) { checkpoint.excluded++; return true; }
      // A deterministic unreadable raw message is a durable missing-file
      // outcome. Every other unread message stays work for a later run.
      if (!result.unreadable_content || result.cursor_blocking) throw new Error('Gmail attachment message remains unread');
      (state.gmail_attachment_messages ||= {})[key] = {
        version: GMAIL_ATTACHMENT_POLICY_VERSION, revision: null, pending: false,
        outcomes: [{ path: '1', status: 'unreadable' }], policy: policyMark(policyFingerprint),
      };
      return true;
    }
    if (outside(result)) { checkpoint.excluded++; return true; }
    await settleGmailAttachments({ state, key, result, readCurrentParts, deliver, save, assertOwned, policyFingerprint });
    failures.worked(result);
    return !result.attachmentsPending;
  };
  while (checkpoint.remaining_ids.length && !stop && processed < maxMessages && !budget.expired?.() && now() < deadlineAt) {
    assertOwned();
    const id = checkpoint.remaining_ids[0], key = `${sourceName}:${id}`;
    // The independent waiting receipt owns this retry, including after a
    // restart. Other messages on the same page can still make progress.
    if (retryLater(state, key, failures, now)) {
      checkpoint.remaining_ids.shift();
      processed++;
      continue;
    }
    if (checkpoint.started_over && settledBefore(state, key, policyFingerprint)) {
      // This list began again at its start. Pass what was settled before that
      // without a request, also files that cannot be read: a mark may be
      // refused every day, and each run still has to get behind them.
      checkpoint.remaining_ids.shift();
      continue;
    }
    try {
      if (alone) alone--;
      else {
        const candidates = checkpoint.remaining_ids.slice(0, Math.min(GROUP_MAILS, maxMessages - processed));
        let verified = 0;
        try { verified = await verifySaved(candidates); }
        catch (error) {
          if (stops(error) || !itemFailure(error)) throw error;
          // A failed group query is not evidence against the first message.
        }
        if (verified) {
          assertOwned();
          checkpoint.remaining_ids.splice(0, verified);
          processed += verified;
          save();
          continue;
        }
        if (budget.expired?.()) break;
        const group = await settleTogether(candidates, {
          state, sourceName, policyFingerprint, now, deadlineAt, budget, read, readCurrentParts, deliver,
          ownersRemoved, save, assertOwned, itemFailure, failures, outside, drop: () => { checkpoint.excluded++; } });
        if (group.settled) {
          checkpoint.remaining_ids.splice(0, group.settled);
          processed += group.settled;
          assertOwned(); save();
          continue;
        }
        alone = Math.max(0, group.alone - 1);
        if (budget.expired?.()) break;
      }
      if (!await readFiles(id, key)) break;
    } catch (error) {
      assertOwned();
      if (stops(error) || !itemFailure(error)) throw error;
      // One bad mail must not hold back every older file. Its files become
      // waiting work, which each later run tries again and counts.
      if (!state.gmail_attachment_messages?.[key]?.pending) (state.gmail_attachment_messages ||= {})[key] = {
        version: GMAIL_ATTACHMENT_POLICY_VERSION, revision: null, pending: true, outcomes: [{ path: '1', status: 'waiting' }],
      };
      stop = failures.failed(key);
    }
    // A crash before this save may replay reads, but current exact proof
    // prevents successful child writes from being replayed.
    checkpoint.remaining_ids.shift();
    processed++;
    assertOwned(); save();
  }
  if (checkpoint.remaining_ids.length) { assertOwned(); save(); }
  else {
    checkpoint.complete = checkpoint.next_page_token === null;
    checkpoint.page_token = checkpoint.next_page_token;
    checkpoint.next_page_token = null;
    checkpoint.page_loaded = false;
    assertOwned(); save();
  }
  return { complete: checkpoint.complete, processed, advanced:!stop };
}

// This index is a bounded projection of the existing outcome receipts. The
// first omitted position is durable too. Rebuild it from receipts on restart
// so a crash between child readback and refill cannot lose an obligation.
const QUEUE_LIMIT = 512;
function indexMessage(state, sourceName, id, record) {
  const queue = state.gmail_attachment_queue ||= [];
  const lookup = entry => state.gmail_attachment_messages[sourceName + ':' + entry.id]?.received_ms || 0;
  const newer = queue.findIndex(entry => lookup(entry) < (record.received_ms || 0));
  const offset = newer < 0 ? queue.length : newer;
  const skip = state.gmail_attachment_prefix?.[sourceName + ':' + id]?.outcomes?.length || 0;
  const remaining = record.outcomes.slice(skip);
  const waiting = remaining.filter(part => part.status === 'waiting');
  const entries = (waiting.length ? waiting : remaining).slice(0, QUEUE_LIMIT + 1).map(x => ({ id, part:x.path }));
  // An old prefix did not store the unparsed suffix. Re-inventory its parent.
  if (!entries.length) entries.push({id, part:'1'});
  queue.splice(offset, 0, ...entries);
  if (queue.length > QUEUE_LIMIT) {
    const next = queue[QUEUE_LIMIT];
    if (!state.gmail_attachment_next || lookup(next) >= lookup(state.gmail_attachment_next)) state.gmail_attachment_next = next;
    queue.length = QUEUE_LIMIT;
  }
}

function refill(state, sourceName, attempted, onlyIds) {
  state.gmail_attachment_queue = [];
  delete state.gmail_attachment_next;
  for (const [key, record] of Object.entries(state.gmail_attachment_messages || {})) {
    if (!record.pending || !key.startsWith(sourceName + ':')) continue;
    const id = key.slice(sourceName.length + 1);
    if (attempted?.has(id) || (onlyIds && !onlyIds.has(id))) continue;
    if (validId(id)) indexMessage(state, sourceName, id, record);
  }
}

// The body has its own durable acceptance. Never lend the attachment walk
// authority to advance or pause that cursor, including on a quota timeout.
export function deferGmailChildren(state, key, result) {
  const saved = state.gmail_attachment_messages?.[key];
  if (saved?.revision === result.version) return;
  // Do not create a second mailbox-sized index of messages without files.
  if (!saved && !result.attachments.length && !result.attachmentsPending) return;
  const inventory = result.attachments.map(part => ({
    mime_part_path:part.mime_part_path, status:part.envelope ? 'waiting' : part.status,
  }));
  recordGmailAttachments(state, key, inventory, result.version,
    inventory.some(part => part.status === 'waiting') || !!result.attachmentsPending);
  const record = state.gmail_attachment_messages[key];
  if (record.pending) {
    const id = result.envelope.source_id;
    const received = Date.parse(result.envelope.occurred_at);
    if (Number.isFinite(received)) record.received_ms = received;
    if (saved?.pending) state.gmail_attachment_queue = (state.gmail_attachment_queue || []).filter(entry => entry.id !== id);
    indexMessage(state, key.slice(0, -id.length - 1), id, record);
  }
}

export const runWaitingGmailAttachments = options => withPacedSaves(options, waitingFiles);

async function waitingFiles(options) {
  const { state, sourceName, read, budget, now, deadlineAt, isOwnerRemoved, save, assertOwned,
    failures = gmailFileFailures(), itemFailure = isGmailItemFailure } = options;
  if (!state.gmail_attachment_messages) return;
  refill(state, sourceName);
  const attempted = new Set();
  let paused = false, cutoff = false;
  const forget = id => {
    delete state.gmail_attachment_messages[sourceName + ':' + id];
    if (state.gmail_attachment_prefix) delete state.gmail_attachment_prefix[sourceName + ':' + id];
  };
  do {
    // Page past attempted items in memory. Checkpoints always retain the
    // unfiltered queue and its overflow pointer, even if an item throws.
    let view = state;
    if (options.onlyIds || attempted.size) {
      view = { gmail_attachment_messages:state.gmail_attachment_messages,
        gmail_attachment_prefix:state.gmail_attachment_prefix };
      refill(view, sourceName, attempted, options.onlyIds);
    }
    const queue = [...new Set(view.gmail_attachment_queue.map(entry => entry.id))]
      .filter(id => !options.justInvalidated.has(sourceName + ':' + id) && !attempted.has(id));
    const before = attempted.size;
    let alone = 0;
    while (queue.length) {
      if (now() >= deadlineAt || budget.expired?.() || options.yielded()) break;
      const id = queue[0], key = sourceName + ':' + id;
      assertOwned();
      if (retryLater(state, key, failures, now)) {
        queue.shift();
        attempted.add(id);
        continue;
      }
      try {
        if (alone) alone--;
        else {
          const group = await settleTogether(queue, { ...options, failures, itemFailure, drop: forget });
          if (group.settled) {
            for (const done of queue.splice(0, group.settled)) attempted.add(done);
            assertOwned(); save();
            continue;
          }
          alone = Math.max(0, group.alone - 1);
          if (budget.expired?.()) break;
        }
        queue.shift();
        attempted.add(id);
        const removed = await isOwnerRemoved(id);
        const result = removed ? null : await read(id, triesLeft(state, key, budget, itemFailure),
          await gmailAttachmentPrefix(state, key, options));
        if (removed || result?.source_deleted || result?.policy_skip) {
          forget(id);
          assertOwned(); save();
        } else if (result?.envelope) {
          await settleGmailAttachments({ ...options, key, result });
          failures.worked(result);
        } else if (result && failures.failed(key)) { paused = true; break; }
      } catch (error) {
        if (!attempted.has(id)) { queue.shift(); attempted.add(id); }
        // Keep the exact work for replay. A broken lock or checkpoint is fatal
        // even after the mail itself has committed.
        assertOwned();
        if (error?.ingestStateWriteFailed || String(error?.code).startsWith('source_ingest_lock_')) throw error;
        // The local time slice is independent of the quota shared by Gmail.
        if (error?.reason === 'requestDeadline') { cutoff = true; break; }
        if (error?.reason === GMAIL_QUOTA_EXHAUSTED ||
            error?.needsReauth || error?.retryable) { paused = true; break; }
        if (!itemFailure(error) || failures.failed(key)) { paused = true; break; }
      }
    }
    if (attempted.size === before) break;
    refill(state, sourceName);
    assertOwned(); save();
  } while (!paused && !cutoff && state.gmail_attachment_queue.length && !options.yielded() && !budget.expired?.() && now() < deadlineAt);
  return {paused};
}
