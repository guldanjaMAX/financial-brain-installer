import { GMAIL_ATTACHMENT_POLICY_VERSION, EMAIL_ATTACHMENT_LIMITS } from '../ingest/email-attachments.mjs';
import { recordUnreadInput, resolveUnreadInput, unreadEntry } from '../ingest/unread-inputs.mjs';
import { splitOversized } from '../ingest/envelope-batching.mjs';

const statuses = new Set(['extracted', 'inline_excluded', 'unsupported', 'file_limit', 'message_limit',
  'file_count_limit', 'type_mismatch', 'encrypted', 'scan_only', 'unreadable', 'incomplete', 'credential_withheld', 'text_limit', 'fetch_missing']);

// A run may end inside a message. Reuse its prefix only after current
// readback, with the same policy and MIME order. No message text is saved.
export function gmailAttachmentBudget() {
  return { left: EMAIL_ATTACHMENT_LIMITS.files };
}

export async function gmailAttachmentPrefix(state, key, { policyFingerprint, readCurrentParts }) {
  const saved = state.gmail_attachment_prefix?.[key];
  if (!saved || saved.policy !== policyFingerprint || !Array.isArray(saved.outcomes)) return null;
  if (!saved.proof) return saved.outcomes.every(x => x.status === 'inline_excluded') ? saved : null;
  const current = await readCurrentParts({ proof: saved.proof });
  return current?.parts.length === saved.proof.parts.length ? saved : null;
}

/** Content-free inventory. Save pending BEFORE delivery and settle it only
 * after the complete message/child set has current database readback. */
export function recordGmailAttachments(state, key, attachments, revision, pending) {
  const outcomes = attachments.map(part => {
    if (!statuses.has(part.status) || !/^1(?:\.\d+)*$/.test(part.mime_part_path)) {
      throw new Error('Invalid Gmail attachment outcome');
    }
    return { path: part.mime_part_path, status: part.status };
  });
  if (!pending && state.gmail_attachment_prefix) delete state.gmail_attachment_prefix[key];
  state.gmail_attachment_messages ||= {};
  state.gmail_attachment_messages[key] = {
    version: GMAIL_ATTACHMENT_POLICY_VERSION, revision, pending, outcomes,
  };
}

