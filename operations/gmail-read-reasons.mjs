import { gmailSetAsideRecord } from './gmail-set-aside.mjs';
import { GMAIL_QUOTA_EXHAUSTED } from './gmail-quota.mjs';
import { isGmailItemFailure } from './gmail-batch-window.mjs';

// Match the owner-removal ledger request size, without limiting the turn.
const OWNER_PAGE = 97;
const parsed = new Set(['malformed_mime','message_oversize','attachment_unreadable']);

// A saved removal, retry or unfinished write owns the next decision, even
// when the same message has both a legacy refusal and a legacy unread flag.
export function gmailReadPending(state, key, id) {
  return gmailSetAsideRecord(state, id) || state.gmail_attachment_messages?.[key]?.pending ||
    ['gmail_retry','gmail_retry_attempts','gmail_retry_review','gmail_entry_failures','gmail_part_progress',
      'gmail_owner_removals','removed','ingest_pending_families','gmail_attachment_prefix']
      .some(field => Object.hasOwn(state[field] || {}, key));
}

// This is an upgrade of the old boolean in place. The provider history,
// recovery and retry maps are never queues for this work. In particular a
// later, real label change remains free to supersede the observation.
export function oldGmailReads(state, source, active) {
  const prefix = source + ':';
  const ids = [];
  for (const [key, flag] of Object.entries(state.gmail_unreadable || {})) {
    if (flag !== true || !key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(id) || active.has(id)) continue;
    if (Object.hasOwn(state.gmail_refusals || {}, key) || gmailReadPending(state, key, id)) continue;
    ids.push(id);
  }
  return ids;
}

export async function recheckGmailReads({state,source,ids,turn,expired,removed,read,store,save,onAttempt,gmailMessageHttpFailure}) {
  if (!ids.length || turn.checkedOldMail || expired()) return;
  turn.checkedOldMail = true;
  let excluded;
  for (let i = 0; i < ids.length; i++) {
    if (expired()) break;
    if (i % OWNER_PAGE === 0) {
      excluded = await removed(ids.slice(i, i + OWNER_PAGE));
      if (expired()) break;
    }
    const id = ids[i];
    const key = source + ':' + id;
    if (state.gmail_unreadable?.[key] !== true) continue;
    const finish = reason => {
      if (reason) state.gmail_unreadable[key] = reason;
      else {
        delete state.gmail_unreadable[key];
        if (!Object.keys(state.gmail_unreadable).length) delete state.gmail_unreadable;
      }
      state.gmail_set_aside_measured = true;
      save();
    };
    if (excluded.has(id)) { finish(null); continue; }
    // Reserve before the first request. An interrupted read stays visible
    // without downloading the same message again on every launch.
    finish('message_interrupted');
    onAttempt?.();
    let result;
    try { result = await read(id); }
    catch (error) {
      if (error?.reason === GMAIL_QUOTA_EXHAUSTED) break;
      const cause = gmailMessageHttpFailure(error);
      if (cause || isGmailItemFailure(error)) { finish(cause || 'message_read_failed'); continue; }
      throw error;
    }
    if (!result || result.cursor_blocking) { finish('message_read_failed'); continue; }
    if (result.policy_skip || result.source_deleted) { finish(null); continue; }
    if (parsed.has(result.set_aside_class)) { finish(result.set_aside_class); continue; }
    if (result.unreadable_content === 'empty') { finish('message_empty'); continue; }
    if (result.unreadable_content === 'quality') { finish('message_quality'); continue; }
    if (result.unreadable_content === 'parse') { finish('malformed_mime'); continue; }
    if (result.skip || !result.version || result.envelope?.source_id !== id || result.envelope.source_type !== source) {
      finish('message_read_failed');
      continue;
    }
    let reason;
    try { reason = await store(key,result); }
    catch (error) {
      if (error?.ingestStateWriteFailed || error?.fatal || error?.code === 'storage_full' ||
          String(error?.code).startsWith('source_ingest_lock_') || error?.needsReauth ||
          [401,403].includes(error?.status)) throw error;
      reason = 'message_unconfirmed';
    }
    finish(reason);
  }
}
