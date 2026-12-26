import assert from 'node:assert/strict';
import test from 'node:test';
import * as gmail from '../connectors/gmail.mjs';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {recordGmailSetAside} from '../operations/gmail-set-aside.mjs';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {freshnessReport} from '../worker/src/lib/store-d1.js';

const now=Date.parse('2026-12-22T09:00:00Z');
const old = ids => Object.fromEntries(ids.map(id=>['gmail:'+id,true]));
const seed = (f,ids,extra={})=>{
  f.ids=[];
  f.marker='prior';
  f.options={ingestNowMs:()=>now};
  f.setState({...f.state(),gmail_unreadable:old(ids),...extra});
};
const bad = (why,code) => ({skip:{reason:'synthetic detail'},unreadable_content:why,
  retain_existing:true,cursor_blocking:false,...(code?{set_aside_class:code}:{})});
const ok = id => ({version:'one',envelope:{source_type:'gmail',source_id:id,title:'Synthetic test',
  content:'This is a made up email that is long enough for the normal reading check.'}});

test('a quiet Gmail run checks only old flags, proves recovered bodies, and reports precise causes once',t=>fixture(async f=>{
  seed(f,['empty','short','big','readable','invalid','private']);
  f.customEnvelope=id=>({
    empty:bad('empty'),short:bad('quality'),big:bad('parse','message_oversize'),invalid:bad('parse','malformed_mime'),
    private:{...ok(id),envelope:{...ok(id).envelope,content:'-----BEGIN '+'PRIVATE KEY-----\n'+'B'.repeat(100)+'\n-----END '+'PRIVATE KEY-----'}},
  })[id]??ok(id);
  const first=await f.once();
  assert.ifError(first.error);
  assert.equal(f.historyReads,1);
  assert.equal(f.reads.length,6);
  assert.deepEqual(f.policyReads,f.reads);
  assert.deepEqual(f.calls,[['readable']]);
  assert.ok(f.partProofCalls.some(ids=>ids.includes('readable')));
  assert.equal(first.state.gmail_unreadable['gmail:readable'],undefined);
  assert.equal(first.state.history_id,'prior');
  assert.equal(first.state.gmail_batch_window,undefined);
  assert.equal(first.receipt.status,'ready');
  assert.deepEqual(first.receipt.gmail_set_aside,{message_empty:1,message_quality:1,message_oversize:1,malformed_mime:1,message_private:1});
  assert.doesNotMatch(JSON.stringify(first.receipt),/synthetic detail|gmail:readable/);
  const next=await f.once();
  assert.ifError(next.error);
  assert.equal(f.reads.length,6);
  assert.deepEqual(next.receipt.gmail_set_aside,first.receipt.gmail_set_aside);
  assert.equal(next.state.gmail_retry,undefined);
  assert.equal(next.state.gmail_set_aside_pending,undefined);
  const product=await createProductFixture();
  t.after(()=>product.close());
  const response=await product.post('/api/admin/brain/source-receipt',next.receipt,{'X-Admin-Key':product.env.ADMIN_KEY});
  assert.equal(response.status,200);
  const row=(await freshnessReport(product.env)).sources.find(source=>source.name==='gmail');
  assert.equal(row.gmail_set_aside_count,5);
  assert.match(row.owner_status.sentence,/no text|no words/);
  assert.doesNotMatch(row.owner_status.sentence,/not recorded|message_quality/);
}));

test('old reads take at most five minutes after new mail and leave the last ten seconds for storage',()=>fixture(async f=>{
  seed(f,['first','second','later']);
  f.ids=['new'];
  let clock=now;
  const deadlines=[];
  f.options={ingestNowMs:()=>clock,ingestDeadlineAt:now+600_000,gmailAttachmentTurn:{}};
  f.customEnvelope=(id,meta,opts)=>{
    if (id==='new') { clock+=40_000; return ok(id); }
    deadlines.push(opts.deadlineAt);
    clock+=145_000;
    return bad('quality');
  };
  const run=await f.once();
  assert.ifError(run.error);
  assert.deepEqual(f.calls,[['new']]);
  assert.deepEqual(f.reads,['new','first','second']);
  assert.deepEqual(deadlines,[now+340_000,now+340_000]);
  assert.equal(run.state.gmail_unreadable['gmail:later'],true);
  assert.equal(run.receipt.gmail_set_aside.message_quality,2);
}));