export function gmailAttachmentSummary(state) {
  let missing = 0, unsupported = 0;
  const setAside = new Set();
  for (const [key, record] of Object.entries(state.gmail_attachment_messages || {})) {
    if (record?.version !== GMAIL_ATTACHMENT_POLICY_VERSION || !Array.isArray(record.outcomes)) {
      throw new Error('Saved Gmail attachment outcomes are invalid');
    }
    if (record.pending) {
      // A saved MIME prefix is bounded work in progress, not a failed read.
      if (!state.gmail_attachment_prefix?.[key]) missing++;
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
  return { missing, unsupported, setAside };
}

export const gmailAttachmentMissing = state => gmailAttachmentSummary(state).missing;

/** Settle already-scanned MIME children independently of their parent body.
 * The body credential decision remains intact; one unsafe body or filename
 * cannot silently discard readable siblings. A failed child leaves pending
 * inventory and the exact current-database proof makes replay idempotent. */
export async function settleGmailAttachments({ state, key, result, readCurrentParts, deliver, save,
  assertOwned = () => {}, policyFingerprint }) {
  const id = result.envelope?.source_id;
  if (typeof id !== 'string' || key !== `${result.envelope.source_type}:${id}`) {
    throw new Error('Gmail attachment parent identity is unavailable');
  }
  if (!Array.isArray(result.attachments)) throw new Error('Gmail attachment inventory is unavailable');
  recordGmailAttachments(state, key, result.attachments, result.version, true);
  assertOwned(); save();
  const envelopes = result.attachments.flatMap(part => part.envelope ? splitOversized(part.envelope) : []);
  let proof = result.attachmentProof;
  if (envelopes.length) {
    const current = await readCurrentParts({ envelopes });
    const confirmed = new Set(current?.parts.map(part => part.source_id) || []);
    const pending = envelopes.filter(envelope => !confirmed.has(envelope.source_id));
    if (pending.length) await deliver(pending);
    const fresh = await readCurrentParts({ envelopes });
    if (fresh?.parts.length !== envelopes.length) throw new Error('Gmail attachment storage is not confirmed');
    proof = proof ? { ...fresh, parts: [...proof.parts, ...fresh.parts] } : fresh;
  }
  if (result.attachmentsPending) {
    state.gmail_attachment_prefix ||= {};
    state.gmail_attachment_prefix[key] = { policy: policyFingerprint, revision: result.version,
      proof, outcomes: state.gmail_attachment_messages[key].outcomes };
    assertOwned(); save();
    return;
  }
  if (proof) {
    // Extend an existing accepted body proof without rewriting its
    // revision or cursor. Recovery then audits children behind older
    // history positions through the same current-database mechanism.
    const saved = state.gmail_accepted_parts?.[key];
    if (saved) {
      const combined = { ...saved, ...proof, parts: [
        ...saved.parts.filter(part => !part.source_id.startsWith(`${id}#mime`)), ...proof.parts,
      ] };
      const complete = await readCurrentParts({ proof: combined });
      if (complete?.parts.length !== combined.parts.length) throw new Error('Gmail attachment family storage is not confirmed');
      state.gmail_accepted_parts[key] = { ...combined, ...complete };
      if (state.gmail_attachment_accepted_parts) delete state.gmail_attachment_accepted_parts[key];
    } else {
      if (!/^[a-f0-9]{64}$/.test(policyFingerprint || '')) throw new Error('Gmail attachment proof policy is unavailable');
      // Historical-only delivery and a credential-refused body still need
      // durable restore evidence. Keep their receipts separate from body
      // acceptance; neither done nor the normal body cursor is advanced.
      state.gmail_attachment_accepted_parts ||= {};
      state.gmail_attachment_accepted_parts[key] = { ...proof, revision: result.version,
        policy_fingerprint: policyFingerprint };
    }
  }
  // A successful backfill can retire an older names-only receipt only
  // after confirming every child. It cannot clear missing body evidence.
  const previous = unreadEntry(state, key);
  if (!previous || previous.reason === 'attachment') {
    if (result.unread?.reason === 'attachment') recordUnreadInput(state, key, result.version, result);
    else if (result.attachments.length && result.attachments.every(part =>
      ['extracted', 'inline_excluded'].includes(part.status))) resolveUnreadInput(state, key);
  }
  recordGmailAttachments(state, key, result.attachments, result.version, false);
  assertOwned(); save();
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
      !Number.isSafeInteger(value.pages) || value.pages < 0 || value.pages > 2000 ||
      !Number.isSafeInteger(value.excluded) || value.excluded < 0) {
    throw new Error('Saved Gmail attachment backfill is invalid; no cursor was changed');
  }
  return value;
}

/** A distinct, fixed-bound pass. It never changes done, history_id, the body
 * window or the body policy. Its queue contains provider ids only. A saved
 * child inventory and exact current readback must precede queue advancement. */
export async function runGmailAttachmentBackfill({ state, sourceName, policyFingerprint, query, since = null,
  now = Date.now, deadlineAt = Infinity, maxMessages = 10, budget = gmailAttachmentBudget(), list, read, deliver, readCurrentParts,
  isOwnerRemoved, save, assertOwned = () => {} }) {
  if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 100) throw new TypeError('Invalid attachment backfill bound');
  let checkpoint = state.gmail_attachment_backfill;
  if (checkpoint !== undefined) validateCheckpoint(checkpoint);
  if (!checkpoint || checkpoint.policy !== policyFingerprint) {
    const upper = now();
    const floor = since ? Date.parse(`${since}T00:00:00.000Z`) : 0;
    if (!Number.isSafeInteger(upper) || !Number.isFinite(floor)) throw new Error('Invalid attachment backfill clock or date floor');
    const lower = Math.min(upper, Math.max(upper - 90 * 86400000, floor));
    checkpoint = { version: GMAIL_ATTACHMENT_POLICY_VERSION, policy: policyFingerprint,
      lower_ms: lower, upper_ms: upper,
      query: `${query} has:attachment after:${Math.floor(lower / 1000) - 1} before:${Math.ceil(upper / 1000)}`,
      page_token: null, next_page_token: null, page_loaded: false, remaining_ids: [], complete: false, pages: 0, excluded: 0 };
    state.gmail_attachment_backfill = checkpoint;
    assertOwned(); save();
  }
  if (checkpoint.complete) return { complete: true, processed: 0 };
  if (now() >= deadlineAt) return { complete: false, processed: 0 };
  if (!checkpoint.page_loaded) {
    if (checkpoint.pages >= 2000) throw new Error('Gmail attachment backfill page limit reached');
    const page = await list({ query: checkpoint.query, pageToken: checkpoint.page_token });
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
  let processed = 0;
  while (checkpoint.remaining_ids.length && processed < maxMessages && budget.left > 0 && now() < deadlineAt) {
    assertOwned();
    const id = checkpoint.remaining_ids[0], key = `${sourceName}:${id}`;
    if (await isOwnerRemoved(id)) checkpoint.excluded++;
    else {
      const result = await read(id, budget, await gmailAttachmentPrefix(state, key, { policyFingerprint, readCurrentParts }));
      if (!result) break;
      if (result.skip) {
        if (result.source_deleted || result.policy_skip) checkpoint.excluded++;
        else {
          // A deterministic unreadable raw message is a durable missing-file
          // outcome. Transient provider/parser exceptions leave the exact id.
          if (!result.unreadable_content || result.cursor_blocking) throw new Error('Gmail attachment message remains unread');
          (state.gmail_attachment_messages ||= {})[key] = {
            version: GMAIL_ATTACHMENT_POLICY_VERSION, revision: null, pending: false,
            outcomes: [{ path: '1', status: 'unreadable' }],
          };
          assertOwned(); save();
        }
      } else {
        const received = Date.parse(result.envelope?.occurred_at || '');
        if (!Number.isFinite(received)) throw new Error('Gmail attachment backfill needs a verified received date');
        if (received < checkpoint.lower_ms || received >= checkpoint.upper_ms) checkpoint.excluded++;
        else {
          await settleGmailAttachments({ state, key, result, readCurrentParts, deliver, save, assertOwned, policyFingerprint });
          if (result.attachmentsPending) break;
        }
      }
    }
    // A crash before this save may replay reads, but current exact proof
    // prevents successful child writes from being replayed.
    checkpoint.remaining_ids.shift();
    processed++;
    assertOwned(); save();
  }
  if (!checkpoint.remaining_ids.length) {
    checkpoint.complete = checkpoint.next_page_token === null;
    checkpoint.page_token = checkpoint.next_page_token;
    checkpoint.next_page_token = null;
    checkpoint.page_loaded = false;
    assertOwned(); save();
  }
  return { complete: checkpoint.complete, processed };
}
