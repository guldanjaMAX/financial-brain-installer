import test from 'node:test';
import assert from 'node:assert/strict';
import {mime} from './helpers/gmail-attachment-fixtures.mjs';
import {toEnvelope} from '../connectors/gmail.mjs';
import {readMessage,readAttachment} from '../worker/src/lib/cloud-gmail-reader.js';
const id='image1';
const body='Please see the enclosed photograph of the receipt for this shipment.';
const photo={name:'receipt.heic',mime:'image/heic',bytes:Buffer.from('image')};
const part=disposition=>({filename:photo.name,mimeType:photo.mime,body:{attachmentId:'image',size:photo.bytes.length},
  headers:[{name:'Content-ID',value:'<sample>'},...(disposition?[{name:'Content-Disposition',value:disposition}]:[])]});
const base={id,labelIds:['INBOX'],threadId:id,historyId:'v',internalDate:'1796030400000'};
const full={...base,payload:{mimeType:'multipart/mixed',
  headers:[{name:'Subject',value:'Delivery receipt'},{name:'From',value:'reports@example.invalid'}],
  parts:[{mimeType:'text/plain',body:{data:Buffer.from(body).toString('base64url'),size:body.length}},
    part('attachment; filename="receipt.heic"'),part('inline'),part(null),
    {mimeType:'multipart/related',parts:[part('inline')]}]}};
const raw={...base,raw:Buffer.from(mime([photo,{...photo,inline:true}],body).toString()
  .replace('Content-Disposition: attachment','Content-ID: <sample>\r\nContent-Disposition: attachment')).toString('base64url')};
for(const structured of [false,true])test('an explicit image with a content ID is an unread file, '+(structured?'structured':'raw'),async()=>{
  let calls=0;
  const result=await toEnvelope(async()=>'',id,{trustedEligible:true,attachmentBudget:structured?{}:undefined},
   {fetchImpl:async()=>{calls++;return Response.json(structured?full:raw)}});
  assert.equal(calls,1);
  assert.ok(result.envelope?.content.includes(body));
  assert.equal(result.attachments.length,structured?4:2);
  assert.deepEqual(result.attachments.map(p=>p.status),['unsupported',...Array(structured?3:1).fill('inline_excluded')]);
  assert.equal(result.unread.attachments,1);
});
test('scheduled mail counts the explicit image and skips the inline copies without downloading',async()=>{
 let calls=0;
 const deps={sourceName:'gmail',accessToken:'fixture',transport:async()=>{calls++;return Response.json(full)}};
 const result=await readMessage(id,deps);
 const md=result.envelope.metadata;
 assert.equal(md.gmail_attachment_manifest.length,4);
 const outcomes=[];
 for(const descriptor of md.gmail_attachment_manifest){
   const file=await readAttachment(id,{part:0},{descriptor,delivery:md.gmail_attachment_context},deps);
   outcomes.push(file.status);
 }
 assert.equal(calls,1);
 assert.deepEqual(outcomes,['unsupported','inline_excluded','inline_excluded','inline_excluded']);
});
