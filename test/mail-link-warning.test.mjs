import test from 'node:test';
import assert from 'node:assert/strict';
import {read} from './helpers/gmail-attachment-fixtures.mjs';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {answerText} from '../worker/src/lib/answer-render.js';
import {finalizeDocumentAnswer,documentAnswerHasRefusal} from '../worker/src/lib/document-answer-reading.js';
const now='2026-12-03T12:00:00Z';
const question='What is the amount in the linked Quasar invoice PDF?';
const url='https://files.invalid/quasar.pdf';
const note=/did not open the (?:linked file|file linked)/i;
test('a Gmail link gives the owner the saved text and names the missing file reading',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse(now)});
 let retrievals=0;
 const f=await createProductFixture({env:{AI:{async run(model){
   if(String(model).includes('bge-'))return {data:[[0.1,0.2,0.3]]};
   throw Error('synthetic model outage');
 }}}});
 t.after(()=>f.close());
 f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready',?,?,?,86400)",now,now,now);
 const mail=await read([],{body:'The Quasar invoice is available using this link to the PDF. '+url});
 assert.equal(mail.attachments.length,0);
 assert.ok(mail.envelope.content.includes(url));
 const headers={'X-Admin-Key':f.env.ADMIN_KEY};
 const saved=await f.post('/api/admin/brain/ingest/batch',{docs:[mail.envelope]},headers);
 assert.equal((await saved.json()).results[0].status,'created');
 f.env.VECTORIZE.query=async()=>{retrievals++;return {matches:f.rows("SELECT chunk_uid AS id FROM chunks")}};
 const response=await f.post('/api/rag/think',{q:question,limit:10},headers);
 assert.equal(response.status,200);
 const body=await response.json(),text=answerText(body);
 assert.ok(retrievals>0);
 assert.equal(body.results.length,1);
 assert.ok(/Quasar/i.test(text));
 assert.ok(/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s.test(text));
 assert.ok(!/confidence|\d+%|\$|USD/i.test(text));
 assert.ok(!documentAnswerHasRefusal(text));
 assert.ok(note.test(text));
 assert.ok(body.confidence.percent<90&&body.confidence.missing.some(gap=>note.test(gap)));
});
test('limit the warning to relevant mail containing a file link',()=>{
 const row={source:'gmail',n:1,title:'Report',text_reliable:true,read_complete:true,date_reliable:true,date_source:'gmail_internal',ts:now};
 for(const [source,link,q,warn] of [
   ['gmail',url+'?download=1',question,true],['gmail','https://files.invalid/total.xlsx',question,true],
   ['gmail',url,'When was the delivery?',false],['drive',url,question,false],
   ['gmail','https://files.invalid/home',question,false],['gmail','report.pdf',question,false],
   ['gmail',url+'.exe',question,false],['gmail','https://files.invalid/home?name=report.pdf',question,false],
 ]){
   const doc={...row,source,snippet:'An ordinary synthetic invoice notice. '+link};
   const result=finalizeDocumentAnswer({question:q,docs:[doc],searchComplete:true,asOf:now.slice(0,10)});
   assert.equal(result.usedDocs.length,1);
   assert.equal(note.test(result.answer),warn);
 }
});
