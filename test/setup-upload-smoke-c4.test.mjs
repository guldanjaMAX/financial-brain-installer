import assert from 'node:assert/strict';
import test from 'node:test';
import {renderLegacyInstallSmokeAnswer} from '../operations/install-smoke-reading.mjs';
import {readInstallerMcpProof} from '../operations/answer-route-proof.mjs';
import {documentAnswerFooter,smokeFooterFacts} from '../worker/src/lib/document-answer-reading.js';
import {PUBLIC_INSTALL_SMOKE_SOURCE as source,PUBLIC_INSTALL_SMOKE_ID as ref,PUBLIC_INSTALL_SMOKE_TITLE as title,PUBLIC_INSTALL_SMOKE_CONTENT as claim} from '../worker/src/lib/install-smoke.js';
function body(){
 const citations=[{n:1,source,source_kind:'upload',ref,title}];
 return {citations,answer_contract:{version:1,kind:'document',rung:1,read_count:1,retrieved_count:1},
  evidence_gate:{supported:true,complete:true,evidence:[1]},
  answer:claim+' [1]'+documentAnswerFooter({...smokeFooterFacts(citations,1,1),read:1,retrieved:1,rung:1})};
}
test('legacy canonical upload citation passes the reader and the real installed MCP proof',async()=>{
 const value=body(),calls=[];
 const proof=await readInstallerMcpProof({}, {answer:true,open:async()=>({request:async method=>{
  calls.push(method);return method==='initialize'?{result:{capabilities:{tools:{}}}}:{result:{content:[{type:'text',text:JSON.stringify(value)}]}};
 },close:async()=>calls.push('close')})});
 assert.deepEqual(calls,['initialize','tools/call','close']);assert.equal(proof,true);
 assert.equal(renderLegacyInstallSmokeAnswer(value,value.citations)?.matches,true);
 for(const edit of [v=>{v.citations[0].ref='other';},v=>{v.citations[0].source_kind='gmail';},v=>{v.answer+=' Invented total.';}]){
  const altered=body();edit(altered);assert.notEqual(renderLegacyInstallSmokeAnswer(altered,altered.citations)?.matches,true);
 }
});
