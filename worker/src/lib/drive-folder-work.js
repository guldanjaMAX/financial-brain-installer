import { prepare } from './commit-boundary.js';

const historyPageSize = 32;
const retryDelay = 15 * 60_000;
const kinds = ['folder', 'history', 'file'];
const idOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) && value !== 'root';

export function validDriveWork(work, position) {
  return work && Object.keys(work).sort().join(',') === 'event,grant,id,kind,page,removed' &&
    kinds.includes(work.kind) && idOK(work.id) && typeof work.removed === 'boolean' &&
    Number.isSafeInteger(work.event) && work.event >= 0 && work.event < position &&
    Number.isSafeInteger(work.grant) && work.grant > 0 &&
    (work.page === null || typeof work.page === 'string' && work.page.length > 0 && work.page.length <= 8192 &&
      !/[\u0000-\u001f\u007f]/.test(work.page) && work.kind !== 'file');
}

export function driveFolderWork(env, { source, binding }, grant) {
  const key = [source, binding];

  function enqueue(entries, event, token, now, turn, replace = false) {
    // A fresh feed event can replace an older walk of the same folder. Work
    // found by enumeration or historical review cannot replace a newer event.
    return prepare(`INSERT INTO drive_folder_work
      (source,binding,event_position,event_token,grant_generation,kind,item_id,page,eligible_at,turn,issue)
      SELECT ?1,?2,?3,?4,?5,json_extract(value,'$[0]'),json_extract(value,'$[1]'),NULL,?6,?7,NULL
      FROM json_each(?8) WHERE true
      ON CONFLICT(source,binding,kind,item_id) DO UPDATE SET
        event_position=excluded.event_position,event_token=excluded.event_token,
        grant_generation=excluded.grant_generation,page=NULL,eligible_at=excluded.eligible_at,turn=excluded.turn
        WHERE ?9=1 AND excluded.event_position>drive_folder_work.event_position`)
      .bind(...key, event, token, grant, now, turn, JSON.stringify(entries), Number(replace));
  }

  async function pick(now,replacedId='',replacedFile=false) {
    const work = await env.DB.prepare(`SELECT kind,item_id AS id,page,event_position AS event,
      grant_generation AS grant, CASE WHEN kind='file' THEN EXISTS(
        SELECT 1 FROM owner_removals WHERE family_uid=drive_folder_work.source||':'||item_id AND restored_at IS NULL
      ) ELSE 0 END AS removed
      FROM drive_folder_work WHERE source=? AND binding=? AND eligible_at<=?
      AND (item_id<>? OR (kind='file')<>?)
      ORDER BY eligible_at,turn,kind,item_id LIMIT 1`).bind(...key, now, replacedId, Number(replacedFile)).first();
    return work && { ...work, removed: !!work.removed };
  }
  const pending = () => env.DB.prepare('SELECT 1 AS pending FROM drive_folder_work WHERE source=? LIMIT 1').bind(source).first();
  const gap = () => env.DB.prepare(`SELECT 1 AS missing FROM drive_folder_work
    WHERE source=? AND binding=? AND issue IS NOT NULL LIMIT 1`).bind(...key).first();

  function advance(work, { page = null, issue = null, now, turn }) {
    const match = [work.kind, work.id, work.event, work.grant, work.page];
    if (page === null && issue === null) return prepare(`DELETE FROM drive_folder_work
      WHERE source=? AND binding=? AND kind=? AND item_id=? AND event_position=? AND grant_generation=? AND page IS ?`)
      .bind(...key, ...match);
    return prepare(`UPDATE drive_folder_work SET page=?,issue=?,eligible_at=?,turn=?,grant_generation=?
      WHERE source=? AND binding=? AND kind=? AND item_id=? AND event_position=? AND grant_generation=? AND page IS ?`)
      .bind(page, issue, issue && issue !== 'grant_changed' ? now + retryDelay : now, turn, grant, ...key, ...match);
  }

  async function current(work) {
    return env.DB.prepare(`SELECT event_token FROM drive_folder_work
      WHERE source=? AND binding=? AND kind=? AND item_id=? AND event_position=? AND grant_generation=? AND page IS ?`)
      .bind(...key, work.kind, work.id, work.event, work.grant, work.page).first();
  }

  async function history(work) {
    // Seek a bounded slice of the accepted source itself. Old managed records
    // already carry ancestor IDs. Legacy records without a full proof remain
    // candidates for a current check, even after the provider loses the path.
    const prefix = source + ':';
    const rows = (await env.DB.prepare(`SELECT doc_uid,source,source_id,meta,deleted_at FROM documents INDEXED BY sqlite_autoindex_documents_1
      WHERE doc_uid>? AND doc_uid<? ORDER BY doc_uid LIMIT ?`)
      .bind(work.page ?? prefix, source + ';', historyPageSize).all()).results ?? [];
    const ids = new Set();
    for (const row of rows) {
      if(row.source!==source || row.deleted_at!==null) continue;
      const id = row.source_id?.split('#part')[0] ?? row.doc_uid.slice(prefix.length).split('#part')[0];
      if (!idOK(id)) continue;
      let meta;
      try { meta = JSON.parse(row.meta ?? '{}'); } catch { meta = {}; }
      const path = meta?.folder_proof?.path;
      if (id === work.id || !Array.isArray(path) || path.some(node => node?.id === work.id)) ids.add(id);
    }
    return { entries: [...ids].map(id => ['file', id]), page: rows.length === historyPageSize ? rows.at(-1).doc_uid : null };
  }

  return { enqueue, pick, pending, gap, advance, current, history };
}
