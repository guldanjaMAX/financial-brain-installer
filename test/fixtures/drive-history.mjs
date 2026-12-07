import assert from 'node:assert/strict';
import {createProductFixture} from '../../worker/test/product-contract-fixture.mjs';
import {historyCloudSettings,historyCloudToken} from './history-cloud-token.mjs';
import {createRefreshClient} from '../../operations/refresh-ownership.mjs';
const BASE='https://history.invalid',START=Date.parse('2026-12-03T12:00:00Z');
const scope={root_folder_ids:['approved'],exclude_file_ids:[],include_my_drive_root_files:false,exclude_paths:[],exclude_name_parts:[],private_path_prefixes:[]};
async function fixture(t,reviewed=scope) {
 let time=START;t.mock.method(Date,'now',()=>time);
 const f=await createProductFixture({env:historyCloudSettings(BASE)});t.after(()=>f.close());
 const {backfillSourceFamilyIndex}=await import('../../worker/src/lib/source-family-index.js');await backfillSourceFamilyIndex(f.env);
 f.sqlite.function('unixepoch',{varargs:true},()=>time/1000);
 f.raw(`INSERT INTO google_cloud_connections(tenant_id,state_hash,redirect_uri,client_id,expires_at,browser_hash,scopes,token_sealed)
 VALUES('primary',?,?,'fixture',?,'fixture',?,?)`,'a'.repeat(43),f.env.GOOGLE_OAUTH_REDIRECT_URI,time+3600000,
 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',await historyCloudToken(f.env,'a'.repeat(43),time));
 f.raw("UPDATE google_cloud_connections SET drive_account_id='account_fixture',grant_generation=1 WHERE tenant_id='primary'");
 const calls=[];const files=new Map([
 ['approved',{id:'approved',name:'Reviewed',mimeType:'application/vnd.google-apps.folder',parents:[],trashed:false,version:'1'}],
 ['f1',{id:'f1',name:'Evidence.txt',mimeType:'text/plain',parents:['approved'],trashed:false,version:'1',createdTime:'2026-12-01T00:00:00Z'}],
 ]);
 let delta=[],deltaNext='covered_2',failure=null,cloudAccount='account_fixture',override=null;
 const transport=async(url,opts)=>{const u=new URL(url);calls.push({path:u.pathname,page:u.searchParams.get('pageToken')});if(failure)return new Response(null,{status:failure,headers:{'Retry-After':'600'}});
 assert.equal(u.origin,'https://www.googleapis.com');const custom=await override?.(u,opts);if(custom)return custom;
 if(u.pathname.endsWith('/about'))return Response.json({user:{permissionId:cloudAccount}});
 if(u.pathname.endsWith('/startPageToken'))return Response.json({startPageToken:'anchor_1'});
 if(u.pathname.endsWith('/changes'))return Response.json({changes:delta,newStartPageToken:deltaNext});
 if(u.pathname==='/drive/v3/files')return Response.json({files:[...files.values()].filter(x=>x.parents?.includes(u.searchParams.get('q').split("'")[1]))});
 const id=u.pathname.split('/').at(-1),file=files.get(id);if(!file)return new Response(null,{status:404});
 if(u.searchParams.get('alt')==='media')return new Response('Synthetic service cost is USD 42 for December 2026.');
 return Response.json(file);
 };
 t.mock.method(globalThis,'fetch',transport);
 const requests=[];const client=createRefreshClient({base:BASE,adminKey:f.env.ADMIN_KEY,request:(url,opts)=>{
 requests.push(JSON.parse(opts.body??'null')?.action??'read');return f.worker.fetch(new Request(url,opts),f.env,{});
 }});
 return {...f,client,calls,files,requests,scope:reviewed,transport,clock:()=>time,advance:ms=>time+=ms,
 row:()=>f.first("SELECT * FROM refresh_sources WHERE source='drive'"),override:v=>override=v,delta:(v,next='covered_2')=>{delta=v;deltaNext=next;},failure:v=>failure=v,cloudAccount:v=>cloudAccount=v};
}
async function start(f){return f.client.startHistory('drive',{accountId:'account_fixture',scope:f.scope,writersQuiescent:true});}
async function slice(f,extra={}) {
 const {runDriveHistorySlice,createLocalDriveHistoryReader}=await import('../../operations/drive-history-load-run.mjs');
 const read=extra.read??createLocalDriveHistoryReader({manifest:{},readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),
 extract:async file=>({envelope:{source_type:'drive',source_id:file.id,title:file.name,content:'Synthetic service cost is USD 42 for December 2026.',text_reliable:true,metadata:{platform:'drive'}}}),now:f.clock});
 return runDriveHistorySlice({client:f.client,read,now:f.clock,transport:f.transport,...extra});
}
async function catchup(f) {
 const owned=await f.client.claimLaptop('drive',await f.client.read('drive'));
 try{await f.client.coverLaptop('drive',owned,{from:owned.cursor,type:'catchup'});}finally{await f.client.finishLaptop('drive',owned,{failed:false});}
}
function indexed(f){f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");}
async function promote(f){return f.client.promoteHistory('drive',{expected:await f.client.read('drive')});}

export {fixture,start,slice,scope,catchup,indexed,promote};
