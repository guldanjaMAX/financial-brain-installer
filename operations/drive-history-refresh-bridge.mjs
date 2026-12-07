import {createLocalDriveHistoryReader,runDriveHistorySlice} from './drive-history-load-run.mjs';
import {DRIVE_HISTORY_FORMAT,DRIVE_HISTORY_BRIDGE,reviewedDriveScope,parseDriveHistoryCursor,driveHistoryError} from '../worker/src/lib/drive-history-protocol.js';

// A returned history source keeps its typed D1 cursor. Reuse its fenced PC
// reader directly; historyLoadMain may promote and is not a daily rollback.
export function createConfiguredDriveHistoryBridge({manifest,client,state,readToken,loadStore,extract,transport,now=Date.now,limits}={}) {
 if(state.kind!=='drive'||state.cursorFormat!==DRIVE_HISTORY_FORMAT||state.bridgeVersion!==DRIVE_HISTORY_BRIDGE)return null;
 const config=manifest.corpora?.google_drive;
 if(!config?.enabled||config.exclude_file_ids_file)throw driveHistoryError();
 const scope=reviewedDriveScope({root_folder_ids:config.root_folder_ids,exclude_file_ids:config.exclude_file_ids??[],
  include_my_drive_root_files:config.include_my_drive_root_files??false,exclude_paths:config.exclude_paths??[],
  exclude_name_parts:config.exclude_name_parts??[],private_path_prefixes:manifest.safety?.private_path_prefixes??[]});
 if(JSON.stringify(JSON.parse(state.binding).scope)!==JSON.stringify(scope))throw driveHistoryError();
 return {binding:state.binding,cursorFormat:DRIVE_HISTORY_FORMAT,bridgeVersion:DRIVE_HISTORY_BRIDGE,
  async run({lease}) {
   const check=()=>{lease.assertOwned();if(Number.isFinite(lease.deadlineAt)&&now()>=lease.deadlineAt)throw driveHistoryError();};
   const guarded={...client};
   for(const method of ['read','claimLaptop','coverLaptop','verifyHistoryParts','historyProgress']) {
    guarded[method]=async(...args)=>{check();const result=await client[method](...args);if(method!=='claimLaptop')check();
     if(method==='read'&&(result.binding!==state.binding||result.cursorFormat!==state.cursorFormat||result.bridgeVersion!==state.bridgeVersion))throw driveHistoryError();
     return result;
    };
   }
   const local=createLocalDriveHistoryReader({manifest,readToken,loadStore,extract,now});
   const read=async(...args)=>{check();return local(...args);};
   read.account=async(...args)=>{check();return local.account(...args);};
   const progress=await runDriveHistorySlice({client:guarded,source:state.source,read,transport,now,limits,pollChanges:true});
   const after=await guarded.read(state.source);
   const complete=after.mode==='laptop'&&parseDriveHistoryCursor(after.cursor).phase==='ready'&&progress.catchupComplete===true&&
    progress.inventoryComplete===true&&progress.pending===0&&progress.blocked===0&&progress.unreconciled===0&&progress.retryAt<=now();
   return {status:complete?'complete':progress.retryAt>now()?'failed':'partial',more_history:!complete&&progress.retryAt<=now()};
  }};
}
