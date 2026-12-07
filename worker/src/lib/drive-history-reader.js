import {driveHistoryError,driveId,driveToken,DRIVE_FOLDER,resolvedDriveRoots,driveScopeExcludes} from './drive-history-protocol.js';
import {driveReadOnlyScope} from './cloud-drive-reader.js';
const FIELDS='id,name,mimeType,parents,trashed,version,modifiedTime,createdTime,size,md5Checksum,webViewLink';
function metadataOK(f,id) {return f && (id==='root'?driveId(f.id):f.id===id) && driveId(f.id) && typeof f.name==='string' && typeof f.mimeType==='string' && typeof f.trashed==='boolean' && typeof f.version==='string' && /^\d{1,30}$/.test(f.version) &&
 (Array.isArray(f.parents)&&f.parents.every(driveId) || f.mimeType===DRIVE_FOLDER&&f.parents===undefined);}
const canonical=f=>({...f,parents:f.parents??[]});
export function createDriveHistoryReader({readToken,extract,now=Date.now}={}) {
 async function request(path,params,budget) {
 const token=await readToken({budget});if(!token?.access_token || token.expires_at<=now() || !driveReadOnlyScope(token.scope))throw driveHistoryError();
 const u=new URL('https://www.googleapis.com/drive/v3'+path);u.search=new URLSearchParams(params);
 const r=await budget.request(u.href,{headers:{Authorization:'Bearer '+token.access_token}},{metadata:true});
 if(!r.ok) {
 let reason=null;if(r.status===403){try{reason=(await r.json()).error?.errors?.[0]?.reason;}catch{}}
 throw Object.assign(driveHistoryError(),{status:r.status,retryAfter:r.headers.get('Retry-After'),fileUnavailable:r.status===403 && !['rateLimitExceeded','userRateLimitExceeded'].includes(reason)});
 }
 return r.json();
 }
 async function metadata(id,budget) {const f=await request('/files/'+id,{fields:FIELDS,supportsAllDrives:'true'},budget);if(!metadataOK(f,id))throw driveHistoryError();return canonical(f);}
 async function resolveRoot(budget) {const f=await metadata('root',budget);if(f.mimeType!==DRIVE_FOLDER||f.trashed||f.parents.length)throw driveHistoryError();return f.id;}
 async function account(budget) {const r=await request('/about',{fields:'user(permissionId)'},budget);if(!driveId(r.user?.permissionId))throw driveHistoryError();return r.user.permissionId;}
 async function proof(file,scope,rootId,budget) {
 const roots=resolvedDriveRoots(scope,rootId),queue=file.parents.map(id=>({id,path:[]}));let count=0,unavailable=false;
 while(queue.length) {
 const {id,path}=queue.shift();if(++count>100 || id===file.id || path.some(n=>n.id===id))throw driveHistoryError();
 let node;try{node=await metadata(id,budget);}catch(e){if(e.status===404||e.fileUnavailable){unavailable=true;continue;}throw e;}
 if(node.mimeType!==DRIVE_FOLDER)throw driveHistoryError();if(node.trashed)continue;
 if(node.id===rootId)node={...node,name:''};
 const next=[...path,node];
 const allRoots=roots.length>0&&next.filter(n=>roots.includes(n.id)).length===roots.length;
 const shallow=scope.include_my_drive_root_files&&next.length===1&&id===rootId&&file.mimeType!==DRIVE_FOLDER;
 if(allRoots||shallow) {
 const selected=allRoots?next.slice(0,next.findLastIndex(n=>roots.includes(n.id))+1):next;
 return driveScopeExcludes(scope,file,selected)?{excluded:true}:{rootFolderId:selected.at(-1).id,path:selected};
 }
 if(!node.parents.length) {
 const highest=next.findLastIndex(n=>roots.includes(n.id));
 const selected=highest>=0?next.slice(0,highest+1):scope.include_my_drive_root_files&&next.length===1&&id===rootId&&file.mimeType!==DRIVE_FOLDER?next:null;
 if(selected)return driveScopeExcludes(scope,file,selected)?{excluded:true}:{rootFolderId:selected.at(-1).id,path:selected};
 } else for(const parent of node.parents)queue.push({id:parent,path:next});
 }
 if(unavailable)return {blocked:true};return {excluded:true};
 }
 const read=async({operation,cursor:c,scope,budget,id,source='drive'})=>{
 if(operation==='anchor') {
 const rootId=scope.root_folder_ids.includes('root')||scope.include_my_drive_root_files?await resolveRoot(budget):null;
 const r=await request('/changes/startPageToken',{supportsAllDrives:'true'},budget);if(!driveToken(r.startPageToken))throw driveHistoryError();
 return {token:r.startPageToken,rootId};
 }
 if(operation==='walk') {
 budget.page();const f=c.folder;let before;try{before=await metadata(f.id,budget);}catch(e){if(e.status===404||e.fileUnavailable)return {unavailable:true};throw e;}if(before.trashed||before.mimeType!==DRIVE_FOLDER)return {unavailable:true};
 let r;try{r=await request('/files',{q:`'${f.id}' in parents and trashed = false`,pageSize:'50',fields:`nextPageToken,incompleteSearch,files(${FIELDS})`,supportsAllDrives:'true',includeItemsFromAllDrives:'true',...(f.page?{pageToken:f.page}:{})},budget);}
 catch(e){if(f.page && [400,410].includes(e.status))return {reset:true};if(e.status===404||e.fileUnavailable)return {unavailable:true};throw e;}
 if(r.incompleteSearch===true || !Array.isArray(r.files)||r.files.length>50||r.files.some(x=>!metadataOK(x,x?.id)||!x.parents?.includes(f.id)||x.trashed))throw driveHistoryError();
 let after;try{after=await metadata(f.id,budget);}catch(e){if(e.status===404||e.fileUnavailable)return {unavailable:true};throw e;}if(JSON.stringify(before)!==JSON.stringify(after))throw driveHistoryError();
 return {files:r.files.map(canonical),next:r.nextPageToken??null};
 }
 if(operation==='changes') {
 budget.page();const r=await request('/changes',{pageToken:c.feed,pageSize:'50',includeRemoved:'true',supportsAllDrives:'true',includeItemsFromAllDrives:'true',fields:`nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS}))`},budget);
 if(!Array.isArray(r.changes)||r.changes.length>50 || r.changes.some(e=>!driveId(e?.fileId)||e.removed!==true&&!metadataOK(e.file,e.fileId)) || Object.hasOwn(r,'nextPageToken')===Object.hasOwn(r,'newStartPageToken'))throw driveHistoryError();
 return {changes:r.changes,next:r.nextPageToken??r.newStartPageToken,terminal:!Object.hasOwn(r,'nextPageToken')};
 }
 if(scope.exclude_file_ids.includes(id))return {outcome:'excluded'};
 let file;try{file=await metadata(id,budget);}catch(e){if(e.status===404||e.fileUnavailable)return {outcome:'blocked',reason:e.status===404?'file_unavailable':'permission_denied'};throw e;}
 if(file.trashed)return {outcome:'blocked',reason:'trashed'};
 const p=await proof(file,scope,c.rootId,budget);
 if(p.excluded)return {outcome:'excluded'};if(p.blocked)return {outcome:'blocked',reason:'permission_denied'};
 const path=[...p.path].reverse().map(n=>n.name).filter(Boolean).join('/');
 const result=await extract(file,{source,scope,rootId:c.rootId,proof:p,path,budget,readToken});
 let latest;try{latest=await metadata(id,budget);}catch(e){if(e.status===404||e.fileUnavailable)return {outcome:'blocked',reason:'current_state_unverified'};throw e;}
 const fresh=await proof(latest,scope,c.rootId,budget);
 if(JSON.stringify(file)!==JSON.stringify(latest)||JSON.stringify(p)!==JSON.stringify(fresh))throw driveHistoryError();
 return result?.envelope?{outcome:'loaded',envelope:result.envelope,file,proof:p}:{outcome:'blocked',reason:result?.reason??'extraction_incomplete'};
 };
 read.account=account;read.resolveRoot=resolveRoot;return read;
}