test('the earlier ingest deadline still bounds the old read and storage reserve',()=>fixture(async f=>{
  seed(f,['first','later']);
  let clock=now, deadline;
  f.options={ingestNowMs:()=>clock,ingestDeadlineAt:now+45_000,gmailAttachmentTurn:{}};
  f.customEnvelope=(id,meta,opts)=>{
    deadline=opts.deadlineAt;
    clock+=35_000;
    return ok(id);
  };
  const run=await f.once();
  assert.ifError(run.error);
  assert.deepEqual(f.reads,['first']);
  assert.equal(deadline,now+45_000);
  assert.deepEqual(f.calls,[['first']]);
  assert.equal(run.state.gmail_unreadable['gmail:later'],true);
}));

for (const [status,format] of [[429,'minimal'],[403,'full']]) {
  test(`old mail stops on the first ${status} at ${format}, before a wait or retry`,()=>fixture(async f=>{
    seed(f,['slow','later']);
    const calls=[], waits=[];
    const fetchImpl=async url=>{
      const id=url.pathname.split('/').at(-1);
      const kind=url.searchParams.get('format');
      calls.push([id,kind]);
      if (id==='slow' && kind===format) return Response.json({error:{errors:[{reason:'userRateLimitExceeded'}]}},
        {status,headers:{'Retry-After':'1'}});
      return Response.json({id,labelIds:['INBOX']});
    };
    const sleep=async ms=>{ waits.push(ms); };
    const offline=async()=>'';
    f.options={...f.options,gmailAttachmentTurn:{},gmailQuotaSleep:sleep,gmailQuotaRandom:()=>0,gmail:{
      listHistory:async()=>({ids:[],deletedIds:[],historyId:'settled',hasMore:false}),
      messagePolicy:(_,id,opts)=>gmail.messagePolicy(offline,id,{...opts,fetchImpl,sleep}),
      toEnvelope:(_,id,meta,opts)=>gmail.toEnvelope(offline,id,meta,{...opts,fetchImpl,sleep}),
    }};
    const run=await f.once();
    assert.ifError(run.error);
    assert.equal(run.state.history_id,'settled');
    assert.equal(run.receipt.status,'ready');
    assert.equal(calls.filter(([id,kind])=>id==='slow' && kind===format).length,1);
    assert.deepEqual(waits,[]);
    assert.deepEqual(calls,format==='minimal'?[['slow','minimal']]:[['slow','minimal'],['slow','full']]);
    assert.equal(run.state.gmail_unreadable['gmail:slow'],'message_interrupted');
    assert.equal(run.state.gmail_unreadable['gmail:later'],true);
    assert.equal(run.state.gmail_retry,undefined);
    assert.deepEqual(f.calls,[]);
    assert.ifError((await f.once()).error);
    assert.equal(calls.at(-1)[0],'slow');
  }));
}

test('a slowdown during new mail keeps its retry but rules out old reads for this turn',()=>fixture(async f=>{
  seed(f,['old']);
  f.ids=['new'];
  const waits=[];
  let attempts=0;
  f.options={...f.options,gmailAttachmentTurn:{},gmailQuotaSleep:async ms=>waits.push(ms),gmailQuotaRandom:()=>0};
  f.customEnvelope=(id,meta,opts)=>opts.quota.run(async()=>{
    if (++attempts===1) throw Object.assign(new Error('slow'),{reason:'googleQuotaResponse'});
    return ok(id);
  },opts.deadlineAt);
  const run=await f.once();
  assert.ifError(run.error);
  assert.deepEqual(waits,[1000]);
  assert.equal(attempts,2);
  assert.deepEqual(f.calls,[['new']]);
  assert.deepEqual(f.reads,['new']);
  assert.equal(run.state.gmail_unreadable['gmail:old'],true);
}));

