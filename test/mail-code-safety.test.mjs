import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {csv,read} from './helpers/gmail-attachment-fixtures.mjs';
import {scanEnvelope,credentialRefusalReason} from '../worker/src/lib/secret-scan.js';
import {credentialRefusalOf} from '../brain.mjs';

const digits=[42,73,61].join('');
const marker=['sk','proj','A7'.repeat(20)].join('-');
const unsafe=[
  'Your verification code is '+digits+'. It expires soon.',
  digits+' is your sign-in code. Do not share it.',
  'One-time password: '+digits,
  'Your OTP is '+digits,
  'Login code '+digits.slice(0,3)+' '+digits.slice(3),
  'Security code: '+digits,
  'Temporary password: '+['Qv',digits,'!'].join(''),
  'Your one-time code is '+digits,
  'The service credential is '+marker,
];
const ordinary=['Order code '+digits,'Discount code: '+digits,'Postal code '+digits,
  'Invoice number '+digits,'Your verification code expires in 10 minutes',
  'An invoice for USD 42.73. Your security code was changed.',
  'The billing code is '+digits,'Project code '+digits, 'Verification code requests for 2026 were reviewed.'];
test('the mail gate separates explicit authentication values and ordinary numbers',()=>{
 let checked=0,passed=0,held=0;
 for(const body of [...unsafe,...ordinary]){
   const envelope={source_type:'gmail',source_id:'m',content:body};
   const verdict=scanEnvelope(envelope);
   checked++;
   assert.equal(!!credentialRefusalOf(envelope),verdict.shouldRefuse);
   if(verdict.shouldRefuse)assert.equal(credentialRefusalReason(verdict.labels),'credential_detected');
   if(unsafe.includes(body))passed+=!verdict.shouldRefuse;
   else held+=verdict.shouldRefuse;
 }
 assert.equal(checked,unsafe.length+ordinary.length);
 assert.equal(held,0);
 assert.equal(passed,0);
});
test('secrets stay out of the write, checkpoint and logs while ordinary mail advances',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
 await fixture(async f=>{
   f.ids=['protected','ordinary','key'];
   f.content=id=>id==='ordinary'?'A normal shipping confirmation with a postal code and invoice.':id==='key'?unsafe.at(-1):unsafe[0];
   const run=await f.once();
   assert.ok(!run.error);
   assert.equal(f.reads.length,3);
   assert.ok(f.remoteParts.has('ordinary'));
   assert.equal(run.state.history_id,'next');
   assert.equal(run.receipt.docs_refused,2);
   assert.equal(f.remoteParts.size,1);
   for(const value of [digits,marker])assert.ok(!JSON.stringify([run.output,run.state,run.receipt,...f.remoteParts.values()]).includes(value));
 });
});
test('a code inside a file is withheld while the other file stays readable',async()=>{
 const result=await read([{name:'notice.txt',mime:'text/plain',bytes:Buffer.from(unsafe[0])},csv]);
 assert.equal(result.attachments.length,2);
 assert.equal(result.attachments[1].status,'extracted');
 assert.equal(result.attachments[0].status,'credential_withheld');
 assert.ok(!result.attachments[0].envelope.content.includes(digits));
});

test('code labels survive case, line breaks and spacing without matching codes in ordinary prose',()=>{
 const reject=[
  'Your one time passcode is\n'+digits, 'Use '+digits+' to sign in.',
  'Enter '+digits+' to verify your account.',
  'Your sign-in code: '+digits.slice(0,3)+'-'+digits.slice(3),
  'Your verification code is '+digits.slice(0,4),
  'Your passcode is '+digits+'42', 'Password: '+['Frame',digits,'!'].join(''),
  'Your authentication code is: '+digits,
  'Your verification code is A'+digits.slice(0,5),
  'Sign-in code '+digits+' and a service credential '+marker
 ];
 for(const content of reject)assert.ok(scanEnvelope({content,source_type:'gmail'}).shouldRefuse);
 for(const content of ['Discount code: '+digits,'Invoice '+digits+' is your order number',
   'Please reset your password today.','Last login in 2026 was in June.','Your code is on the receipt.']){
   assert.ok(!scanEnvelope({content,source_type:'gmail'}).shouldRefuse);
 }
});

import {gmailPayloadParts} from '../worker/src/lib/cloud-gmail-reader.js';
import {filterThinkCandidates} from '../worker/src/lib/think-candidate-policy.js';
test('old rows and provider filenames cannot reveal a code',()=>{
 const checked=filterThinkCandidates([{source:'gmail',text:unsafe[0]},{source:'gmail',text:ordinary[1]}]);
 assert.equal(checked.withheld?.examined_count,2);
 assert.equal(checked.rows.length,1);
 assert.equal(checked.rows[0].text,ordinary[1]);
 const parts=gmailPayloadParts({filename:'Login code '+digits+'.txt',mimeType:'text/plain',body:{size:20,attachmentId:'p'}});
 assert.equal(parts.manifest.length,1);
 assert.equal(parts.manifest[0].missingStatus,'credential_withheld');
 assert.ok(!JSON.stringify(parts).includes(digits));
});

test('code-only body under an authentication subject and short expiry notices',()=>{
 const split={source_type:'gmail',title:'Your sign-in code',content:'Subject: Your sign-in code\nFrom: robot@example.invalid\n\n'+digits+'\nValid for ten minutes.'};
 assert.ok(credentialRefusalOf(split));
 assert.ok(credentialRefusalOf({source_type:'gmail',content:'Your code is '+digits+'. Do not share it.'}));
 assert.ok(!credentialRefusalOf({...split,title:'Your order code',content:'Your order code is '+digits+'.'}));
});
