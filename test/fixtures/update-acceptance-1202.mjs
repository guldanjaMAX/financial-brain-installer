import {readFileSync} from 'node:fs';
import { Acceptance } from '../../acceptance.mjs';
import { ownerConfidenceLine } from '../../worker/src/lib/confidence.js';
import { finalizeDocumentAnswer } from '../../worker/src/lib/document-answer.js';

export const VERSION = JSON.parse(readFileSync(new URL('../../package.json',import.meta.url))).version;
export const KEY = ['fixture','acceptance','offline','key'].join('-');
export const questions = Array.from({length:15},(_,i)=>`Synthetic saved check ${i+1}`);
export function inventory({ready=true,empty=false}={}) {
  return {backend:'d1',rows:empty?[]:[{source_type:'upload',total:20,embedded:20}],
    vector_backlog:{pending:ready?0:363},
    vector_readiness:{ready,expected_vectors:empty?0:1950510,actual_vectors:empty?0:ready?1950510:1903169,
      pending:ready?0:363,submitted:0}};
}
export function boundedAnswer() {
  const final = finalizeDocumentAnswer({question:'Synthetic saved check 1',draft:null,docs:[],approvedDocs:[],
    checks:[{supported:false,complete:false,error:'Answer model or evidence check unavailable.'}],
    gaps:[],retrievedCount:0,searchComplete:false,asOf:'2026-12-02'});
  return {mode:'think',...final,confidence_text:ownerConfidenceLine(final.confidence),usedDocs:undefined,results:[],citations:[],gaps:[],
    evidence_gate:{supported:false,complete:false,evidence:[],reason:'fixture'},
    degraded:'bounded-keyword',degraded_reason:'bounded-keyword-recovery-failed'};
}
export function profileFetch({ready=true,empty=false,reason,token,answerEdit=x=>x,answerStatus=200,healthStatus=200,searchStatus=200,healthyRetrieval=false}={}) {
  const calls=[];
  const fetchImpl=async (url,init={}) => {
    const path=new URL(url).pathname;
    const q=init.body?JSON.parse(init.body).q:null;
    calls.push({path,q});
    if(path==='/health')return Response.json({version:VERSION},{status:healthStatus});
    if(new Headers(init.headers).get('X-Admin-Key')!==KEY)return Response.json({},{status:401});
    if(path==='/api/admin/brain/documents')return Response.json(inventory({ready,empty}));
    if(path==='/api/admin/brain/freshness')return Response.json({sources:[]});
    if(path==='/api/admin/brain/ingest')return Response.json({error:'refused: content carries live credential(s)',
      labels:['cloudflare_token_new'],detail:'Rotate them, strip them from the source, then re-ingest. Nothing was written.'},{status:422});
    if(path==='/api/rag/unified'){
      const n=questions.indexOf(q);
      return Response.json(healthyRetrieval?{results:[{doc_uid:`upload:fixture-${n}`}]}:{results:n>=0&&n<4?[{doc_uid:`upload:fixture-${n}`}]:[],
        degraded:token??(n<4?'vector':'bounded-keyword'),
        degraded_reason:reason??(n<4?'projection-incomplete':'bounded-keyword-recovery-failed'),status:'coverage_incomplete'}, {status:searchStatus});
    }
    if(path==='/api/rag/think')return Response.json(answerEdit({...boundedAnswer(),
      ...(reason?{degraded_reason:reason}:{}),...(token?{degraded:token}:{}),...(healthyRetrieval?{degraded:null,degraded_reason:null}:{})}),{status:answerStatus});
    throw new Error('Unexpected fixture request');
  };
  return {fetchImpl,calls};
}
export async function runProfile(options={}) {
  const {fetchImpl,calls}=profileFetch(options);
  const suite=new Acceptance({base:'https://brain.example.invalid',adminKey:KEY,expectVersion:VERSION,
    manifest:{brain:{version:VERSION},infrastructure:{cloudflare:{storage:'d1'}},safety:{daily_llm_spend_cap_usd:1}},
    fetchImpl,retrievalRetry:{attempts:0},transientRetrievalAsWarnings:options.update===true});
  const summary=await suite.run({probes:questions,installState:{schema_version:75,gate_version:4,product_version:VERSION}});
  return {summary,calls,suite};
}