test('an old owner check cannot start a minute-long request close to the ingest deadline',t=>fixture(async f=>{
  seed(f,['pending']);
  const timeouts=[];
  const timeout=AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',ms=>{
    const signal=timeout(ms);
    timeouts.push({signal,ms});
    return signal;
  });
  f.options={...f.options,ingestDeadlineAt:now+12_000,listOwnerRemovedFamilies:undefined};
  const ledger=[];
  f.providerFetch=async(url,{signal})=>{
    assert.equal(new URL(url).pathname,'/api/admin/brain/owner-removals');
    ledger.push(timeouts.find(entry=>entry.signal===signal)?.ms);
    return Response.json({owner_removed:['gmail:pending']});
  };
  const run=await f.once();
  assert.ifError(run.error);
  assert.equal(ledger.length,1);
  assert.ok(ledger[0]>0 && ledger[0]<=12_000);
  assert.equal(run.state.gmail_unreadable,undefined);
  assert.deepEqual(f.reads,[]);
}));

test('a large backlog checks owner removals one ledger page at a time and stops on the clock',()=>fixture(async f=>{
  const ids=Array.from({length:11705},(_,n)=>'old'+n);
  seed(f,ids);
  let clock=now;
  const groups=[];
  f.options={ingestNowMs:()=>clock,gmailAttachmentTurn:{},listOwnerRemovedFamilies:async({uids})=>{
    groups.push(uids);
    if (groups.length===2) clock+=290_000;
    return new Set(['gmail:old96']);
  }};
  f.customEnvelope=()=>bad('empty');
  const run=await f.once();
  assert.ifError(run.error);
  assert.deepEqual(groups.map(group=>group.length),[97,97]);
  assert.deepEqual(groups.flat(),ids.slice(0,194).map(id=>'gmail:'+id));
  assert.deepEqual(f.policyReads,ids.slice(0,96));
  assert.deepEqual(f.reads,f.policyReads);
  assert.equal(run.state.gmail_unreadable['gmail:old96'],undefined);
  assert.equal(run.state.gmail_unreadable['gmail:old97'],true);
  assert.equal(run.receipt.gmail_set_aside.message_empty,96);
  assert.equal(run.result.gmail_unreadable_count,11704);
}));

for (const stop of ['clock','restart']) {
  test(`613 old flags finish in three daily turns after two stops (${stop}), with new mail first and one save per body`,()=>fixture(async f=>{
    const ids=Array.from({length:613},(_,n)=>'old'+n);
    const recovered=new Set(['old290','old354','old579','old580','old612']);
    const ends=stop==='clock'?[290,580,613]:[160,360,613];
    seed(f,ids);
    let clock=now, start=0, interruptions=0;
    f.customEnvelope=id=>{
      if (!id.startsWith('old')) return ok(id);
      clock+=1000;
      return recovered.has(id)?ok(id):bad('quality');
    };
    const expectedSaves=[];
    for (const [day,end] of ends.entries()) {
      clock=now+day*86_400_000;
      f.options={ingestNowMs:()=>clock,ingestDeadlineAt:clock+600_000,gmailAttachmentTurn:{}};
      const fresh='new'+day;
      f.ids=[fresh];
      f.marker='settled'+day;
      f.beforeSave=state=>{
        // Lose the lease while reserving the next read, after the preceding
        // result is on disk. The next turn must resume from disk alone.
        if (stop==='restart' && end<ids.length && state.gmail_unreadable?.['gmail:'+ids[end]]==='message_interrupted') {
          interruptions++;
          throw Object.assign(new Error('stop'),{code:'source_ingest_lock_lost'});
        }
      };
      const before=f.reads.length;
      const run=await f.once();
      if (stop==='restart' && day<2) assert.equal(run.error?.code,'source_ingest_lock_lost');
      else {
        assert.ifError(run.error);
        assert.equal(run.receipt.status,'ready');
        const count=ids.slice(0,end).filter(id=>!recovered.has(id)).length;
        assert.equal(run.receipt.gmail_set_aside.message_quality,count);
        assert.equal(run.result.gmail_unreadable_count,count+ids.length-end);
      }
      assert.equal(run.state.history_id,f.marker);
      assert.deepEqual(f.reads.slice(before),[fresh,...ids.slice(start,end)]);
      expectedSaves.push(fresh,...ids.slice(start,end).filter(id=>recovered.has(id)));
      assert.deepEqual(f.calls.flat(),expectedSaves);
      for (const [i,id] of ids.entries()) {
        const key='gmail:'+id;
        const saved=i<end && recovered.has(id);
        assert.equal(run.state.gmail_unreadable[key],i>=end?true:saved?undefined:'message_quality');
        assert.equal(run.state.done[key],saved?'one':undefined);
      }
      if (stop==='clock') {
        f.ids=[];
        assert.ifError((await f.once()).error);
        assert.equal(f.reads.length,before+1+end-start);
      }
      start=end;
    }
    assert.equal(interruptions,stop==='restart'?2:0);
    assert.equal(new Set(f.reads).size,616);
    assert.deepEqual(f.calls.flat(),expectedSaves);
    assert.equal(f.forgotten,0);
  }));
}

