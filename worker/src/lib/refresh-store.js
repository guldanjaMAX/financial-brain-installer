import { sourceHasRetry } from './refresh-item-retry.js';
import { storagePercent, storageWait, refreshWork } from './storage.js';
import { sourceProgress, refreshCheckpoint, providerRetryAt, SOURCE_STALL_LIMIT, SOURCE_RECOVERY_MS } from './source-progress-policy.js';
import { commit, openWriter, prepare, preparedPayloadDigest } from './commit-boundary.js';
import { signInAttemptStatement } from './provider-signin.js';
import { gmailRefreshFailureCode } from './gmail-refresh-failure.js';

export const REFRESH_LEASE_MS = 150_000;
const clock = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
// Filter before allocating scarce cron turns, then enforce the same rule
// again inside the atomic lease guard in case eligibility changed.
export const retryEligibleSql = `(attempts<3 OR cursor_format IN ('gmail-history-v1','drive-history-v1') OR EXISTS(
  SELECT 1 FROM refresh_progress p WHERE p.source=refresh_sources.source
    AND json_extract(p.receipt,'$.reason_code') IN ('stalled','provider_cooldown')
    AND json_extract(p.receipt,'$.next_retry_at')<=${clock}))`;
const closed = code => Object.assign(new Error('Refresh state could not be verified.'), { code });
export const exactText = (v, max = 16384) => typeof v === 'string' && v.length > 0 && v.length <= max;
const guard = (predicate, args) => prepare(`/* AS refresh_guard */ INSERT INTO refresh_run_lock(id)
  VALUES(CASE WHEN ${predicate} THEN 1 ELSE json_extract('{}','refresh-fence') END)
  ON CONFLICT(id) DO NOTHING`).bind(...args);
export async function sourceState(env, source, checkStorage = false) {
  const query = env.DB.prepare(`SELECT s.*, p.receipt AS progress_receipt, ${clock} AS progress_now FROM (SELECT * FROM refresh_sources WHERE source=?) s LEFT JOIN refresh_progress p ON p.source=s.source`).bind(source);
  if (!checkStorage) return query.first();
  const result = await query.all();
  const row = result.results?.[0];
  if (row && storageWait(storagePercent(result.meta), refreshWork(row))) return {...row, storageWait:true};
  return row;
}

// All refresh control and data writes share the existing update/rollback epoch
// boundary. The source fence is the FIRST payload in that same atomic batch.
export async function saveRefreshState(env, statements) {
  const writer = await openWriter(env, { family: 'ingest', writeClass: 'record' });
  const key = crypto.randomUUID();
  try {
    return await commit(env, writer, { writeClass: 'record', identity: { kind: 'refresh', id: key },
      revision: { id: key, order: 1 }, idempotencyKey: key, statements });
  } catch (error) {
    if ([error?.message, error?.cause?.message].some(x => typeof x === 'string' && x.includes('refresh-fence'))) throw closed('fenced');
    throw error;
  }
}
const save = saveRefreshState;

