/** Owner-only admission for ordinary local Drive loaders, including another computer. */
import { openWriter, commit, prepare, WritePaused, StaleEpoch, DeadlinePassed, RevisionConflict, IdempotencyConflict } from './commit-boundary.js';
import { jsonResponse, privateNoStore } from './core.js';
import { driveAccountIdOK, DRIVE_BINDING_MESSAGES } from './drive-account-identity.js';
const reply=(body,status=200)=>privateNoStore(jsonResponse(body,status));
const refuse = code => reply({error:code,message:DRIVE_BINDING_MESSAGES[code]},409);
const localSource = `NOT EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind<>'drive')
            AND NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?1)`;

export async function handleDriveSourceAccount(env,request) {
  let body;
  try { body=await request.json(); } catch { return reply({error:'invalid_drive_identity'},400); }
  if(!body || Object.keys(body).some(k=>!['source','account_id','grant_generation','legacy_original'].includes(k)) ||
      body.legacy_original!==undefined && typeof body.legacy_original!=='boolean' ||
      typeof body.source!=='string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.source) ||
      body.source==='owner-notes' || !driveAccountIdOK(body.account_id) ||
      !Number.isSafeInteger(body.grant_generation) || body.grant_generation<1) return reply({error:'invalid_drive_identity'},400);
  const {source,account_id,grant_generation}=body;
  try {
    const known=await env.DB.prepare('SELECT account_id,grant_generation FROM drive_source_accounts WHERE source=?').bind(source).first();
    if(known && known.account_id!==account_id) return refuse('drive_account_mismatch');
    if(known?.grant_generation>grant_generation) return refuse('drive_binding_revision_conflict');
    const writer=await openWriter(env,{family:'ingest',writeClass:'record'});
    // Exact repeats are read-only, including bindings with a legacy random order-1 receipt.
    if(known?.grant_generation!==grant_generation) {
      const id=JSON.stringify(['drive-account',source,account_id,grant_generation]);
      await commit(env,writer,{writeClass:'record',identity:{kind:'drive-account',id:source},
        revision:{id,order:grant_generation},idempotencyKey:id,statements:[
          // This source/ownership decision shares the identity write transaction.
          // An enrolled source must use its fenced cloud or laptop bridge.
          prepare(`INSERT INTO drive_source_accounts(source,account_id,grant_generation)
            VALUES(CASE WHEN ${localSource}
              AND NOT EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?1 AND account_id<>?2)
              AND (?4 OR EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?1) OR
                (NOT EXISTS(SELECT 1 FROM sources WHERE name=?1 AND sync_cursor IS NOT NULL)
                 AND NOT EXISTS(SELECT 1 FROM documents WHERE source=?1)))
              THEN ?1 ELSE json_extract('{}','drive-identity-fence') END,?2,?3)
            ON CONFLICT(source) DO UPDATE SET grant_generation=excluded.grant_generation
            WHERE drive_source_accounts.account_id=excluded.account_id
              AND drive_source_accounts.grant_generation<excluded.grant_generation`).bind(source,account_id,grant_generation,Number(body.legacy_original===true)),
        ]});
    }
    const saved=await env.DB.prepare(`SELECT account_id,grant_generation FROM drive_source_accounts
      WHERE source=?1 AND ${localSource}`).bind(source).first();
    if(saved && saved.account_id!==account_id) return refuse('drive_account_mismatch');
    if(saved?.grant_generation!==grant_generation) return refuse('drive_binding_readback_unverified');
    return reply({source,bound:true,account_id,grant_generation});
  } catch (error) {
    if(error instanceof RevisionConflict || error instanceof IdempotencyConflict) return refuse('drive_binding_revision_conflict');
    if(error instanceof WritePaused) return refuse('drive_binding_write_paused');
    if(error instanceof StaleEpoch) return refuse('drive_binding_stale_epoch');
    if(error instanceof DeadlinePassed) return refuse('drive_binding_deadline');
    return refuse('drive_binding_storage');
  }
}
