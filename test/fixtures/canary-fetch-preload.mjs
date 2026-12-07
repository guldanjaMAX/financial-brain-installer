// Overrides only fetch after the standard network/process tripwire is loaded.
import { appendFileSync } from 'node:fs';
import { VERSION,inventory,KEY } from './update-acceptance-1202.mjs';
globalThis.fetch=async(input,init={})=>{
  const path=new URL(String(input)).pathname, method=init.method??'GET';
  appendFileSync(process.env.CANARY_TEST_CALLS,JSON.stringify({path,method})+'\n');
  if(path==='/health')return Response.json({version:VERSION,ok:true,status:'ok',vector_drain_mode:'active',
    vector_writer_protocol:'lease-v1',accepting_documents:true});
  if(path==='/api/admin/brain/documents')return Response.json({...inventory(),version:VERSION,vector_drain_mode:'active'});
  if(path==='/api/admin/brain/freshness')return Response.json({sources:[{name:'fixture-source',state:'ok'}]});
  if(path==='/api/admin/brain/zones')return Response.json({zones:[],readiness:{state:'empty',ready:false,
    authorization_authority:'source_registry',counts:{sources:{registered:0,zoned:0,unzoned:0},
      documents:{total:0,unregistered:0,projection_drift:0},chunks:{total:0,unregistered:0,projection_drift:0}}}});
  if(path==='/api/rag/unified')return Response.json({}, {status:new Headers(init.headers).get('X-Admin-Key')===KEY?200:401});
  throw new Error('Unexpected fixture path');
};
