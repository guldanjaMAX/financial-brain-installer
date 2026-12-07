import {readDriveAccountId,driveAccountIdOK} from '../worker/src/lib/drive-account-identity.js';
import {createLaptopRefreshBridge} from './laptop-refresh-bridge.mjs';
import {createDriveProducer,parseDriveScope,DRIVE_CURSOR_FORMAT,sameDriveProgress} from '../worker/src/lib/drive-refresh.js';
import {loadTokensReadOnly,SCOPES,TOKEN_URL} from '../connectors/google-auth.mjs';
const incomplete=()=>{throw new Error('Drive laptop refresh is incomplete; its saved checkpoint is retained.');};

// Open the already-declared local store only AFTER the authoritative laptop
// claim. No sign-in, browser, Keychain fallback, persistent token copy or log.
// The one token exchange uses the same bounded request/byte/time budget.
export function localDriveTokenReader({manifest,loadStore=loadTokensReadOnly,now=Date.now}={}) {
  let cached;
  return async ({budget})=>{
    if(cached && cached.expires_at>now()+60000)return cached;
    const store=loadStore({backend:manifest.operations?.google_token_store??'auto'}).google;
    if(!store?.refresh_token || !store.client_id || !Array.isArray(store.scopes) ||
      !store.scopes.includes('drive') || store.scopes.some(s=>!['drive','gmail'].includes(s)))incomplete();
    const body=new URLSearchParams({grant_type:'refresh_token',client_id:store.client_id,refresh_token:store.refresh_token});
    if(store.client_secret)body.set('client_secret',store.client_secret);
    const response=await budget.request(TOKEN_URL,{method:'POST',body},{metadata:true});
    if(!response.ok)incomplete();
    const result=await response.json();
    if(typeof result.access_token!=='string' || !Number.isSafeInteger(result.expires_in) || result.expires_in<1 || result.expires_in>86400)incomplete();
    const scope=result.scope??store.scopes.map(s=>SCOPES[s]).join(' ');
    const accountId=await readDriveAccountId(result.access_token,(url,opts)=>budget.request(url,opts,{metadata:true}));
    if(store.drive_account_id && store.drive_account_id!==accountId)incomplete();
    cached={access_token:result.access_token,scope,expires_at:now()+result.expires_in*1000,drive_account_id:accountId,grant_generation:store.grant_generation};
    return cached;
  };
}

export function createConfiguredDriveBridge({manifest,client,state,readToken,transport,now=Date.now,limits,loadStore}={}) {
  if(state.kind!=='drive' || state.cursorFormat!==DRIVE_CURSOR_FORMAT || state.bridgeVersion!==DRIVE_CURSOR_FORMAT)return null;
  const config=manifest.corpora?.google_drive;
  if(!config || config.exclude_file_ids_file)incomplete();
  // Unsupported private/path policies hold; they never become a wider scope.
  const scope=parseDriveScope(JSON.stringify({root_folder_ids:config.root_folder_ids,
    exclude_file_ids:config.exclude_file_ids??[],include_my_drive_root_files:config.include_my_drive_root_files??false,
    exclude_paths:config.exclude_paths??[],exclude_name_parts:config.exclude_name_parts??[],
    private_path_prefixes:manifest.safety?.private_path_prefixes??[]}));
  let bound;try{bound=JSON.parse(state.binding);}catch{incomplete();}
  if(bound?.v!==2 || !driveAccountIdOK(bound.account_id))incomplete();
  const acquire=readToken??localDriveTokenReader({manifest,loadStore,now});
  let verified;
  const accountToken=async ({budget})=>{
    const token=await acquire({budget});
    if(token!==verified) {
      const id=await readDriveAccountId(token?.access_token,(url,opts)=>budget.request(url,opts,{metadata:true}));
      if(id!==bound.account_id)incomplete();verified=token;
    }
    return token;
  };
  const producer=createDriveProducer({source:state.source,scope,
    readToken:accountToken,now});
  const adapter={binding:state.binding,cursorFormat:DRIVE_CURSOR_FORMAT,bridgeVersion:DRIVE_CURSOR_FORMAT,
    origins:['https://www.googleapis.com','https://oauth2.googleapis.com'],acceptCursor:sameDriveProgress,next:args=>{
      if(args.context?.driveScope && JSON.stringify(args.context.driveScope)!==JSON.stringify(scope))incomplete();
      return producer.nextProposal(args);
    }};
  return createLaptopRefreshBridge({client,adapter,now,limits,transport});
}