export async function enrollRefreshSource(env, input) {
  const {source,kind,binding,cursorFormat,cursor,bridgeVersion,mode='laptop'}=input;
  if (![source,kind,binding,cursorFormat,bridgeVersion].every(v=>exactText(v)) || typeof cursor !== 'string' || cursor.length>65536 ||
      !['cloud','laptop'].includes(mode)) throw closed('configuration');
  // Only a reviewed caller that proves both cursor codecs and all writers
  // quiescent may enroll. The owner route uses a separate guarded batch after the same review.
  await save(env,[prepare(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO NOTHING`).bind(source,kind,binding,cursorFormat,bridgeVersion,cursor,mode)]);
  const row=await sourceState(env,source);
  if (!row || row.kind!==kind || row.binding!==binding || row.cursor_format!==cursorFormat || row.bridge_version!==bridgeVersion ||
      row.mode!==mode || row.cursor!==cursor) throw closed('binding');
  return row;
}

/** One transaction admits the entire reviewed owner plan or none of it. */
export async function enrollRefreshSources(env, inputs, guards, reconnects = [], receipts = []) {
  if (!Array.isArray(inputs) || inputs.length + reconnects.length < 1 || inputs.length + reconnects.length > 3 || !Array.isArray(guards)) throw closed('configuration');
  const statements = [...guards];
  for (const r of reconnects) {
    if (!exactText(r.source) || !exactText(r.binding) || !exactText(r.nextBinding) || !['cloud','laptop'].includes(r.mode)) throw closed('configuration');
    statements.push(guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND binding=? AND generation=? AND cursor=? AND mode=?
      AND (mode='cloud' OR expires_at<=${clock}))`,
      [r.source,r.binding,r.generation,r.cursor,r.mode]),
      prepare(`UPDATE refresh_sources SET binding=?,mode='cloud',generation=generation+1,lease_id=NULL,lease_actor=NULL,expires_at=0,
        attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='ready' WHERE source=?`)
        .bind(r.nextBinding,r.source));
  }
  for (const i of inputs) {
    const {source,kind,binding,cursorFormat,cursor,bridgeVersion,mode} = i;
    if (![source,kind,binding,cursorFormat,bridgeVersion].every(v => exactText(v)) ||
        typeof cursor !== 'string' || cursor.length > 65536 || !['cloud', 'laptop'].includes(mode)) throw closed('configuration');
    statements.push(prepare(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode)
      VALUES(?,?,?,?,?,?,?)`).bind(source,kind,binding,cursorFormat,bridgeVersion,cursor,mode));
  }
  await save(env, [...statements, ...receipts]);
  for (const i of inputs) {
    const row = await sourceState(env, i.source);
    if (!row || row.kind !== i.kind || row.binding !== i.binding || row.cursor_format !== i.cursorFormat ||
        row.bridge_version !== i.bridgeVersion || row.mode !== i.mode) throw closed('readback');
  }
  for (const r of reconnects) {
    const row = await sourceState(env, r.source);
    if (!row || row.binding !== r.nextBinding || row.cursor !== r.cursor || row.mode !== 'cloud' || row.attempts !== 0)
      throw closed('readback');
  }
}

/** Adopt a reviewed Drive scope and its additive cursor under one source fence. */
export async function expandDriveRefreshScope(env, row, {previous,scope,binding,cursor}) {
  if (row.source !== 'drive' || row.kind !== 'drive' || !exactText(cursor,65536)) throw closed('configuration');
  const lease = crypto.randomUUID();
  const generation = row.generation + 1;
  try {
    await save(env,[
      guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source='drive' AND binding=? AND cursor=? AND generation=?
        AND mode=? AND expires_at<=${clock}) AND EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope=?)
        AND EXISTS(SELECT 1 FROM drive_source_accounts a JOIN google_cloud_connections c
          ON c.tenant_id='primary' AND c.drive_account_id=a.account_id AND c.grant_generation=a.grant_generation
          WHERE a.source='drive' AND a.account_id=? AND c.token_sealed IS NOT NULL)`,
        [row.binding,row.cursor,row.generation,row.mode,previous,JSON.parse(binding).account_id]),
      prepare(`UPDATE refresh_sources SET generation=?,lease_id=?,lease_actor=mode,expires_at=${clock}+?
        WHERE source='drive'`).bind(generation,lease,REFRESH_LEASE_MS),
      prepare("INSERT INTO refresh_commit_guard VALUES('drive',?,?)").bind(generation,lease),
      prepare("UPDATE sources SET scope=?,status='indexing',stale_reason='DRIVE_CHECKPOINT_PENDING' WHERE name='drive'").bind(scope),
      prepare("DELETE FROM refresh_commit_guard WHERE source='drive'"),
      prepare("DELETE FROM refresh_progress WHERE source='drive'"),
      prepare(`UPDATE refresh_sources SET binding=?,cursor=?,lease_id=NULL,lease_actor=NULL,expires_at=0,
        attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='partial' WHERE source='drive'`).bind(binding,cursor),
    ]);
  } catch (error) {
    if (error.code === 'fenced') return false;
    throw error;
  }
  const saved = await sourceState(env,'drive');
  return saved?.generation === generation && saved.binding === binding && saved.cursor === cursor;
}

