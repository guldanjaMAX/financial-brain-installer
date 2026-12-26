import { localDriveScopeReceipt } from './drive-scope-receipt.mjs';
import { driveId, driveToken } from '../worker/src/lib/drive-history-protocol.js';

// A separate, requested metadata walk. It cannot write a file, move the
// feed token, settle a removal or reuse a partially checked folder.
export async function verifyDriveHistory({ drive, getToken, state, policy, sourceName,
  policyFingerprint, readPolicy = policyFingerprint, scannerFingerprint, readStoredInventory, readFamily, readParts,
  deadlineAt, now, assertOwned }) {
  const cut = state.drive_progress_recheck?.database;
  if (!cut || !state.drive_progress_recheck.complete || !scannerFingerprint ||
      !localDriveScopeReceipt({policy, policyFingerprint, state}) || !driveToken(state.sync_token) || state.drive_change_page ||
      [state.drive_pending_removals, state.drive_failures, state.drive_restore_pending,
        state.ingest_pending_families].some(map => Object.keys(map || {}).length)) return 0;
  const opts = { deadlineAt, now };
  const metadata = new Map();
  const queue = policy.rootFolderIds.map(id => ({id, shallow:false}));
  if (policy.includeMyDriveRootFiles && !policy.rootFolderIds.includes('root'))
    queue.push({id:'root', shallow:true});
  const documents = new Map();
  const visited = new Set();
  let pages = 0;
  for (const {id,shallow} of queue) {
    assertOwned?.();
    if ((!driveId(id) && id !== 'root') || now() >= deadlineAt) return 0;
    const folder = await drive.getFileMetadata(getToken,id,opts);
    if (!driveId(folder?.id) || (id !== 'root' && folder.id !== id) ||
        folder.mimeType !== drive.FOLDER_MIME || folder.trashed !== false) return 0;
    if (visited.has(folder.id)) continue;
    visited.add(folder.id);
    const tokens = new Set();
    let pageToken = null;
    do {
      if (++pages > 100000 || now() >= deadlineAt || tokens.has(pageToken)) return 0;
      tokens.add(pageToken);
      const page = await drive.listFolderPage(getToken, {folderId:folder.id, pageToken, opts});
      if (!Array.isArray(page?.files) || page.incompleteSearch ||
          (page.nextToken !== null && !driveToken(page.nextToken))) return 0;
      pageToken = page.nextToken;
      for (const item of page.files) {
        if (!driveId(item?.id) || typeof item.name !== 'string' || !item.name || typeof item.mimeType !== 'string' || !item.mimeType || item.trashed !== false ||
            !Array.isArray(item.parents) || item.parents.length !== 1 || item.parents[0] !== folder.id) return 0;
        if (shallow && item.mimeType === drive.FOLDER_MIME) continue;
        const scope = await drive.changeScope(getToken, item, {...policy, metadata, opts});
        if (!scope.inScope || scope.unresolved || scope.excludedAncestor || scope.parentId !== folder.id) return 0;
        const path = drive.folderPathFor(item, scope.folders);
        if (drive.exclusionReason(item, path, policy)) return 0;
        if (item.mimeType === drive.FOLDER_MIME) {
          if (queue.length >= 100000) return 0;
          queue.push({id:item.id, shallow:false});
          continue;
        }
        const uid = sourceName + ':' + item.id;
        const version = drive.driveVersion(item, path);
        const proof = state.drive_accepted_parts?.[uid];
        const scanned = state.drive_scanned_versions?.[uid];
        if (!Number.isFinite(Date.parse(item.modifiedTime)) || documents.has(uid) ||
            state.done[uid] !== version || proof?.revision !== version ||
            proof.policy_fingerprint !== readPolicy || proof.parts?.length !== 1 ||
            proof.parts[0].source_id !== item.id || (state.credential_scanner_fingerprint !== scannerFingerprint &&
              (scanned?.version !== version || scanned.fingerprint !== scannerFingerprint))) return 0;
        documents.set(uid, proof);
      }
    } while (pageToken !== null);
  }
  if (!documents.size || now() >= deadlineAt) return 0;
  const stored = await readStoredInventory(opts);
  if (stored.malformedIdentities?.size !== 0 || stored.families?.size !== documents.size) return 0;
  for (const [uid,proof] of documents) {
    assertOwned?.();
    if (!stored.families.has(uid) || now() >= deadlineAt || !await readFamily(proof.parts[0].source_id)) return 0;
    // readCurrentIngestParts returns only exact hash, geometry and chunk matches.
    const current = await readParts(proof);
    if (current?.parts.length !== 1 || current.database.instance !== cut.instance ||
        current.database.nonce !== cut.nonce || current.database.generation !== cut.generation) return 0;
  }
  const end = await drive.listChangePage(getToken, state.sync_token, opts);
  assertOwned?.();
  return now() < deadlineAt && end.terminal === true && driveToken(end.nextToken) && Array.isArray(end.changes) && !end.changes.length
    ? documents.size : 0;
}
