import {historyCloudSettings,historyCloudToken} from './history-cloud-token.mjs';
// Synthetic subprocess harness. Real SQLite files, real Worker routes, no
// provider transport or credential reader. Exit 91 means the selected boundary
// was actually reached; a normal exit cannot satisfy a crash test.
import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { createProductFixture } from '../../worker/test/product-contract-fixture.mjs';
import { createWorker } from '../../worker/src/index.js';
import { createRefreshClient } from '../../operations/refresh-ownership.mjs';
import { runHistoryLoadSlice } from '../../operations/history-load-run.mjs';
const [path,boundary,side,scenario='complete']=process.argv.slice(2),time=Date.parse('2026-12-03T12:00:00Z');
Date.now=()=>time;
if(!existsSync(path)) {
 const f=await createProductFixture();await backup(f.sqlite,path);f.close();
}
const sqlite=new DatabaseSync(path);sqlite.function('unixepoch',{varargs:true},()=>time/1000);
let decisions=0;
const isWrite=sql=>/^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)/g,''));
function writeBoundary(fn) {
 decisions++;
 if(decisions===Number(boundary) && side==='before')process.exit(91);
 const result=fn();
 if(decisions===Number(boundary) && side==='after')process.exit(91);
 return result;
}
function statement(sql,params=[]) {
 const execute=fn=>isWrite(sql)?writeBoundary(fn):fn();
 return {sql,params,bind:(...args)=>statement(sql,args),first:async()=>execute(()=>sqlite.prepare(sql).get(...params)??null),
   all:async()=>({results:execute(()=>sqlite.prepare(sql).all(...params))}),run:async()=>execute(()=>sqlite.prepare(sql).run(...params))};
}
const DB={prepare:sql=>statement(sql),batch:async ss=>{
 const execute=()=>{sqlite.exec('BEGIN');let results;
  try {results=ss.map(s=>/\bRETURNING\b|^\s*(SELECT|PRAGMA)\b/i.test(s.sql)?{results:sqlite.prepare(s.sql).all(...s.params)}:
    (sqlite.prepare(s.sql).run(...s.params),{success:true,results:[]}));sqlite.exec('COMMIT');}catch(e){sqlite.exec('ROLLBACK');throw e;}
  return results;};
 return ss.some(s=>isWrite(s.sql))?writeBoundary(execute):execute();
}};
const env={STORAGE:'d1',DB,ADMIN_KEY:'fixture-admin-key',SESSION_SIGNING_KEY:'fixture-session-signing-key-0123456789',
 ...historyCloudSettings('https://history.invalid')};
sqlite.prepare(`INSERT OR IGNORE INTO google_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,redirect_uri,client_id,token_sealed,scopes)
 VALUES('primary',?,'fixture',?,?,?,?,?)`).run('a'.repeat(43),time+3600000,env.GOOGLE_OAUTH_REDIRECT_URI,'fixture',await historyCloudToken(env,'a'.repeat(43),time),
 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly');
globalThis.fetch=async url=>{const u=new URL(url);if(u.origin!=='https://gmail.googleapis.com')throw new Error('unexpected synthetic transport');if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'200'});if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[]});throw new Error('unexpected synthetic transport');};
const worker=createWorker(),client=createRefreshClient({base:'https://history.invalid',adminKey:env.ADMIN_KEY,
 request:(url,opts)=>worker.fetch(new Request(url,opts),env,{})});
await client.startHistory('gmail',{mailbox:'fixture@example.invalid',since:null,writersQuiescent:true});
// A killed process never released its lease; advance only the injected clock.
// Every accepted row remains in the on-disk database, exactly as after a restart.
sqlite.function('unixepoch',{varargs:true},()=> (time+(Number(boundary)===0?600002:300001))/1000);Date.now=()=>time+(Number(boundary)===0?600002:300001);
const read=async({operation,id})=>{
 if(scenario==='quota' && Number(boundary)!==0 && operation==='message')throw Object.assign(new Error('synthetic quota'),{status:429,retryAfter:'5'});
 return operation==='profile'?{mailbox:'fixture@example.invalid',historyId:'100'}:
 operation==='inventory'?{ids:['m1','m2','m3'],nextPageToken:null}:
 operation==='history'?{ids:[],deletedIds:[],historyId:'200',expired:false,continuation:null}:
 {envelope:{source_type:'gmail',source_id:id,title:'Synthetic evidence',content:`Synthetic service ${id} cost is USD 42 for December 2026.`,
   text_reliable:true,metadata:{labels:['INBOX']},occurred_at:new Date(time).toISOString(),date_source:'gmail_internal',date_reliable:true}};};
await runHistoryLoadSlice({client,read,now:Date.now});
// Inject the derived-index receipt only in this offline harness. The product
// promotion never clears outbox work or supplies its own visibility receipt.
sqlite.prepare('DELETE FROM vector_outbox').run();sqlite.prepare("UPDATE install_state SET vector_projection_status='verified' WHERE id=1").run();
const state=await client.read('gmail');
if(state.mode==='laptop' && JSON.parse(state.cursor).phase==='ready')await client.promoteHistory('gmail',{expected:state});
const row=sqlite.prepare("SELECT mode,cursor,next_attempt_at FROM refresh_sources WHERE source='gmail'").get();
const result={decisions,mode:row.mode,history:JSON.parse(row.cursor).history,retryAt:row.next_attempt_at,
 docs:sqlite.prepare("SELECT count(*) n FROM documents WHERE source='gmail'").get().n,
 chunks:sqlite.prepare("SELECT count(*) n FROM chunks WHERE source='gmail'").get().n,
 items:sqlite.prepare("SELECT count(*) n FROM refresh_items WHERE source='gmail'").get().n,
 loaded:sqlite.prepare("SELECT count(*) n FROM refresh_history_items WHERE source='gmail' AND state='loaded'").get().n};
console.log(JSON.stringify(result));sqlite.close();
