import test from 'node:test';
import assert from 'node:assert/strict';
import {mime} from './helpers/gmail-attachment-fixtures.mjs';
import {mailForms,textPart,filePart,mailPart,multipart} from './helpers/gmail-mail-forms.mjs';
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
// Nobody sent these as a file. The type of the part says so, never its name or the words in the mail.
const says=textPart('The synthetic orchard report is ready to be read.','utf-8'),older=textPart('An older synthetic mail.','utf-8');
const made=(type,name)=>({type,bytes:Buffer.from('synthetic'),...(name?{name,disposition:'attachment'}:{})});
const cameBack=multipart('report',says,made('message/delivery-status'),mailPart(null,older));
for(const [name,mail,machine,unread] of [
  ['a mail that came back',cameBack,['1.2','1.3'],0],
  ['a mail that came back, with only its first lines',multipart('report',says,made('message/delivery-status','details.txt'),made('text/rfc822-headers')),['1.2','1.3'],0],
  ['a note that a mail was opened',multipart('report',says,made('message/disposition-notification')),['1.2'],0],
  ['an answer to an invitation',multipart('mixed',multipart('alternative',says,{...made('text/calendar'),params:'; method=REPLY; charset="utf-8"'}),made('application/ics','invite.ics')),['1.1.2','1.2'],0],
  ['a mail that came back beside a file',multipart('mixed',cameBack,filePart('Plans.zip','application/zip')),['1.1.2','1.1.3'],1],
  ['an older mail that a person sent along',multipart('mixed',says,mailPart(null,older)),[],1],
])test(name+': '+(unread||'no')+' file to read',async t=>{
  const forms=mailForms(mail);
  for(const [form,answer,attachmentBudget] of [['raw',{raw:forms.raw}],['the list of parts',{payload:forms.sent},{}]])await t.test(form,async()=>{
    const result=await toEnvelope(async()=>'',id,{trustedEligible:true,attachmentBudget},{fetchImpl:async()=>Response.json({...base,...answer})});
    assert.deepEqual(result.attachments.filter(p=>p.status==='inline_excluded').map(p=>p.mime_part_path),machine);
    assert.equal(result.unread?.attachments??0,unread);
    assert.equal(result.attachments.length,machine.length+unread);
    assert.ok(result.attachments.every(p=>p.status!=='inline_excluded'||!p.envelope),'nothing is saved for a report');
    assert.equal(Boolean(result.envelope.metadata.extraction_incomplete),unread>0);
  });
});