test('recheck honors owner exclusions, policy, exact identity and separate job state',()=>fixture(async f=>{
  const state=f.state();
  recordGmailSetAside(state,'scheduled','message_oversize',now);
  seed(f,[],{...state,
    gmail_unreadable:{...old(['scheduled','excluded','removed','live','bad/id',' bad','review']),'other:one':true},
    gmail_retry_review:{'gmail:review':true}});
  const before=f.state(), checked=[];
  f.options.listOwnerRemovedFamilies=async({uids})=>{checked.push(...uids);return new Set(['gmail:removed']);};
  f.policy=id=>id==='excluded'?{allowed:false,policy_skip:true,cursor_blocking:false}:{allowed:true};
  f.customEnvelope=()=>bad('empty');
  const run=await f.once();
  assert.ok(checked.includes('gmail:removed'));
  assert.deepEqual(f.policyReads,['excluded','live']);
  assert.deepEqual(f.reads,['live']);
  assert.equal(run.state.gmail_unreadable['gmail:removed'],undefined);
  assert.equal(run.state.gmail_unreadable['gmail:excluded'],undefined);
  for(const field of ['gmail_set_aside','gmail_set_aside_pending','gmail_retry_review','history_id'])
    assert.deepEqual(run.state[field],before[field]);
  assert.equal(f.forgotten,0);
}));

test('a failed storage proof remains a visible gap without enrolling another retry',()=>fixture(async f=>{
  seed(f,['uncertain']);
  f.partProof=()=>f.calls.length ? Response.json({parts:[]}) : undefined;
  const run=await f.once();
  assert.equal(f.calls.length,1);
  assert.equal(run.state.done['gmail:uncertain'],undefined);
  assert.equal(run.receipt.gmail_set_aside.message_unconfirmed,1);
  assert.equal(run.state.gmail_retry,undefined);
  await f.once();
  assert.equal(f.reads.length,1);
}));

test('expired history belongs to recovery alone',()=>fixture(async f=>{
  seed(f,['old']);
  f.history=()=>({expired:true});
  f.ids=['current'];
  const run=await f.once();
  assert.ok(f.historyReads && f.listPages);
  assert.ok(f.reads.includes('current'));
  assert.equal(run.state.gmail_unreadable['gmail:old'],true);
  assert.ok(!f.reads.includes('old'));
}));

test('a stop after admission cannot repeat an old read or edit unrelated retries and exclusions',async()=>{
  const {oldGmailReads,recheckGmailReads}=await import('../operations/gmail-read-reasons.mjs');
  const protectedState={history_id:'kept',gmail_history_continuation:{offset:3},gmail_recovery:{page_cursor:'kept'},
    gmail_retry:{'gmail:retry':'revision'},gmail_owner_removals:{'gmail:held':'owner_removed'},removed:{'gmail:gone':true},
    gmail_retry_attempts:{'gmail:tries':2},gmail_part_progress:{'gmail:part':{}}};
  let state={...structuredClone(protectedState),gmail_unreadable:old(['retry','held','gone','tries','part','new','old'])};
  const select=()=>oldGmailReads(state,'gmail',new Set(['new']));
  assert.deepEqual(select(),['old']);
  let disk,reads=0;
  await assert.rejects(recheckGmailReads({state,source:'gmail',ids:select(),turn:{},expired:()=>false,removed:async()=>new Set(),
    read:async()=>{reads++;throw Object.assign(new Error('stop'),{code:'source_ingest_lock_lost'});},
    gmailMessageHttpFailure:()=>null,save:()=>{disk=structuredClone(state);}}),{code:'source_ingest_lock_lost'});
  assert.equal(reads,1);
  state=disk;
  assert.deepEqual(select(),[]);
  assert.equal(state.gmail_unreadable['gmail:old'],'message_interrupted');
  for(const [field,value] of Object.entries(protectedState)) assert.deepEqual(state[field],value);
});

