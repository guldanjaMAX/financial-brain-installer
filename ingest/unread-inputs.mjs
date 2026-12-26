import { UNREAD_REASONS } from '../worker/src/lib/unread-inputs.js';
import { PICTURE_READER } from "./picture-retry.mjs";
export const UNREAD_MAX_ATTEMPTS = 3;
const transient = new Set(['timeout','extraction_failed','unavailable']);
const actions = {scan:'approved_ocr',partial:'approved_ocr',too_large:'smaller_original',unsupported:'readable_copy',timeout:'bounded_retry',extraction_failed:'bounded_retry',attachment:'selected_folder_or_drive',unavailable:'restore_original',password_protected:'unlocked_copy'};
export function unreadRevision(file, policy = '') {
  return JSON.stringify([file?._localApproval?.identity || [file?.size, file?.modifiedTime, file?.version], policy]);
}
export function unreadInputDecision(result) {
  const observation = result?.observation;
  const skip = result?.skip;
  const ocr = result?.envelope?.metadata?.ocr;
  // OCR reliability remains conservative even when every page was read. That
  // assessment must not keep a fully read original in the unread-work queue.
  const completeOcr = Number.isSafeInteger(ocr?.pages_total) && ocr.pages_total > 0 &&
    Number.isSafeInteger(ocr.pages_read) && Number.isSafeInteger(ocr.pages_blank) &&
    ocr.pages_read + ocr.pages_blank === ocr.pages_total && ocr.pages_unreadable === 0 && !ocr.pages_omitted &&
    Array.isArray(ocr.per_page) && ocr.per_page.length === ocr.pages_total &&
    ocr.per_page.every(page => page.unreadable_marks === 0 || page.unreadable_marks === undefined) &&
    result?.incomplete !== true && result?.envelope?.metadata?.extraction_incomplete !== true;
  if (skip?.coverage_gap === false || skip?.adjudication || ['source_deleted','source_policy_excluded'].includes(skip?.code || skip?.reason_code)) return null;
  const code = skip?.code || skip?.reason_code;
  let reason = result?.unread?.reason;
  if (!reason) {
    if (code === 'ocr_page_timeout' || code === 'pdf_timeout') reason = 'timeout';
    else if (observation?.state === 'password_protected') reason = 'password_protected';
    else if (observation?.state === 'scan_only_ocr_needed' || skip?.failure_class === 'no_text_layer' || code === 'photo_ocr_off') reason = 'scan';
    else if (['download_limit','export_limit','local_file_too_large','email_oversize','photo_too_large','photo_page_limit'].includes(code)) reason = 'too_large';
    else if (['unsupported_extension','unsupported_google_type','shortcut_not_followed','non_text_media','unsupported_format'].includes(code)) reason = 'unsupported';
    else if (skip?.waiting || code === 'file_unavailable') reason = 'unavailable';
    else if ((!completeOcr && observation?.state === 'ocr_partial') || result?.incomplete || result?.envelope?.metadata?.extraction_incomplete) reason = 'partial';
    else if (skip) reason = 'extraction_failed';
  }
  if (!UNREAD_REASONS.includes(reason)) return null;
  return {reason,original_available:reason !== 'unavailable',recovery:actions[reason],coverage:{
    ...(observation?.page_count_authoritative === true && Number.isSafeInteger(observation.page_count) ? {pages:observation.page_count} : {}),
    ...(Number.isSafeInteger(result?.unread?.attachments) ? {attachments:result.unread.attachments} : {}),
    ...(Number.isSafeInteger(ocr?.pages_unreadable) ? { unread_pages: ocr.pages_unreadable } : {}),
    ...(Number.isSafeInteger(ocr?.pages_read) ? { read_pages: ocr.pages_read } : {}),
    complete:false,
  }};
}
export function unreadEntry(state, id) { return state.unread_inputs?.items?.[id]; }
// Only the two diagnostics from the old scan reader. No match for OCR
// disabled, a model returning no text, or an unrelated parsing failure.
const pictureRefusal = /^no text layer: this is a scanned PDF \([1-9]\d* pages? of images\)\. OCR was attempted and (?:its pages hold no image this can read, so there was nothing to send to OCR|produced only (?:0|[1-9]\d?|100) characters per page, under the 100 a readable document clears)\.$/u;
export function needsPictureRetry(state, id, ocr) {
  const entry = unreadEntry(state, id);
  if (typeof ocr !== "function" || entry?.reason !== "scan" || entry.status !== "review" ||
      !entry.original_available) return false;
  const reader = entry.picture_reader === undefined ? 0 : entry.picture_reader;
  if (!Number.isSafeInteger(reader) || reader < 0 || reader >= PICTURE_READER) return false;
  const failure = state.drive_failures?.[id];
  if (failure && (failure.retryable !== false || failure.code !== "extraction_refused" ||
      (failure.failure_class && failure.failure_class !== "no_text_layer"))) return false;
  if (state.done?.[id] && (!failure || state.done[id] === failure.version)) return false;
  return pictureRefusal.test(failure?.reason ?? state.skipped?.[id]);
}
export function canAttemptUnread(state, id, revision, now = Date.now()) {
  const entry = unreadEntry(state,id);
  return !entry || entry.revision !== revision || (entry.status === 'retrying' && entry.attempts < UNREAD_MAX_ATTEMPTS && now >= entry.next_retry_at);
}
export function recordUnreadInput(state, id, revision, result, now = Date.now()) {
  const d = unreadInputDecision(result);
  if (!d) return false;
  state.unread_inputs ||= {version:1,items:{}};
  const old = unreadEntry(state,id);
  const same = old?.revision === revision;
  const attempts = Math.min(UNREAD_MAX_ATTEMPTS, (same ? old.attempts : 0) + 1);
  // Restoring an old Drive failure supplies only a skip. It must not spend
  // this attempt. A fresh PDF read carries a typed observation.
  const pictureTried = d.reason === "scan" && result?.observation?.state === "scan_only_ocr_needed";
  const retrying = transient.has(d.reason) && attempts < UNREAD_MAX_ATTEMPTS;
  Object.defineProperty(state.unread_inputs.items,id,{enumerable:true,configurable:true,writable:true,value:{...d,revision,attempts,
    ...(pictureTried ? { picture_reader: PICTURE_READER } : {}),
    status:retrying?'retrying':'review',first_seen_at:same?old.first_seen_at:now,last_attempt_at:now,
    next_retry_at:retrying?now:null}});
  return true;
}
export function resolveUnreadInput(state,id) { if (state.unread_inputs?.items) delete state.unread_inputs.items[id]; }
export function unreadInputSummary(state, setAside) {
  if (state.unread_inputs !== undefined) validateUnreadQueue(state.unread_inputs);
  const summary={version:1,count:0,reasons:{},retrying:0,review:0};
  for(const [id,entry] of Object.entries(state.unread_inputs?.items || {})){
    if(setAside?.has(id)) continue;
    if(!UNREAD_REASONS.includes(entry.reason)) throw new TypeError('invalid unread queue reason');
    summary.count++;summary.reasons[entry.reason]=(summary.reasons[entry.reason]||0)+1;
    summary[entry.status === 'retrying'?'retrying':'review']++;
  }
  return summary;
}

