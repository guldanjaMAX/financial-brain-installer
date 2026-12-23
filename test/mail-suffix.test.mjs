import test from 'node:test';
import assert from 'node:assert/strict';
import { toEnvelope } from '../connectors/gmail.mjs';
import { gmailFileFailures, gmailAttachmentSummary, gmailAttachmentOwnerLine,
  runGmailAttachmentBackfill, runWaitingGmailAttachments } from '../operations/gmail-attachments.mjs';

const id='mail001', key='gmail:'+id, policyFingerprint='a'.repeat(64);
const raw = Buffer.from(['From: shop@example.invalid','Subject: Month end receipts','MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="shop"','','--shop','Content-Type: text/plain','',
  'Here are the three account reports for this month. Please keep each one for the records.',
  ...[1,2,3].flatMap(i=>['--shop','Content-Type: text/csv; name="report'+i+'.csv"',
    'Content-Disposition: attachment; filename="report'+i+'.csv"','','Label,Total','Postage,'+i+'.00']),
  '--shop--',''].join('\r\n')).toString('base64url');
for (const mode of ['partial','legacy','recovered']) test('Gmail backfill retains unseen files, '+mode,async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('unexpected network'));
  const state={}, stored=new Set();
  let now=Date.parse('2026-12-22T12:00:00Z'), phase=0, reads=0, confirmed=0;
  const parse=(budget,prefix)=>toEnvelope(async()=>'fixture',id,{sourceName:'gmail',trustedEligible:true,
    attachmentBudget:budget,attachmentPrefix:prefix,whole:true},{fetchImpl:async()=>Response.json({
      id,raw,historyId:'7',internalDate:String(Date.parse('2026-12-01T00:00:00Z')),labelIds:['INBOX']})});
  const opts={state,sourceName:'gmail',policyFingerprint,now:()=>now,deadlineAt:Infinity,
    query:'in:inbox',list:async()=>({ids:[id],nextPageToken:null}),isOwnerRemoved:async()=>false,
    budget:{expired:()=>false},justInvalidated:new Set(),yielded:()=>false,save(){},assertOwned(){},
    readCurrentParts:async({proof,envelopes})=>proof ?? {parts:envelopes.filter(e=>stored.has(e.source_id)).map(e=>({source_id:e.source_id}))},
    deliver:async rows=>{for (const row of rows) { assert.ok(!stored.has(row.source_id)); stored.add(row.source_id); }},
    read:async (_id,budget,prefix)=>{
      reads++;
      if (!phase) {
        let seen=0;
        return parse({expired:()=>++seen>1},null);
      }
      if (prefix?.proof.parts.length===1) confirmed++;
      if (mode==='recovered' && phase===5) return parse(budget,prefix);
      throw new Error('single message unavailable');
    }};
  await runGmailAttachmentBackfill(opts);
  assert.equal(stored.size,1);
  assert.equal(state.gmail_attachment_prefix[key].outcomes.length,1);
  if (mode==='legacy') state.gmail_attachment_messages[key].outcomes.length=1;
  assert.ok(gmailAttachmentSummary(state).waiting>=1);
  for (phase=1;phase<=5;phase++) {
    now+=3600000;
    const failures=gmailFileFailures(policyFingerprint);
    await runWaitingGmailAttachments({...opts,failures});
    await runGmailAttachmentBackfill({...opts,failures});
    assert.equal(reads,1+phase,'one attempt across both queues each hour');
    assert.equal(confirmed,phase,'each attempt verified the stored prefix');
    const charged=failures.charge(state,now);
    if (phase<5) assert.equal(charged,true);
  }
  assert.equal(reads,6);
  assert.equal(confirmed,5);
  assert.equal(state.gmail_attachment_backfill.complete,true);
  const summary=gmailAttachmentSummary(JSON.parse(JSON.stringify(state)));
  t.diagnostic(gmailAttachmentOwnerLine(summary));
  if (mode==='legacy') {
    assert.equal(summary.waiting,1);
    assert.equal(summary.read,1);
    assert.equal(state.gmail_attachment_prefix[key].proof.parts.length,1);
    await runWaitingGmailAttachments({...opts,read:(_id,budget,prefix)=>parse(budget,prefix)});
    assert.equal(gmailAttachmentSummary(state).read,3);
    assert.equal(gmailAttachmentSummary(state).waiting,0);
    return;
  }
  const missing=mode==='partial'?2:0;
  assert.equal(summary.read,mode==='recovered'?3:1);
  assert.equal(state.gmail_attachment_accepted_parts[key].parts.length,summary.read);
  assert.equal(summary.waiting,0);
  assert.equal(summary.missing,missing);
  assert.equal(summary.cannot_read,missing);
  assert.equal(summary.reasons.unreadable ?? 0,missing);
});