export async function acquireRun(env) {
  const id=crypto.randomUUID();
  try {
    await save(env,[guard(`EXISTS(SELECT 1 FROM refresh_run_lock WHERE id=1 AND expires_at<=${clock})`,[]),
      prepare(`UPDATE refresh_run_lock SET lease_id=?,expires_at=${clock}+? WHERE id=1`).bind(id,REFRESH_LEASE_MS)]);
    const row=await env.DB.prepare('SELECT lease_id FROM refresh_run_lock WHERE id=1').first();
    if(row?.lease_id!==id) throw closed('fenced');
    return id;
  } catch(e) { if(e.code==='fenced') return null; throw e; }
}
export async function releaseRun(env,id) {
  await save(env,[prepare('UPDATE refresh_run_lock SET lease_id=NULL,expires_at=0 WHERE id=1 AND lease_id=?').bind(id)]);
}
export async function acquireSource(env,row,actor) {
  if(row.mode!==actor) return null;
  const id=crypto.randomUUID();
  try {
    await save(env,[guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND mode=? AND generation=?
      AND binding=? AND cursor=? AND expires_at<=${clock}
      AND ${retryEligibleSql}
      AND next_attempt_at<=${clock}
      AND (?='laptop' OR next_cloud_at<=${clock}))`,
      [row.source,actor,row.generation,row.binding,row.cursor,actor]),
    prepare(`UPDATE refresh_sources SET lease_id=?,lease_actor=?,expires_at=${clock}+?,generation=generation+1,
      attempts=MIN(3,attempts+1),last_attempt_at=${clock},outcome='running'
      WHERE source=?`).bind(id,actor,REFRESH_LEASE_MS,row.source)]);
    const owned=await sourceState(env,row.source);
    if(owned?.lease_id!==id) throw closed('fenced');
    return owned;
  } catch(e) { if(e.code==='fenced') return null; throw e; }
}
function fence(row,cursor) {
  return guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND generation=? AND lease_id=? AND lease_actor=?
    AND mode=? AND binding=? AND cursor_format=? AND bridge_version=? AND cursor=? AND expires_at>${clock})`,
    [row.source,row.generation,row.lease_id,row.lease_actor,row.mode,row.binding,row.cursor_format,row.bridge_version,cursor]);
}
/** `loadedAt`: everything the source reports was in at that time; what follows, such as attached files, is extra. */
export async function completeUnit(env,row,{cursor,nextCursor,complete,loadedAt=null,item,guards=[]},coverage={}) {
  if(typeof nextCursor!=='string' || nextCursor.length>65536 || (!complete && nextCursor===cursor)) throw closed('cursor');
  if(!Array.isArray(guards) || guards.length>20)throw closed('guards');
  if(loadedAt!==null && !(Number.isSafeInteger(loadedAt) && loadedAt>0))throw closed('loaded_at');
  guards=[...guards];
  if(guards.length)await preparedPayloadDigest(guards);
  const writes=[fence(row,cursor), prepare('INSERT INTO refresh_commit_guard VALUES(?,?,?)').bind(row.source,row.generation,row.lease_id),...guards];
  let outcome='checkpoint';
  if(item) {
    if(!exactText(item.id) || !exactText(item.revision) || !exactText(item.payloadHash) || !Number.isSafeInteger(item.order) || item.order<0 ||
      !Array.isArray(item.statements) || !Array.isArray(item.debt) || !item.statements.length || !item.debt.length) throw closed('item');
    item={...item,statements:[...item.statements],debt:[...item.debt]};
    const payloadHash=JSON.stringify([item.payloadHash,await preparedPayloadDigest([...item.statements,...item.debt])]);
    const prior=await env.DB.prepare('SELECT * FROM refresh_items WHERE source=? AND item_id=?').bind(row.source,item.id).first();
    if(prior && (prior.revision_order===item.order || prior.revision===item.revision) &&
      (prior.revision!==item.revision || prior.revision_order!==item.order || prior.payload_hash!==payloadHash)) throw closed('conflict');
    // Replays advance covered progress but do not repeat record/debt mutations.
    if(prior && prior.revision_order>=item.order) outcome=prior.revision_order===item.order?'replayed':'superseded';
    else {
      outcome='committed';
      writes.push(...item.statements,...item.debt,prepare(`INSERT INTO refresh_items VALUES(?,?,?,?,?)
        ON CONFLICT(source,item_id) DO UPDATE SET revision=excluded.revision,revision_order=excluded.revision_order,payload_hash=excluded.payload_hash`)
        .bind(row.source,item.id,item.revision,item.order,payloadHash));
    }
  }
  // A terminal provider cursor is still useful while an item waits. Check
  // after this unit's hold/clear writes, before publishing a successful load.
  const waiting = (complete || loadedAt!==null) && ['gmail','calendar','microsoft'].includes(row.kind)
    ? sourceHasRetry : '0';
  writes.push(prepare(`UPDATE refresh_sources SET cursor=?,attempts=CASE WHEN ? THEN 0 ELSE 1 END,next_attempt_at=0,
    next_cloud_at=CASE WHEN mode='cloud' AND ? THEN ${clock}+CASE WHEN kind='microsoft' THEN 86400000 ELSE 900000 END ELSE next_cloud_at END,
    last_success_at=CASE WHEN ? AND NOT ${waiting} THEN COALESCE(MIN(?,${clock}),${clock}) ELSE last_success_at END,
    ${(row.kind==='microsoft' || row.kind==='gmail' && row.mode==='cloud') && (complete || loadedAt!==null) ? 'last_failure_code=NULL,' : ''}outcome=CASE WHEN ${waiting} THEN 'partial' ELSE ? END WHERE source=?`)
    .bind(nextCursor,Number(complete),Number(complete),Number(complete || loadedAt!==null),loadedAt,complete?'complete':'partial',row.source));
  writes.push(prepare('DELETE FROM refresh_commit_guard WHERE source=? AND generation=? AND lease_id=?').bind(row.source,row.generation,row.lease_id));
  await save(env,writes);
  const saved=await sourceState(env,row.source);
  if(saved?.generation!==row.generation || saved.cursor!==nextCursor || saved.lease_id!==row.lease_id) throw closed('fenced');
  coverage.waiting=Boolean(complete && saved.outcome==='partial');
  return outcome;
}
export async function releaseSource(env,row,{failed=false,trackProgress=false,hold=null,retryAfter=null,authCode=null,checked=false,retryAt=0,failureCode=null}={}) {
  let progress = null;
  if (trackProgress) {
    const current = await sourceState(env,row.source);
    if (current?.generation !== row.generation || current.lease_id !== row.lease_id) return null;
    const checkpoint = refreshCheckpoint(current.cursor);
    const fingerprint = async position => 'sha256:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(position))))].map(x=>x.toString(16).padStart(2,'0')).join('');
    let prior; try { prior=JSON.parse(row.progress_receipt); } catch {}
    const complete = current.outcome === 'complete' && current.last_success_at >= row.last_attempt_at;
    progress = sourceProgress(prior, { checkpoint_revision:await fingerprint(checkpoint.position), phase:checkpoint.phase,
      queued_work:checkpoint.queued_work, folder_pending:checkpoint.folder_pending, advanced:await fingerprint(refreshCheckpoint(row.cursor).position) !== await fingerprint(checkpoint.position),
      provider_check_complete:complete, unfinished:!complete, hold, retry_at:providerRetryAt(retryAfter,current.progress_now) }, current.progress_now);
    // A temporary outage with an explicit deadline is distinct from a
    // rate limit. Keep the provider's wait without imposing a six-hour hold.
    if (failureCode === 'provider_unavailable' && progress.reason_code === 'provider_cooldown' && retryAt > current.progress_now) {
      progress = Object.freeze({ ...progress, next_retry_at: Math.max(retryAt, providerRetryAt(retryAfter, current.progress_now) ?? 0) });
    }
    // A run can advance and then fail at its next item. That resets the progress
    // counter but leaves one execution charged to the new cursor. Do not let
    // the lease's hard limit strand it before the ledger schedules recovery.
    // History codecs are exempt from that lease limit and keep their own
    // reconciliation policy; they must not acquire a new hold here.
    if(current.attempts>=SOURCE_STALL_LIMIT && !['gmail-history-v1','drive-history-v1'].includes(current.cursor_format) &&
        progress.reason_code==='retry') progress=Object.freeze({
      ...progress,no_progress_count:SOURCE_STALL_LIMIT,reason_code:'stalled',next_retry_at:current.progress_now+SOURCE_RECOVERY_MS});
  }
  const authAttempt = signInAttemptStatement(prepare, { source:row.source,kind:row.kind,
    attemptId:row.lease_id,startedAt:row.last_attempt_at,attemptedAt:row.last_attempt_at,code:authCode,success:checked },
    { admission: 'EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND generation=? AND lease_id=?)',
      bindings: [row.source,row.generation,row.lease_id] });
  // An old finalizer cannot clear its successor's lease or retry ledger.
  const attention = row.kind==='microsoft' && failed ? [
    prepare(`INSERT INTO refresh_commit_guard SELECT source,generation,lease_id FROM refresh_sources
      WHERE source=? AND generation=? AND lease_id=? AND expires_at>${clock}`)
      .bind(row.source,row.generation,row.lease_id),
    prepare(`UPDATE sources SET status='error',stale_reason=? WHERE name=? AND kind='microsoft'
      AND EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND generation=? AND lease_id=? AND expires_at>${clock})`).bind(
      ['needs_reconnect','renew_credential'].includes(failureCode)?'MICROSOFT_RECONNECT_REQUIRED':'OUTLOOK_REFRESH_INCOMPLETE',
      row.source,row.source,row.generation,row.lease_id),
    prepare(`UPDATE refresh_sources SET last_failure_code=?
      WHERE source=? AND generation=? AND lease_id=? AND expires_at>${clock}`)
      .bind(failureCode,row.source,row.generation,row.lease_id),
    prepare('DELETE FROM refresh_commit_guard WHERE source=? AND generation=? AND lease_id=?').bind(row.source,row.generation,row.lease_id),
  ] : [];
  const gmailCloud=row.kind==='gmail' && row.mode==='cloud';
  const gmailIssue=gmailCloud && failed ? gmailRefreshFailureCode(failureCode) : null;
  await save(env,[...(authAttempt && (failed || checked) ? [authAttempt] : []),...(progress ? [prepare(`INSERT INTO refresh_progress(source,receipt) SELECT ?,?
    WHERE EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND generation=? AND lease_id=?)
    ON CONFLICT(source) DO UPDATE SET receipt=excluded.receipt`)
    .bind(row.source,JSON.stringify(progress),row.source,row.generation,row.lease_id)] : []),
    // Source presentation is a source write too: open and close the same
    // temporary commit capability used by completeUnit in this atomic batch.
    ...(progress && !attention.length ? [prepare(`INSERT INTO refresh_commit_guard SELECT source,generation,lease_id FROM refresh_sources
      WHERE source=? AND generation=? AND lease_id=? AND expires_at>${clock}`)
      .bind(row.source,row.generation,row.lease_id),
      prepare(`UPDATE sources SET stale_reason=CASE WHEN ? THEN 'SOURCE_PROGRESS_STALLED' ELSE NULL END,
      status=CASE WHEN ? THEN 'error' ELSE CASE WHEN ? THEN 'ready' ELSE 'indexing' END END
      WHERE name=? AND (? OR stale_reason='SOURCE_PROGRESS_STALLED')
      AND EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND generation=? AND lease_id=? AND expires_at>${clock})`)
      .bind(Number(progress.reason_code==='stalled'),Number(progress.reason_code==='stalled'),Number(progress.reason_code==='current'),
        row.source,Number(progress.reason_code==='stalled'),row.source,row.generation,row.lease_id),
      // Uncovered work has no accepted per-item receipt. Keep its counters
      // unchanged, including after a lost response to a committed transaction.
      ...(gmailIssue ? [prepare(`UPDATE sync_runs SET error=?1,finished_at=${clock},walk_complete=0,provider_check_complete=0
        WHERE source=?2 AND lane='incremental' AND run_id='gmail-v1:'||json_extract(
          (SELECT cursor FROM refresh_sources WHERE source=?2 AND generation=?3 AND lease_id=?4 AND expires_at>${clock}),'$.run.id')`)
        .bind(gmailIssue,row.source,row.generation,row.lease_id)] : []),
      prepare('DELETE FROM refresh_commit_guard WHERE source=? AND generation=? AND lease_id=?')
        .bind(row.source,row.generation,row.lease_id)] : []),
    ...attention,
    prepare(`UPDATE refresh_sources SET lease_id=NULL,lease_actor=NULL,expires_at=0,
    ${gmailCloud ? 'last_failure_code=CASE WHEN ? IS NOT NULL THEN ? ELSE last_failure_code END,' : ''}
    next_attempt_at=CASE WHEN ? IS NOT NULL THEN MAX(?,?) WHEN ? THEN MAX(?,${clock}+CASE WHEN attempts<2 THEN 2000 ELSE 5000 END) ELSE next_attempt_at END,
    outcome=CASE WHEN ? THEN CASE WHEN attempts>=3 THEN 'held' ELSE 'retry' END ELSE outcome END
    WHERE source=? AND generation=? AND lease_id=?`).bind(...(gmailCloud?[gmailIssue,gmailIssue]:[]),progress?.next_retry_at ?? null,progress?.next_retry_at ?? null,retryAt,Number(failed),retryAt,Number(failed),row.source,row.generation,row.lease_id)]);
  return progress;
}
export async function returnRefreshToLaptop(env,source) {
  if(!exactText(source)) throw closed('configuration');
  // An unfinished Drive job already runs on the laptop. Record the explicit
  // return durably for this job only. Fence an outstanding first promotion
  // even when the laptop was idle, without advancing again on replay.
  const history=source==='drive' && (await sourceState(env,source))?.cursor_format==='drive-history-v1';
  const unfinished=`SELECT h.job_id FROM refresh_history_loads h JOIN refresh_sources r
    ON r.source=h.source AND r.binding=h.binding WHERE h.source='drive' AND h.promoted_generation IS NULL
    AND r.kind='drive' AND r.cursor_format='drive-history-v1' AND r.bridge_version='drive-pc-history-v1'`;
  const firstReturn=history?`OR EXISTS(${unfinished} AND NOT EXISTS(SELECT 1 FROM refresh_history_pages
    WHERE source='drive' AND epoch=0 AND phase='drive-laptop-return' AND page_key=h.job_id))`:'';
  await save(env,[guard('EXISTS(SELECT 1 FROM refresh_sources WHERE source=?)',[source]),
    prepare(`UPDATE refresh_sources SET generation=generation+CASE WHEN mode='cloud' OR lease_id IS NOT NULL ${firstReturn} THEN 1 ELSE 0 END,
      mode='laptop',lease_id=NULL,lease_actor=NULL,expires_at=0,outcome='returned' WHERE source=?`).bind(source),
    ...(history?[prepare(`INSERT INTO refresh_history_pages(source,epoch,phase,page_key)
      SELECT 'drive',0,'drive-laptop-return',job_id FROM (${unfinished}) WHERE 1 ON CONFLICT DO NOTHING`)]:[])]);
  const saved=await sourceState(env,source);
  if(saved?.mode!=='laptop' || saved.lease_id!==null || saved.expires_at!==0) throw closed('readback');
  return saved;
}