// A damaged recovery record must not silently restart an unlimited retry loop.
export function validateUnreadQueue(queue) {
  const invalid = () => { throw Object.assign(new Error('Unread input recovery state needs review; the saved checkpoint was preserved.'),{code:'INGEST_FAILED',unreadStateInvalid:true}); };
  if (!queue || queue.version !== 1 || !queue.items || typeof queue.items !== 'object' || Array.isArray(queue.items)) invalid();
  for (const entry of Object.values(queue.items)) {
    if (!entry || !UNREAD_REASONS.includes(entry.reason) || !Number.isInteger(entry.attempts) || entry.attempts < 1 || entry.attempts > UNREAD_MAX_ATTEMPTS ||
        !['review','retrying'].includes(entry.status) || (entry.status === 'retrying' && (entry.attempts >= UNREAD_MAX_ATTEMPTS || !transient.has(entry.reason))) ||
        typeof entry.revision !== 'string' || typeof entry.original_available !== 'boolean' || entry.recovery !== actions[entry.reason] ||
        !Number.isFinite(entry.first_seen_at) || !Number.isFinite(entry.last_attempt_at) ||
        !(entry.next_retry_at === null || Number.isFinite(entry.next_retry_at)) || !entry.coverage || entry.coverage.complete !== false) invalid();
  }
  return queue;
}

export function unreadInputHoldReason(entry) {
  const guidance = {
    scan: 'The scanned pages need approved OCR.',
    partial: 'Some pages or sections still need a complete readable copy.',
    too_large: 'Supply a smaller readable original.',
    unsupported: 'Supply a copy in a supported readable format.',
    timeout: 'The reading timed out. A bounded retry or a readable copy is needed.',
    extraction_failed: 'The original could not be extracted. A bounded retry or a readable copy is needed.',
    attachment: 'Save the attachments to a selected folder or Drive source and load that source.',
    unavailable: 'Restore access to the original before retrying.',
    password_protected: 'Supply an unlocked copy.',
  };
  return 'Contents remain unread. ' + (guidance[entry?.reason] || 'Review the original and provide a readable copy.');
}
