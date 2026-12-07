import assert from 'node:assert/strict';
import test from 'node:test';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { normalizeSourceFailureEvidence } from '../worker/src/lib/source-receipt.js';

const NOW=Date.parse('2026-12-02T12:00:00Z');
for(const network of [false,true])test(`real Drive command keeps file holds and ${network?'a failed':'a caught-up'} feed distinct`,async()=>{
 let pages=0,saves=0,sends=0;
 const receipts=[];
 const state={version:1,sync_token:'before',done:{'drive:large':'prior'},drive_failures:{
  'drive:scan':{id:'scan',code:'extraction_refused',retryable:false,reason:'no text layer: this is a scanned PDF (2 pages of images). It needs OCR before it can be indexed.'},
  'drive:large':{id:'large',code:'download_limit',retryable:false},
  'drive:secret':{id:'secret',code:'credential_refused',retryable:false},
  'drive:parse':{id:'parse',code:'extraction_refused',retryable:false},
 }};
 const before=structuredClone(state.drive_failures);
 const run=()=>driveIncrementalCommand({state,save:()=>{saves++;},sourceName:'drive',policy:{rootFolderIds:[]},flags:{},
  now:()=>NOW,deadlineAt:NOW+60000,display:String,write:()=>{},receipt:async r=>{receipts.push(r);},
  drive:{listChangePage:async()=>{pages++;if(network)throw Object.assign(new Error('synthetic unavailable'),{code:'NETWORK_UNREACHABLE'});
    return {changes:[],nextToken:'after',terminal:true};}},getToken:async()=> 'synthetic',
  sendBatches:async()=>{sends++;assert.fail('held files must not be sent');}});
 if(network)await assert.rejects(run,/synthetic unavailable/);else {
  const result=await run();assert.equal(result.feed_caught_up,true);assert.equal(result.complete,false);
 }
 assert.equal(pages,1,'the real change-feed boundary was reached');assert.ok(saves>0);assert.equal(sends,0);
 assert.deepEqual(state.drive_failures,before);assert.equal(state.done['drive:large'],'prior');
 const receipt=receipts.at(-1);assert.equal(receipt.status,'error');assert.equal(receipt.walk_complete,false);
 assert.equal(receipt.docs_failed,3);assert.equal(receipt.docs_refused,2);
 const detail=normalizeSourceFailureEvidence(receipt.failure_evidence,{kind:'drive',status:'error',metricsVersion:1,
  measuredDocsFailed:receipt.docs_failed,measuredDocsRefused:receipt.docs_refused});
 assert.equal(detail.feed_caught_up,!network);assert.equal(detail.error_class,network?'network':'file_attention');
 assert.deepEqual(detail.reason_counts,{credential_hold:1,no_text_layer:1,oversize:1,parse:1});
 assert.equal(state.sync_token,network?'before':'after');
});