test('the legacy pass reaching its time limit leaves the settled history result alone',()=>fixture(async f=>{
  seed(f,['slow','later']);
  f.customEnvelope=()=>{throw Object.assign(new Error('deadline'),{name:'DriveError',reason:'requestDeadline',retryable:true});};
  const first=await f.once();
  assert.deepEqual(f.reads,['slow']);
  assert.ifError(first.error);
  assert.equal(first.receipt.status,'ready');
  assert.equal(first.state.gmail_unreadable['gmail:slow'],'message_interrupted');
  assert.equal(first.state.gmail_unreadable['gmail:later'],true);
  assert.equal(first.state.history_id,'prior');
  assert.equal(first.state.gmail_retry,undefined);
  assert.equal(first.state.gmail_batch_window,undefined);
  f.customEnvelope=()=>bad('quality');
  await f.once();
  assert.deepEqual(f.reads,['slow','later']);
}));

test('legacy read reasons stay out of the retry queue and the private help summary', async () => {
  const { gmailSetAsideDue, gmailSetAsideSummary } = await import('../operations/gmail-set-aside.mjs');
  const state = { gmail_unreadable: { 'gmail:old':'message_empty', 'other:old':'message_quality' } };
  recordGmailSetAside(state, 'queued', 'provider_5xx', now);
  const due = now + 15 * 60_000;
  assert.deepEqual(gmailSetAsideDue(state, due), ['queued']);
  assert.deepEqual(gmailSetAsideSummary(state, 'gmail').reasons, {message_empty:1, provider_5xx:1});
  assert.deepEqual(gmailSetAsideSummary(state).reasons, {provider_5xx:1});
  const [entry] = Object.values(state.gmail_set_aside);
  entry.failure_class = 'message_empty';
  assert.throws(() => gmailSetAsideDue(state, due), /saved Gmail set-aside state is invalid/);
});

test('the newest check leaves an old unreadable message for the settled daily pass', () => fixture(async f => {
  seed(f, ['old'], { done: { 'gmail:edge':'revision' } });
  f.options = { ...f.options, recentOnly:true, dailyRecent:true, allowPartialRefresh:true,
    deferGmailRemovals:true, ingestDeadlineAt:now + 300_000 };
  f.messagePage = () => ({ ids:['arrival', 'edge'], nextPageToken:null });
  f.customEnvelope = id => id === 'old' ? bad('empty') : ok(id);
  const recent = await f.once();
  assert.ifError(recent.error);
  assert.equal(f.listPages, 1);
  assert.deepEqual(f.reads, ['arrival']);
  assert.deepEqual(f.calls, [['arrival']]);
  assert.equal(recent.state.done['gmail:arrival'], 'one');
  assert.equal(recent.state.history_id, 'prior');
  assert.equal(recent.state.gmail_unreadable['gmail:old'], true);
  assert.equal(f.historyReads, 0);

  f.options = { ingestNowMs:() => now + 300_000 };
  const daily = await f.once();
  assert.ifError(daily.error);
  assert.equal(f.historyReads, 1);
  assert.deepEqual(f.reads, ['arrival', 'old']);
  assert.equal(daily.receipt.gmail_set_aside.message_empty, 1);
  assert.equal(daily.state.done['gmail:arrival'], 'one');
  assert.equal(daily.state.history_id, 'prior');
  assert.equal(daily.state.gmail_retry, undefined);
}));
