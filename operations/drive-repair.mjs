/** Recover history after harmless account-wide removal signals. Never forget,
 * replace a change token, or treat absence from a provider listing as deletion.
 * All writes go through the ordinary scoped, retained-revision entry boundary.
 */
import { validDriveChangeId } from '../connectors/google-drive.mjs';

const REMOVAL_REASONS = new Set(['trashed', 'removed_or_access_lost', 'source_policy',
  'left_configured_roots', 'legacy_owner_review', 'folder_change_needs_descendant_review']);
const MAX_FOLDERS = 100000;
// The most folder pages one wide first-load turn may list.
const WIDE_PAGES = 100;

export function requestDriveRepair(state, policyFingerprint) {
  if (state.drive_repair && state.drive_repair.policy_fingerprint === policyFingerprint &&
      state.drive_repair.phase !== 'done') return;
  state.drive_repair = { version: 1, policy_fingerprint: policyFingerprint, phase: 'held',
    held_cursor: '', folders: null, seen_folders: [], pending_folders: [], scanned: 0, prepared: 0, set_aside: 0 };
}

export function driveRepairPending(state) {
  return Boolean(state.drive_repair && state.drive_repair.phase !== 'done');
}

function unheldDecisions(state, sourceName) {
  return Object.entries(state.drive_pending_removals || {}).filter(([uid, decision]) =>
    uid === `${sourceName}:${decision?.id}` && validDriveChangeId(decision.id) &&
    REMOVAL_REASONS.has(decision.reason) && !state.done?.[uid] && !state.drive_accepted_parts?.[uid] &&
    !state.drive_restore_pending?.[uid] && !state.ingest_pending_families?.[uid]);
}

export function pendingDriveDecisionChecks(state, sourceName) {
  return new Set(unheldDecisions(state, sourceName).filter(([,decision])=>
    decision.stored_verified !== true && decision.reason !== 'legacy_owner_review').map(([uid])=>uid));
}

export async function reconcileDriveRemovalDecisions({ state, sourceName, policyFingerprint,
  readStoredFamilies, save, expired = () => false, maxEntries = 97, checked = new Set() }) {
  if (typeof readStoredFamilies !== 'function' || expired()) return false;
  const candidates = unheldDecisions(state, sourceName).filter(([,decision])=>!checked.has(decision));
  // Rotate admission before the read. An unavailable prefix must not starve
  // later decisions, and failed/unknown inventory is never proof of absence.
  const ordered = candidates.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  const after = ordered.findIndex(([uid]) => uid > (state.drive_removal_recheck_after || ''));
  const start = after < 0 ? 0 : after;
  const batch = [...ordered.slice(start), ...ordered.slice(0, start)].slice(0, maxEntries);
  if (!batch.length) return false;
  for (const [,decision] of batch) checked.add(decision);
  state.drive_removal_recheck_after = batch.at(-1)[0]; save();
  const stored = await readStoredFamilies(batch.map(([uid]) => uid));
  if (!(stored instanceof Set)) throw new Error('Drive removal inventory was incomplete; every decision was retained.');
  for (const [uid, decision] of batch) {
    // Assign the row again after changing it, so a journaled save sees it.
    if (stored.has(uid)) { decision.stored_verified = true; state.drive_pending_removals[uid] = decision; continue; }
    delete decision.stored_verified;
    state.drive_pending_removals[uid] = decision;
    // This very walk already checked a policy-excluded non-folder. Repeating
    // its completed walk would rediscover the same exclusion forever. Exact
    // stored absence is still mandatory before settling the bookkeeping.
    const coveredByRepair = decision.reason === 'source_policy' && decision.repair_observation === true &&
      state.drive_repair?.policy_fingerprint === policyFingerprint;
    // An exact file-only exclusion with verified stored absence has no
    // descendants or missing content to search for in a folder walk.
    if (!coveredByRepair && !(decision.reason === 'source_policy' && decision.exact_file_exclusion === true))
      requestDriveRepair(state, policyFingerprint);
    if (decision.reason === 'folder_change_needs_descendant_review') {
      // A folder identity is not its descendants. Audit EVERY held family
      // before settling this bookkeeping entry; real descendants receive their
      // own review decisions through the normal current-metadata path.
      if (!state.drive_repair.pending_folders.includes(uid)) state.drive_repair.pending_folders.push(uid);
    } else {
      delete state.drive_pending_removals[uid];
      if (state.drive_failures?.[uid]?.code === 'file_unavailable') {
        delete state.drive_failures[uid];
        delete state.skipped?.[uid];
      }
    }
  }
  save();
  return true;
}

