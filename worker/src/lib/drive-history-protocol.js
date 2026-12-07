// One reviewed scope and cursor codec for PC baseline and cloud continuation.
export const DRIVE_HISTORY_FORMAT='drive-history-v1';
export const DRIVE_HISTORY_BRIDGE='drive-pc-history-v1';
export const DRIVE_ORIGINS=['https://www.googleapis.com','https://oauth2.googleapis.com'];
export const DRIVE_FOLDER='application/vnd.google-apps.folder';
export const driveHistoryError=()=>Object.assign(new Error('Drive history is incomplete. Saved progress is retained.'),{code:'DRIVE_HISTORY_PENDING'});
export const driveId=x=>typeof x==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(x) && x!=='root';
export const driveToken=x=>typeof x==='string' && x.length>0 && x.length<=8192 && !/[\s\u0000-\u001f\u007f]/.test(x);
const keys=['root_folder_ids','exclude_file_ids','include_my_drive_root_files','exclude_paths','exclude_name_parts','private_path_prefixes'];
export function reviewedDriveScope(input) {
 const s=typeof input==='string'?JSON.parse(input):input;
 if(!s || Array.isArray(s) || typeof s!=='object' || Object.keys(s).some(k=>!keys.includes(k)) || !Array.isArray(s.root_folder_ids) || s.root_folder_ids.length>100 ||
 !s.root_folder_ids.every(x=>driveId(x)||x==='root') || new Set(s.root_folder_ids).size!==s.root_folder_ids.length ||
 s.include_my_drive_root_files!==undefined && typeof s.include_my_drive_root_files!=='boolean')throw driveHistoryError();
 const result={root_folder_ids:[...s.root_folder_ids],exclude_file_ids:s.exclude_file_ids??[],include_my_drive_root_files:s.include_my_drive_root_files??false,
 exclude_paths:s.exclude_paths??[],exclude_name_parts:s.exclude_name_parts??[],private_path_prefixes:s.private_path_prefixes??[]};
 if(!result.root_folder_ids.length && !result.include_my_drive_root_files)throw driveHistoryError();
 for(const k of ['exclude_file_ids','exclude_paths','exclude_name_parts','private_path_prefixes']) {
 if(!Array.isArray(result[k]) || result[k].length>1000 || !result[k].every(x=>k==='exclude_file_ids'?driveId(x):typeof x==='string' && x.length>0 && x.length<=256 && x===x.trim() && !/[\u0000-\u001f\u007f]/.test(x)) || new Set(result[k]).size!==result[k].length)throw driveHistoryError();
 }
 if(result.root_folder_ids.some(x=>result.exclude_file_ids.includes(x)) || JSON.stringify(result).length>10000)throw driveHistoryError();
 return result;
}
export function resolvedDriveRoots(scope,rootId) {
 if((scope.root_folder_ids.includes('root')||scope.include_my_drive_root_files) && !driveId(rootId))throw driveHistoryError();
 const roots=scope.root_folder_ids.map(id=>id==='root'?rootId:id);
 if(roots.some(id=>scope.exclude_file_ids.includes(id)) || scope.include_my_drive_root_files && scope.exclude_file_ids.includes(rootId))throw driveHistoryError();
 return [...new Set(roots)].sort();
}
export function driveRootsToWalk(scope,rootId) {
 const roots=resolvedDriveRoots(scope,rootId).map(id=>({id,shallow:false,page:null}));
 if(scope.include_my_drive_root_files && !roots.some(f=>f.id===rootId))roots.push({id:rootId,shallow:true,page:null});
 return roots.sort((a,b)=>a.id.localeCompare(b.id));
}
const parts=x=>String(x??'').replace(/\\/g,'/').split('/').map(x=>x.trim()).filter(Boolean);
export function driveScopeExcludes(scope,file,path) {
 const nodes=[...path].reverse(),full=nodes.flatMap(n=>parts(n.name)).concat(parts(file.name)).join('/').toLowerCase();
 return scope.exclude_file_ids.includes(file.id) || path.some(n=>scope.exclude_file_ids.includes(n.id)) ||
 scope.exclude_paths.some(x=>{const p=parts(x).join('/').toLowerCase();return p && (full===p || full.startsWith(p+'/'));}) ||
 [file,...path].some(n=>scope.exclude_name_parts.some(x=>String(n.name??'').toLowerCase().includes(x.toLowerCase()))) ||
 parts(full).some(x=>scope.private_path_prefixes.some(p=>x.startsWith(p.toLowerCase())));
}
export function validateDriveProof(scope,rootId,file,proof) {
 const roots=resolvedDriveRoots(scope,rootId);
 if(!driveId(file?.id) || file.trashed!==false || !Array.isArray(file.parents) || !file.parents.every(driveId) || typeof file.name!=='string' || typeof file.mimeType!=='string' || typeof file.version!=='string'||!/^\d{1,30}$/.test(file.version) ||
 !proof || !Array.isArray(proof.path) || !proof.path.length || proof.path.length>100 || !file.parents.includes(proof.path[0]?.id) ||
 proof.path.some((n,i)=>!driveId(n?.id) || typeof n.name!=='string' || !Array.isArray(n.parents) || !n.parents.every(driveId) || n.trashed!==false || n.mimeType!==DRIVE_FOLDER || typeof n.version!=='string'||!/^\d{1,30}$/.test(n.version) ||
 i<proof.path.length-1 && !n.parents.includes(proof.path[i+1]?.id)) ||
 new Set([file.id,...proof.path.map(n=>n.id)]).size!==proof.path.length+1 || proof.rootFolderId!==proof.path.at(-1).id ||
 !(roots.includes(proof.rootFolderId) || scope.include_my_drive_root_files && proof.path.length===1 && proof.rootFolderId===rootId && file.mimeType!==DRIVE_FOLDER) ||
 driveScopeExcludes(scope,file,proof.path))throw driveHistoryError();
 return [...proof.path].reverse().map(n=>n.name).filter(Boolean).join('/');
}
export function initialDriveHistoryCursor() {return JSON.stringify({v:1,phase:'anchor',epoch:1,sequence:0,anchor:null,feed:null,rootId:null,folder:null,pending:null,restart:0});}
export function parseDriveHistoryCursor(raw) {
 if(typeof raw!=='string' || raw.length>65536)throw driveHistoryError();const c=JSON.parse(raw);
 if(Object.keys(c).sort().join(',')!=='anchor,epoch,feed,folder,pending,phase,restart,rootId,sequence,v' || c.v!==1 ||
 !['anchor','walk','catchup','ready'].includes(c.phase) || !Number.isSafeInteger(c.epoch)||c.epoch<1 ||
 !Number.isSafeInteger(c.sequence)||c.sequence<0||c.sequence>Number.MAX_SAFE_INTEGER-1000 || !Number.isSafeInteger(c.restart)||c.restart<0 ||
 c.rootId!==null&&!driveId(c.rootId) || c.phase!=='anchor'&&(!driveToken(c.anchor)||!driveToken(c.feed)) ||
 c.phase==='anchor'&&[c.anchor,c.feed,c.folder,c.pending,c.rootId].some(x=>x!==null))throw driveHistoryError();
 const f=c.folder,p=c.pending;
 if(f!==null&&(!driveId(f.id)||typeof f.shallow!=='boolean'||f.page!==null&&!driveToken(f.page)) || c.phase==='walk'&&!f || c.phase!=='walk'&&f!==null ||
 p!==null&&(!['walk','catchup'].includes(c.phase)||!Array.isArray(p.ids)||!p.ids.length||p.ids.length>50||!p.ids.every(driveId)||new Set(p.ids).size!==p.ids.length||p.next!==null&&!driveToken(p.next)||typeof p.terminal!=='boolean'||typeof p.reconcile!=='boolean'))throw driveHistoryError();
 return c;
}
