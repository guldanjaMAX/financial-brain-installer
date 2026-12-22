/** Metadata only. A completed provider check is healthy even with zero documents.
 * Lease generations, run IDs and attempt timestamps are never progress. */
export const SOURCE_STALL_LIMIT = 3;
export const SOURCE_RECOVERY_MS = 6 * 60 * 60_000;
export const SOURCE_PROGRESS_ACTION = "Ask your installer to check this source's saved checkpoint.";
const reasons = ['current', 'progress', 'retry', 'checkpoint_unavailable', 'unreadable', 'deletion_review', 'provider_cooldown', 'authorization', 'storage_wait', 'stalled'];
const keys = ['schema_version','checkpoint_revision','phase','last_provider_check_at','last_progress_at','queued_work','no_progress_count','next_retry_at','reason_code'];
const time = n => n === null || Number.isSafeInteger(n) && n >= 0;
export function validSourceProgress(p) {
  return p && Object.keys(p).length === keys.length && keys.every(k => Object.hasOwn(p,k)) && p.schema_version === 1 &&
    (p.checkpoint_revision === null || typeof p.checkpoint_revision === 'string' && /^sha256:[a-f0-9]{64}$/.test(p.checkpoint_revision)) &&
    ['history','live','unknown'].includes(p.phase) && time(p.last_provider_check_at) && time(p.last_progress_at) &&
    (p.queued_work === null || Number.isSafeInteger(p.queued_work) && p.queued_work >= 0) &&
    Number.isInteger(p.no_progress_count) && p.no_progress_count >= 0 && p.no_progress_count <= SOURCE_STALL_LIMIT &&
    time(p.next_retry_at) && reasons.includes(p.reason_code);
}
export function sourceRetryPermitted(progress, now) {
  return !validSourceProgress(progress) || progress.next_retry_at === null || now >= progress.next_retry_at;
}
export function sourceProgress(previous, evidence, now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('invalid source progress clock');
  const prior = validSourceProgress(previous) ? previous : null;
  const revision = typeof evidence.checkpoint_revision === 'string' && /^sha256:[a-f0-9]{64}$/.test(evidence.checkpoint_revision) ? evidence.checkpoint_revision : null;
  // A Gmail checkpoint also tracks audit bookkeeping. When the producer
  // measured settled work, only that measurement may reset the stall count.
  const advanced = typeof evidence.work_advanced === 'boolean' ? evidence.work_advanced && revision !== null
    : evidence.advanced === true || revision !== null && prior?.checkpoint_revision != null && revision !== prior.checkpoint_revision;
  const current = evidence.provider_check_complete === true && evidence.unfinished !== true;
  let count = current || advanced ? 0 : Math.min(SOURCE_STALL_LIMIT, (prior?.no_progress_count ?? 0) + 1);
  let reason = current ? 'current' : advanced ? 'progress' : revision === null ? 'checkpoint_unavailable' : 'retry';
  let next = null;
  // Known holds are their own explanation, never evidence of a stalled cursor.
  if (evidence.hold === 'storage_wait' || evidence.hold === 'deletion_review' || evidence.hold === 'unreadable' || evidence.hold === 'authorization') { reason = evidence.hold; count = 0; }
  else if (evidence.hold === 'provider_cooldown') {
    reason = 'provider_cooldown'; count = 0;
    next = Math.max(now + SOURCE_RECOVERY_MS, Number.isSafeInteger(evidence.retry_at) ? evidence.retry_at : 0);
  } else if (evidence.folder_pending === true) { count = 0; }
  else if (!current && !advanced && count >= SOURCE_STALL_LIMIT) { reason = revision === null ? 'checkpoint_unavailable' : 'stalled'; next = now + SOURCE_RECOVERY_MS; }
  return Object.freeze({ schema_version: 1, checkpoint_revision: revision, phase: ['history','live'].includes(evidence.phase) ? evidence.phase : 'unknown',
    last_provider_check_at: evidence.provider_check_complete === true ? now : prior?.last_provider_check_at ?? null,
    last_progress_at: advanced ? now : prior?.last_progress_at ?? null,
    queued_work: Number.isSafeInteger(evidence.queued_work) && evidence.queued_work >= 0 ? evidence.queued_work : current ? 0 : null,
    no_progress_count: count, next_retry_at: next, reason_code: reason });
}

/** Only committed provider positions count; volatile receipt counters do not. */
export function refreshCheckpoint(cursor) {
  let c; try { c = JSON.parse(cursor); } catch { return { position: cursor, phase: 'unknown', queued_work: null }; }
  if(c?.pending?.attachments&&['inventory','catchup'].includes(c.phase))return {
    position:[c.phase,c.epoch,c.history,c.pageToken,c.pending.ids,
      c.pending.attachments.revision,c.pending.attachments.index,c.pending.attachments.part,c.pending.attachments.parts],
    phase:'history',queued_work:c.pending.ids.length-1+c.pending.attachments.total-c.pending.attachments.index+
      Math.max(0,c.pending.attachments.parts-c.pending.attachments.part-1)};
  if (c && Object.hasOwn(c,'history') && Object.hasOwn(c,'active')) return {
    position: [c.history,c.pageToken,c.pending?.ids ?? null,c.pending?.nextPageToken ?? null,
      ...(c.pending?.attachments?[[c.pending.attachments.revision,c.pending.attachments.index,c.pending.attachments.part,c.pending.attachments.parts]]:[])],
    phase: 'live', queued_work: c.pending?.attachments
      ?c.pending.ids.length-1+c.pending.attachments.total-c.pending.attachments.index+Math.max(0,c.pending.attachments.parts-c.pending.attachments.part-1)
      :c.pending?.ids?.length ?? (c.active ? null : 0) };
  if (c && ['start','walk','delta'].includes(c.phase)) return {
    position: c.work ? [c.phase,c.feed,c.folders,c.work] : [c.phase,c.feed,c.folders],
    phase: c.phase === 'delta' ? 'live' : 'history', queued_work: c.review ? null : c.folders?.length ?? null,
    ...(c.review?{folder_pending:true}:{}) };
  return { position: c, phase: 'unknown', queued_work: null };
}

export function providerRetryAt(value, now) {
  if (typeof value !== 'string') return null;
  const seconds = /^\d{1,10}$/.test(value) ? Number(value) : null;
  const at = seconds !== null ? now + seconds * 1000 : Date.parse(value);
  return Number.isSafeInteger(at) && at > now ? at : null;
}