export function validateDriveRepairCheckpoint(repair) {
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const offset = (value, length) => Number.isSafeInteger(value) && value >= 0 && value <= length;
  const uid = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}:[\x21-\x7e]{1,250}$/.test(value);
  const token = value => value === undefined || value === null || typeof value === 'string' &&
    value.length > 0 && value.length <= 8192 && value.trim() === value;
  if (!record(repair) || repair.version !== 1 || !['held','walk','done'].includes(repair.phase) ||
      typeof repair.policy_fingerprint !== 'string' || !repair.policy_fingerprint ||
      !Array.isArray(repair.seen_folders) || !Array.isArray(repair.pending_folders) ||
      repair.seen_folders.some(id=>!validDriveChangeId(id)) || repair.pending_folders.some(value=>!uid(value)) ||
      !['scanned','prepared','set_aside'].every(key=>Number.isSafeInteger(repair[key]) && repair[key]>=0) ||
      (repair.held_cursor !== null && typeof repair.held_cursor !== 'string') ||
      (repair.folders !== null && !Array.isArray(repair.folders)) ||
      repair.folders?.some(folder=>!record(folder) || !validDriveChangeId(folder.id) || typeof folder.shallow !== 'boolean' ||
        !token(folder.page_token) || folder.tokens !== undefined && (!Array.isArray(folder.tokens) || folder.tokens.some(value=>!token(value)))) ||
      (repair.page !== undefined && (!record(repair.page) || !Array.isArray(repair.page.files) || repair.page.files.length>50 ||
        !offset(repair.page.offset,repair.page.files.length) || !token(repair.page.nextToken) || !repair.folders?.length ||
        repair.page.files.some(file=>!record(file) || !validDriveChangeId(file.id) || !Array.isArray(file.parents) || file.parents.some(id=>!validDriveChangeId(id))))) ||
      (repair.held_page !== undefined && (!record(repair.held_page) || !Array.isArray(repair.held_page.uids) ||
        repair.held_page.uids.length>1000 || repair.held_page.uids.some(value=>!uid(value)) ||
        !offset(repair.held_page.offset,repair.held_page.uids.length) || !token(repair.held_page.next_cursor))) ||
      repair.seen_folders.length > MAX_FOLDERS || (repair.folders?.length || 0) > MAX_FOLDERS)
    throw new Error('Drive repair checkpoint is invalid; preserve it for review.');
}

function commitRepair(repair, save, change) {
  const before = structuredClone(repair);
  try { change(); save(); }
  catch (error) {
    for (const key of Object.keys(repair)) delete repair[key];
    Object.assign(repair, before);
    throw error;
  }
}

export async function runDriveRepair({ drive, getToken, state, sourceName, policy, policyFingerprint,
  process, readStoredPage, save, now, deadlineAt, stopped = () => false, maxFiles = 50, maxPages = 2 }) {
  const repair = state.drive_repair;
  if (!repair) return;
  validateDriveRepairCheckpoint(repair);
  if (repair.phase === 'done') return;
  // A changed policy restarts only this additive obligation. The feed token,
  // accepted revisions, owner choices and every real review remain intact.
  if (repair.policy_fingerprint !== policyFingerprint) {
    state.drive_repair = null; requestDriveRepair(state, policyFingerprint); save(); return;
  }
  let files = 0, pages = 0;
  const within = () => !stopped() && files < maxFiles && pages < maxPages && now() < deadlineAt;
  while (within() && repair.phase === 'held') {
    if (!repair.held_page) {
      const page = await readStoredPage(repair.held_cursor);
      if (!(page?.families instanceof Set) || (page.nextCursor !== null &&
          (typeof page.nextCursor !== 'string' || page.nextCursor <= repair.held_cursor ||
            page.nextCursor !== [...page.families].at(-1)))) throw new Error('Drive held-family repair inventory is incomplete.');
      const uids = [...page.families];
      if (uids.length > 1000 || uids.some((uid,i) => typeof uid !== 'string' || !uid.startsWith(`${sourceName}:`) ||
          !validDriveChangeId(uid.slice(sourceName.length+1)) || uid <= (uids[i-1] ?? repair.held_cursor)))
        throw new Error('Drive held-family repair inventory is invalid.');
      commitRepair(repair,save,()=>{repair.held_page = { uids, next_cursor: page.nextCursor, offset: 0 };});
      pages++;
    }
    const page = repair.held_page;
    while (!stopped() && page.offset < page.uids.length && files < maxFiles && now() < deadlineAt) {
      const uid = page.uids[page.offset];
      await process({fileId:uid.slice(sourceName.length+1)}, {recovery:true, repair:true});
      files++; commitRepair(repair,save,()=>{page.offset++;});
    }
    if (page.offset < page.uids.length) return;
    const pending = {...state.drive_pending_removals};
    try { commitRepair(repair,save,()=>{
      repair.held_cursor = page.next_cursor; delete repair.held_page;
      if (page.next_cursor === null) {
        for (const uid of repair.pending_folders) if (state.drive_pending_removals?.[uid]?.reason === 'folder_change_needs_descendant_review')
          delete state.drive_pending_removals[uid];
        repair.pending_folders = []; repair.phase = 'walk';
        repair.folders = [...new Set(policy.rootFolderIds || [])].map(id=>({id,shallow:false}));
        if (policy.includeMyDriveRootFiles) repair.folders.push({id:'root',shallow:true});
        repair.seen_folders = repair.folders.map(folder=>folder.id);
      }
    }); } catch (error) {state.drive_pending_removals = pending; throw error;}
  }
  if (repair.phase !== 'walk') return;
  await walkDriveFolders({drive,getToken,repair,policy,process,save,now,deadlineAt,stopped,maxFiles:maxFiles-files,maxPages:maxPages-pages});
  if (!repair.folders.length) commitRepair(repair,save,()=>{
    repair.phase = 'done'; repair.completed_at = new Date(now()).toISOString();
    repair.selfcheck_pending = true;
  });
}

