import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { canonicalSourceIngestStatePath } from './source-ingest-lock.mjs';
const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Held-family checks can spend a whole window without a write or a folder
// scan. Count committed movement, never a page fetch or a turn flag alone.
export const driveRepairPosition = repair => digest([
  repair.phase, repair.held_cursor, repair.held_page?.offset ?? 0, repair.scanned,
  repair.folders?.[0]?.id, repair.folders?.[0]?.page_token,
]);

/** Project committed resume positions, never file mtimes, run IDs or raw errors.
 * The projection is hashed in memory; no provider IDs enter the progress ledger. */
export function readSourceCheckpoint(plan, source) {
  const rows = [];
  for (const name of source.source_names?.length ? source.source_names : [source.key]) {
    let state;
    try { state = JSON.parse(readFileSync(canonicalSourceIngestStatePath({manifestPath:plan.manifest_path,sourceName:name}), 'utf8')); }
    catch { return { checkpoint_revision:null, phase:'unknown', queued_work:null }; }
    const w = state.gmail_batch_window, page = state.drive_change_page;
    const gmailRecovery = state.gmail_recovery, gmailCheck = state.gmail_progress_recheck;
    const firstLoad = state.drive_first_load, driveCheck = state.drive_progress_recheck;
    const pendingRoots = firstLoad?.filter(root => root.walk) ?? [];
    rows.push({ position: [state.history_id ?? null,state.sync_token ?? null,state.done ?? null,state.gmail_part_progress ?? null,
      w ? [w.from_history_id,w.to_history_id,w.remaining_ids,w.continuation,w.recovery?.page_token,w.recovery?.pages_completed] : null,
      ...(gmailRecovery || gmailCheck ? [
        gmailRecovery ? [gmailRecovery.anchor_history_id,gmailRecovery.stage,gmailRecovery.page_token,gmailRecovery.page_cursor,
          gmailRecovery.pages_completed,gmailRecovery.complete,gmailRecovery.awaiting_owner] : null,
        gmailCheck ? [gmailCheck.after,gmailCheck.complete,gmailCheck.verified] : null,
      ] : []),
      page ? [page.token,page.offset,page.nextPageToken] : null,state.drive_change_feed_position ?? null,
      // Every write restarts this check of all loaded files, 100 per window.
      // Uncounted, the daily stopped after two windows and never finished it.
      ...(driveCheck ? [[driveCheck.after,driveCheck.complete]] : []),
      ...(state.drive_repair ? [driveRepairPosition(state.drive_repair)] : []),
      ...(firstLoad ? [firstLoad.map(({id,shallow,walk}) => [id,shallow,
        walk?.folders.map(folder => [folder.id,folder.page_token ?? null]),walk?.page?.offset ?? null])] : []),
      ...(state.drive_photo_queue ? [Object.keys(state.drive_photo_queue).length] : [])],
      phase: w?.mode === 'bootstrap' || (gmailRecovery && gmailRecovery.complete !== true && !gmailRecovery.awaiting_owner) ||
        pendingRoots.length || !state.history_id && !state.sync_token ? 'history' : 'live',
      queued_work: w?.remaining_ids?.length ?? (pendingRoots.length || (page?.changes ? Math.max(0,page.changes.length-page.offset) : null)) });
  }
  return { checkpoint_revision:digest(rows.map(r=>r.position)), phase:rows.some(r=>r.phase==='history')?'history':'live',
    queued_work:rows.every(r=>r.queued_work!==null)?rows.reduce((n,r)=>n+r.queued_work,0):null };
}
