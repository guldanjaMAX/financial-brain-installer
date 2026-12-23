import test from 'node:test';
import assert from 'node:assert/strict';
import {read,csv} from './helpers/gmail-attachment-fixtures.mjs';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {credentialRefusalOf} from '../brain.mjs';
import {sanitizeEnvelope,scan} from '../worker/src/lib/secret-scan.js';
import {createHash} from 'node:crypto';
const ref=createHash('sha256').update('public object').digest('base64url');
const url='https://catalog.invalid/items?key='+ref;
const body='Ordinary synthetic order. Invoice total USD 38.42. ';
const marker=['sk','proj','A7'.repeat(20)].join('-');
test('omit a bare key reference from mail text without allowing its value into storage',async()=>{
 const message=await read([csv],{body:body+url});
 assert.ok(scan(url).shouldRefuse);
 assert.ok(message.envelope.content.includes('38.42'));
 assert.equal(message.attachments[0].status,'extracted');
 const safe=sanitizeEnvelope(message.envelope);
 assert.ok(!credentialRefusalOf(safe));
 assert.ok(!JSON.stringify(safe).includes(ref));
 assert.match(safe.content,/link removed/i);
 assert.equal(safe.text_reliable,false);
});
test('no exception for other credentials, non-mail records, raw parameters or mixed credentials',async()=>{
 for(const value of [url+' '+marker,url+'&password='+ref,url+'&token='+ref,url+'&pwd='+ref,
   url.replace('key=','secret='),url.replace('key=','token='),url.replace('key=','api_key='),
   url.replace(ref,marker),'?key='+ref, 'https://host.invalid/login?key='+ref]){
  const result=await read([],{body:body+value});
  assert.ok(result.envelope.content.includes('38.42'));
  assert.ok(credentialRefusalOf(sanitizeEnvelope(result.envelope)));
 }
 const other=sanitizeEnvelope({source_type:'manual',content:body+url});
 assert.ok(credentialRefusalOf(other));
});
test('the actual mailbox sends the amount but neither public lookup key nor a neighboring private message',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
 await fixture(async f=>{
   f.ids=['lookup','private'];
   f.customEnvelope=id=>read([],{id,body:body+url+(id==='private'?' '+marker:'')});
   const run=await f.once();
   assert.ok(!run.error);
   assert.equal(f.reads.length,2);
   assert.equal(run.receipt.docs_refused,1);
   assert.ok(f.remoteParts.get('lookup')?.content.includes('38.42'));
   assert.ok(!f.remoteParts.has('private'));
   for(const value of [marker,ref])assert.ok(!JSON.stringify([run.output,run.state,run.receipt,...f.remoteParts.values()]).includes(value));
 });
});

import {readMessage} from '../worker/src/lib/cloud-gmail-reader.js';
test('the scheduled reader removes the lookup link before deriving its message hash',async()=>{
 let calls=0;
 const run=await readMessage('m1',{sourceName:'gmail',accessToken:'fixture',transport:async()=>{
  calls++;
  return Response.json({id:'m1',labelIds:['INBOX'],internalDate:'1767225600000',payload:{mimeType:'text/plain',
   body:{data:Buffer.from(body+url).toString('base64url')}}});
 }});
 assert.equal(calls,1);
 assert.equal(run.outcome,'ok');
 assert.ok(!JSON.stringify(run.envelope).includes(ref));
 assert.ok(run.envelope.content.includes('38.42'));
 assert.equal(run.envelope.text_reliable,false);
 assert.equal(run.envelope.content_hash,createHash('sha256').update(run.envelope.content).digest('hex'));
});