async function walkDriveFolders({drive,getToken,repair,policy,process,save,now,deadlineAt,maxFiles,maxPages,inventory,stopped,wide = false}) {
  const seen = new Set(repair.seen_folders);
  let files = 0, pages = 0, extra = false;
  // Wide: past the ordinary limits a turn only lists pages, enters folders and
  // passes files the Brain already holds. A file that needs a read or a save
  // keeps the ordinary limits, so it waits for the next turn.
  const within = () => files < maxFiles && pages < maxPages;
  while (!stopped() && repair.folders.length && (within() || wide && pages < WIDE_PAGES) && now() < deadlineAt) {
    if (!within()) extra = true;
    const folder = repair.folders[0];
    if (!repair.page) {
      // Do not follow a queued folder after it moves outside approved scope.
      const current = await drive.getFileMetadata(getToken, folder.id, {deadlineAt, now});
      // A child can enter Trash between listing its parent and visiting it.
      // Retire only that traversal, never a selected root or a stored copy.
      if (current?.id === folder.id && current.mimeType === drive.FOLDER_MIME && current.trashed === true &&
          folder.id !== 'root' && !policy.rootFolderIds?.includes(folder.id)) {
        commitRepair(repair, save, () => repair.folders.shift());
        continue;
      }
      if (!current?.id || (folder.id !== 'root' && current.id !== folder.id) || current.trashed || current.mimeType !== drive.FOLDER_MIME)
        throw new Error('A Drive repair folder is unavailable; the saved page was retained.');
      if (!folder.shallow) {
        const scope = await drive.changeScope(getToken, current, {...policy, metadata:new Map(),opts:{deadlineAt,now}});
        if (scope.unresolved) throw new Error('A Drive repair folder scope could not be proved.');
        if (scope.excludedAncestor || drive.exclusionReason?.(current, '', policy) ||
            (!scope.inScope && !(policy.rootFolderIds || []).includes(folder.id))) {
          commitRepair(repair,save,()=>repair.folders.shift()); continue;
        }
      }
      const page = await drive.listFolderPage(getToken, {folderId:folder.id,pageToken:folder.page_token,
        pageSize:50,opts:{deadlineAt,now}});
      commitRepair(repair,save,()=>{repair.page = {...page,offset:0};}); pages++;
    }
    const page = repair.page;
    const stored = inventory && await inventory(page.files.slice(page.offset).filter(file => file.mimeType !== drive.FOLDER_MIME), deadlineAt);
    while (!stopped() && page.offset < page.files.length && (files < maxFiles || wide) && now() < deadlineAt) {
      const file = page.files[page.offset];
      const past = extra || files >= maxFiles;
      // One indexed inventory reply proves this entire contiguous run.
      // Commit it together, stopping before any folder or unproved item.
      if (file.mimeType !== drive.FOLDER_MIME && stored?.has(file.id)) {
        let count = 1;
        while ((wide || files + count < maxFiles) && page.offset + count < page.files.length) {
          const next = page.files[page.offset + count];
          if (next.mimeType === drive.FOLDER_MIME || !stored.has(next.id)) break;
          count++;
        }
        commitRepair(repair,save,()=>{
          repair.scanned += count;
          repair.prepared += count;
          page.offset += count;
        });
        files += count;
        continue;
      }
      if (!(folder.shallow && file.mimeType === drive.FOLDER_MIME)) {
        if (past && file.mimeType !== drive.FOLDER_MIME) return;
        const outcome = await process({fileId:file.id,file}, {recovery:true,repair:true,firstLoad:Boolean(inventory),deadlineAt});
        // A deferred file has its own durable retry. A folder retry alone
        // cannot account for unvisited descendants, so keep its walk position.
        if (file.mimeType === drive.FOLDER_MIME && outcome?.deferred) return;
        const descend = file.mimeType === drive.FOLDER_MIME && !seen.has(file.id) &&
          outcome?.descend !== false && (!inventory || outcome?.descend);
        commitRepair(repair,save,()=>{
          if (descend) {
            if (seen.size >= MAX_FOLDERS) throw new Error('Drive repair reached its folder limit; existing documents were retained.');
            repair.seen_folders.push(file.id);
            repair.folders.push({id:file.id,shallow:false});
          }
          repair.scanned++;
          if (outcome?.prepared) repair.prepared++;
          if (outcome?.setAside) repair.set_aside++;
          page.offset++;
        });
        if (descend) seen.add(file.id);
      } else {
        commitRepair(repair,save,()=>{page.offset++;});
      }
      files++;
    }
    if (page.offset < page.files.length) return;
    if (page.nextToken && (page.nextToken === folder.page_token || folder.tokens?.includes(page.nextToken)))
      throw new Error('Drive repair repeated a provider page token; its checkpoint was retained.');
    commitRepair(repair,save,()=>{if (page.nextToken) {
      folder.tokens ||= [];
      folder.tokens.push(page.nextToken); folder.page_token = page.nextToken;
    } else repair.folders.shift();
      delete repair.page;
    });
  }
}

