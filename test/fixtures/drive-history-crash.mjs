// A real on-disk SQLite process-death harness. Exit 91 proves the selected
// write boundary was reached; restart uses the same file and expired lease.
import {DatabaseSync,backup} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {createProductFixture} from '../../worker/test/product-contract-fixture.mjs';
import {backfillSourceFamilyIndex} from '../../worker/src/lib/source-family-index.js';
import {historyCloudSettings,historyCloudToken} from './history-cloud-token.mjs';
import {createWorker} from '../../worker/src/index.js';
import {createRefreshClient} from '../../operations/refresh-ownership.mjs';
import {runDriveHistorySlice} from '../../operations/drive-history-load-run.mjs';
const [path,boundary,side,scenario='complete']=process.argv.slice(2),time=Date.parse('2026-12-03T12:00:00Z');Date.now=()=>time;
if(!existsSync(path)){const f=await createProductFixture();await backfillSourceFamilyIndex(f.env);await backup(f.sqlite,path);f.close();}
const sqlite=new DatabaseSync(path);sqlite.function('unixepoch',{varargs:true},()=>time/1000);let decisions=0;
const isWrite=sql=>/^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)/g,''));
function atWrite(fn){decisions++;if(decisions===Number(boundary)&&side==='before')process.exit(91);const r=fn();if(decisions===Number(boundary)&&side==='after')process.exit(91);return r;}
function statement(sql,params=[]) {const run=fn=>isWrite(sql)?atWrite(fn):fn();return {sql,params,bind:(...args)=>statement(sql,args),first:async()=>run(()=>sqlite.prepare(sql).get(...params)??null),all:async()=>({results:run(()=>sqlite.prepare(sql).all(...params))}),run:async()=>run(()=>sqlite.prepare(sql).run(...params))};}
const DB={prepare:sql=>statement(sql),batch:async statements=>{
 const run=()=>{sqlite.exec('BEGIN');try{const result=statements.map(s=>/\bRETURNING\b|^\s*(SELECT|PRAGMA)\b/i.test(s.sql)?{results:sqlite.prepare(s.sql).all(...s.params)}:(sqlite.prepare(s.sql).run(...s.params),{success:true,results:[]}));sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}};
 return statements.some(s=>isWrite(s.sql))?atWrite(run):run();
}};
const env={STORAGE:'d1',DB,ADMIN_KEY:'fixture-admin-key',SESSION_SIGNING_KEY:'fixture-session-signing-key-0123456789',...historyCloudSettings('https://history.invalid')};
sqlite.prepare(`INSERT OR IGNORE INTO google_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,redirect_uri,client_id,token_sealed,scopes)
 VALUES('primary',?,'fixture',?,?,?,?,?)`).run('a'.repeat(43),time+3600000,env.GOOGLE_OAUTH_REDIRECT_URI,'fixture',await historyCloudToken(env,'a'.repeat(43),time),'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly');
sqlite.exec("UPDATE google_cloud_connections SET drive_account_id='account_fixture',grant_generation=1 WHERE tenant_id='primary'");
globalThis.fetch=async url=>{const u=new URL(url);if(u.origin!=='https://www.googleapis.com')throw new Error('unexpected synthetic transport');if(u.pathname.endsWith('/about'))return Response.json({user:{permissionId:'account_fixture'}});if(u.pathname.endsWith('/changes'))return Response.json({changes:[],newStartPageToken:'covered_2'});throw new Error('unexpected synthetic transport');};
const worker=createWorker(),client=createRefreshClient({base:'https://history.invalid',adminKey:env.ADMIN_KEY,request:(url,opts)=>worker.fetch(new Request(url,opts),env,{})});
await client.startHistory('drive',{accountId:'account_fixture',scope:{root_folder_ids:['approved']},writersQuiescent:true});
sqlite.function('unixepoch',{varargs:true},()=>(time+(Number(boundary)===0?600002:300001))/1000);Date.now=()=>time+(Number(boundary)===0?600002:300001);
const root={id:'approved',name:'Reviewed',parents:[],trashed:false,version:'1',mimeType:'application/vnd.google-apps.folder'},file={id:'f1',name:'Evidence.txt',parents:['approved'],trashed:false,version:'1',mimeType:'text/plain'};
const read=async({operation,id})=>{
 if(scenario==='quota'&&Number(boundary)!==0&&operation==='file')throw Object.assign(new Error('synthetic quota'),{status:429,retryAfter:'5'});
 return operation==='anchor'?{token:'anchor_1',rootId:null}:operation==='walk'?{files:[file],next:null}:operation==='changes'?{changes:[],next:'covered_2',terminal:true}:
 {outcome:'loaded',file,proof:{rootFolderId:'approved',path:[root]},envelope:{source_type:'drive',source_id:id,title:file.name,content:'Synthetic service cost is USD 42 for December 2026.',text_reliable:true,metadata:{platform:'drive'}}};
};read.account=async()=> 'account_fixture';
await runDriveHistorySlice({client,read,now:Date.now});
sqlite.prepare('DELETE FROM vector_outbox').run();sqlite.prepare("UPDATE install_state SET vector_projection_status='verified' WHERE id=1").run();
const state=await client.read('drive');if(state.mode==='laptop'&&JSON.parse(state.cursor).phase==='ready')await client.promoteHistory('drive',{expected:state});
const row=sqlite.prepare("SELECT mode,cursor,next_attempt_at FROM refresh_sources WHERE source='drive'").get();
console.log(JSON.stringify({decisions,mode:row.mode,feed:JSON.parse(row.cursor).feed,retryAt:row.next_attempt_at,
 docs:sqlite.prepare("SELECT count(*) n FROM documents WHERE source='drive'").get().n,chunks:sqlite.prepare("SELECT count(*) n FROM chunks WHERE source='drive'").get().n,
 items:sqlite.prepare("SELECT count(*) n FROM refresh_items WHERE source='drive'").get().n,loaded:sqlite.prepare("SELECT count(*) n FROM refresh_history_items WHERE source='drive' AND state='loaded'").get().n}));sqlite.close();