export function syncDriveFirstLoad(state, policy, save) {
  const deep = [...new Set(policy.rootFolderIds || [])];
  const selections = deep.map(id => ({id,shallow:false}));
  if (policy.includeMyDriveRootFiles && !deep.includes('root')) selections.push({id:'root',shallow:true});
  const previous = state.drive_first_load;
  const next = selections.map(folder => previous?.find(root => root.id === folder.id && root.shallow === folder.shallow) ?? {
    ...folder, walk: {version:1,policy_fingerprint:'first_load',phase:'walk',held_cursor:null,pending_folders:[],
      folders:[folder],seen_folders:[folder.id],scanned:0,prepared:0,set_aside:0},
  });
  if ((!previous && !next.length) || (previous?.length === next.length && next.every((root,i) => root === previous[i]))) return;
  state.drive_first_load = next;
  try { save(); } catch (error) { state.drive_first_load = previous; throw error; }
}

export function driveFirstLoadProgress(state) {
  const total = state.drive_first_load?.length || 0;
  return total ? { complete:state.drive_first_load.filter(root => !root.walk).length, total,
    checked:state.drive_first_load.reduce((sum,root) => sum + (root.walk?.scanned ?? root.checked ?? 0),0) } : null;
}

export async function runDriveFirstLoad({drive,getToken,state,sourceName,policy,process,readStoredFamilies,save,now,
  deadlineAt,maxFiles,maxPages,stopped = () => false,wide = false}) {
  const root = state.drive_first_load?.find(root => root.walk);
  if (!root || now() >= deadlineAt) return;
  const walk = root.walk;
  validateDriveRepairCheckpoint(walk);
  const inventory = async (files, deadlineAt) => {
    const uids = files.map(file => `${sourceName}:${file.id}`);
    const stored = uids.length ? await readStoredFamilies(uids, {deadlineAt}) : new Set();
    if (!(stored instanceof Set)) throw new Error('Drive first-load inventory is incomplete.');
    return new Set([...stored].map(uid => uid.slice(sourceName.length + 1)));
  };
  await walkDriveFolders({drive,getToken,repair:walk,policy,process,save,now,deadlineAt,maxFiles,maxPages,inventory,stopped,wide});
  if (!walk.folders.length) {
    delete root.walk;
    root.checked = walk.scanned;
    try { save(); } catch (error) { delete root.checked; root.walk = walk; throw error; }
  }
}
