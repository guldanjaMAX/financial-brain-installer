import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, truncateSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdIngestLocal, cmdLoad, credentialScannerFingerprint, dailyFreshnessRows } from '../brain.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { dailySlotCovered } from '../operations/daily-catchup.mjs';
import { projectSourceFreshness } from '../worker/src/lib/source-inventory-merge.js';
import * as ingest from '../ingest/run.mjs';
import { scanPdf, textPdf } from './fixtures/scan-pdf.mjs';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';
const NOW = Date.parse('2026-12-05T12:00:00.000Z');
globalThis.fetch = () => assert.fail('unmocked network');

for (const scenario of ['named', 'lost proof', 'wrong run', 'retained', 'broken', 'too many', 'all refused',
  'feed', 'feed removed', 'feed broken', 'feed retained', 'many unsupported', 'feed legacy broken',
  'at limit', 'many legacy', 'many broken', 'many retained']) {
  test('folder daily with measured omissions, ' + scenario, async t => {
    t.mock.timers.enable({apis:['Date'], now:NOW});
    const lines=[];
    t.mock.method(console, 'log', line => lines.push(String(line)));
    t.mock.method(console, 'warn', () => {});
    const {default:worker} = await import('../worker/src/index.js');
    const {sourceInventory} = await import('../worker/src/lib/store-d1.js');
    const store = ingestPlanStore();
    t.after(() => store.db.close());
    const env = {...store.env, ADMIN_KEY:'fixture-only', SESSION_SIGNING_KEY:'fixture-session'};
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-folder-')));
    t.after(() => rmSync(root, {recursive:true,force:true}));
    const path = join(root, 'source'), manifest = join(root, 'brain.manifest.json');
    mkdirSync(path);
    const feed = scenario.startsWith('feed');
    writeFileSync(manifest, JSON.stringify({brain:{domain:'fixture.invalid'},client:{slug:'fixture'},
      safety:{ocr:{enabled:false}},corpora:{upload:{enabled:true,folders:[{path,source:'fixture',feed}]}}}));
    const files = [];
    const file = rel => files.push({rel,name:rel,size:100,version:'v1'});
    if (scenario !== 'all refused') file('good.txt');
    const legacy = scenario === 'feed legacy broken';
    const priorCheck = new Date(NOW - 86400000).toISOString();
    const count = scenario === 'too many' || scenario === 'many unsupported' ? 26 : scenario.startsWith('many ') ? 57 :
      scenario === 'at limit' ? 25 : scenario === 'feed broken' || legacy ? 0 : 22;
    for (let i=0; i<count; i++) file('private-' + i + '.opaque');
    const broken = scenario.endsWith('broken');
    if (broken) file('broken.pdf');
    const state = {version:1,done:{},skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint()};
    const posted = [];
    const options = {
      withSourceIngestLock: async (_opts,run) => run({assertOwned(){}}),
      ingestLib: async () => ({...ingest, loadState:()=>structuredClone(state),
        walk:()=>({files,skipped:[],complete:true}),
        prepare:async ({rel})=>rel==='good.txt' ? {hash:'fixture-hash',envelope:{
          source_type:'upload',source_id:rel,title:rel,content:'Synthetic readable project record.'}}
          : {skip:{path:rel,reason:'Synthetic refusal',code:rel==='broken.pdf'?'extraction_failed':
              scenario==='too many'?'local_file_too_large':'unsupported_format'}},
        saveState:(_path,next)=>Object.assign(state,structuredClone(next))}),
      resolveBaseUrl:async()=>'https://fixture.invalid', resolveAdminKey:()=>env.ADMIN_KEY,
      postSourceReceipt:async(_base,_key,body)=>{
        posted.push(body);
        const response=await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt',{
          method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':env.ADMIN_KEY},body:JSON.stringify(body)
        }),env,{waitUntil(){}});
        assert.equal(response.status,200);
        const accepted = await response.json();
        if (scenario === 'many legacy') delete accepted.local_omission_overflow;
        return accepted;
      },
      listStoredSourceFamilies:async()=>scenario.endsWith('retained')?new Set([scenario==='many retained'?'fixture:private-56.opaque':'fixture:private-0.opaque']):store.uids(),
      removalPlanRequest:store.request, removalPlanRuntime:()=> 'fixture-runtime',
      reportBacklog:async()=>{}, sendBatches:async({groups,onResult})=>{
        for(const item of groups.flat()) onResult(item,{status:'created'});
        return {created:groups.flat().length,updated:0,unchanged:0,refused:0,failed:0};
      },
    };
    const plan = {ready:true,enabled:true,identity:{id:'fixture'},manifest_path:manifest,
      sources:[{key:'upload',source_names:['fixture'],run_key:'upload',class:'machine-pull',owner:'daily-task',status:'ready'}]};
    const run = () => runDailyRefresh({plan,home:root,now:()=>new Date(),acquireLock:()=>({assertOwned(){},release(){}}),
      runSource:()=>cmdLoad(manifest,{flags:{only:'upload'},lifecycleLockHeld:true,allowPartialRefresh:true,log(){},
        commands:{ingestLocal:(m,p,flags)=>cmdIngestLocal(m,p,flags,options)}}),
      readFreshness:async()=>{
        const [row]=projectSourceFreshness((await sourceInventory(env,{now:Date.now()})).rows);
        if (!row) return legacy ? {fixture:{kind:'upload',status:'ready',last_check_at:priorCheck,last_successful_run_at:priorCheck}} : {};
        // An older cloud keeps its previous date even after accepting the good sibling.
        if (legacy) Object.assign(row.receipt,{last_check_at:priorCheck,last_successful_run_at:priorCheck});
        if (scenario==='lost proof') delete row.receipt.latest_run.withheld_reasons;
        if (scenario==='wrong run') row.receipt.latest_run.run_id='other';
        return {fixture:{...row.receipt,kind:row.kind,state:row.freshness.state}};
      }});
    for (let day=0;day<(['named','feed','feed removed','many unsupported'].includes(scenario)?2:1);day++) {
      if (day && scenario==='feed removed') files.length=1;
      const result=await run(), source=result.sources[0], receipt=posted.at(-1);
      if (day && scenario==='feed removed') {
        assert.equal(result.status,'complete');
        assert.equal(source.freshness_advanced,true);
        assert.equal(receipt.unread_inputs?.count || 0,0);
        assert.equal(receipt.docs_unchanged,1);
        return;
      }
      assert.equal(receipt?.docs_refused, count);
      assert.equal(receipt.docs_failed, Number(broken));
      assert.equal(receipt.complete_sweep,false);
      assert.doesNotMatch(JSON.stringify([posted,result]),/private-\d+\.opaque/);
      if (legacy) {
        assert.equal(receipt.status,'error');
        assert.equal(receipt.docs_added,1);
        assert.equal(result.status,'partial');
        assert.equal(source.status,'partial');
        assert.equal(source.issue_code,'EXTRACTION_FAILED');
        assert.equal(source.docs_failed,1);
        assert.equal(source.check_verified,false);
        assert.equal(source.freshness_advanced,false);
        assert.equal(source.last_check_at_after,null);
        assert.equal(source.last_successful_run_at_after,priorCheck);
        assert.ok(result.schedule_attention.some(line=>line.includes('could not be read')));
        return;
      }
      if (scenario === 'many legacy') {
        assert.equal(receipt.provider_check_complete,undefined);
        assert.equal(receipt.refusal_reason,undefined);
        assert.equal(receipt.unread_inputs.reasons.unsupported,count);
        assert.notEqual(source.check_verified,true);
      }
      if (!['named','feed','feed removed','many unsupported','at limit'].includes(scenario)) {
        if (broken) {
          assert.equal(receipt.status,'error');
          assert.equal(receipt.docs_added,1);
          assert.equal(result.status,'partial');
          assert.equal(source.issue_code,'EXTRACTION_FAILED');
          assert.equal(source.docs_failed,1);
          assert.equal(source.check_verified,false);
          assert.equal(source.last_check_at_after,receipt.completed_at);
          assert.ok(result.schedule_attention.includes('Saved files: 1 file could not be read. All other files were checked. ' +
            'Open that file and save it again, or take it out of the folder. The next update will try again.'));
        }
        assert.equal(source.status,broken ? 'partial' : 'failed',scenario);
        assert.equal(source.freshness_advanced,broken);
        return;
      }
      assert.equal(result.status,'complete',source.detail || source.reason);
      assert.equal(source.check_verified,true);
      assert.equal(source.freshness_advanced,true);
      assert.equal(source.docs_refused,count);
      assert.deepEqual(source.withheld_reasons,{local_file_unsupported:count});
      const {rows}=await sourceInventory(env,{now:Date.now()});
      const [row]=projectSourceFreshness(rows);
      assert.equal(row.receipt.last_check_at,new Date().toISOString());
      assert.equal(rows[0].receipt.complete_history_through,null);
      assert.equal(row.receipt.latest_run.outcome,'partial');
      const saved={kind:'upload',state:row.freshness.state,...row.receipt};
      assert.equal(dailySlotCovered('fixture',saved, Date.now()-1, Date.now()),true);
      for (const change of [{docs_failed:1},{docs_refused:21},{provider_check_complete:false},{walk_complete:false}])
        assert.equal(dailySlotCovered('fixture',{...saved,latest_run:{...saved.latest_run,...change}}, Date.now()-1, Date.now()),false);
      assert.equal(dailyFreshnessRows(plan,{sources:rows,as_of:new Date().toISOString()})[0].current_state,'checked');
      const named = Math.min(25,count);
      assert.equal(Object.keys(state.last_check_omissions).length,named);
      assert.equal(state.last_check_omissions_more ?? 0,count-named);
      assert.equal(Object.keys(state.unread_inputs.items).length,count);
      assert.equal(lines.filter(line=>line.includes(count+' files set aside')).length,day ? 0 : 1);
      if (count > named) assert.equal(lines.filter(line=>line.includes('1 more file.')).length,day ? 0 : 1);
      for (let i=0;i<count;i++) {
        assert.equal(state.last_check_omissions['private-'+i+'.opaque'],i<named ? 'local_file_unsupported' : undefined);
        assert.equal(lines.filter(line=>line.includes('private-'+i+'.opaque')).length,day || i>=named ? 0 : 1);
      }
      lines.length=0;
      t.mock.timers.tick(86400000);
    }
  });
}

test('real folder ingestion retains recovery identities for unread originals and still sends readable siblings', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(console, 'log', () => {}); t.mock.method(console, 'warn', () => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'unread-probe-')));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const source = join(root, 'source'); mkdirSync(source);
  writeFileSync(join(source,'readable.txt'), 'A synthetic readable record with the agreed review date and supporting facts. '.repeat(4));
  writeFileSync(join(source,'scan.pdf'), scanPdf());
  writeFileSync(join(source,'broken.pdf'), '%PDF-1.7\nnot a valid document');
  writeFileSync(join(source,'unsupported.opaque'), 'Synthetic unsupported original contents.');
  writeFileSync(join(source,'oversize.txt'), ''); truncateSync(join(source,'oversize.txt'), ingest.MAX_FILE_BYTES+1);
  const manifestPath = join(root,'brain.manifest.json'); writeFileSync(manifestPath,'{}');
  const state = {version:1,done:{},skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint()};
  const receipts = [], sent = [], prepared = [];
  const store = ingestPlanStore(); t.after(()=>store.db.close());
  const options = {
    withSourceIngestLock: async (_opts,run)=>run({assertOwned(){}}),
    ingestLib: async ()=>({...ingest, prepare:async(f,opts)=>{prepared.push(f.rel);return ingest.prepare(f,opts);},
      loadState:()=>structuredClone(state),saveState:(_path,next)=>Object.assign(state,structuredClone(next))}),
    resolveBaseUrl:async()=>'https://fixture.invalid',resolveAdminKey:()=> 'fixture-unused',
    postSourceReceipt:async(_base,_key,body)=>receipts.push(body),
    listStoredSourceFamilies:async()=>store.uids(), removalPlanRequest:store.request,removalPlanRuntime:()=> 'fixture-runtime',
    reportBacklog:async()=>{},sendBatches:async({groups,onResult})=>{
      for(const item of groups.flat()){sent.push(item.envelope.source_id);onResult?.(item,{status:'created'});}
      return {created:groups.flat().length,updated:0,unchanged:0,refused:0,failed:0};
    },
  };
  const ocr = {enabled:false};
  const run=()=>cmdIngestLocal({brain:{domain:'fixture.invalid'},safety:{ocr}},manifestPath,{path:source,source:'fixture'},options);
  await run();
  assert.ok(prepared.includes('scan.pdf') && prepared.includes('broken.pdf'), 'the real extractors were reached');
  assert.deepEqual(sent,['readable.txt'],'the good sibling reached the writer');
  assert.equal(Object.keys(state.unread_inputs?.items || {}).length,4,'each unread original needs a durable queue identity');
  assert.equal(state.unread_inputs.items['scan.pdf'].reason,'scan');
  assert.equal(state.unread_inputs.items['scan.pdf'].coverage.pages,1);
  assert.equal(state.unread_inputs.items['oversize.txt'].reason,'too_large');
  assert.equal(state.unread_inputs.items['unsupported.opaque'].reason,'unsupported');
  assert.equal(state.unread_inputs.items['broken.pdf'].reason,'extraction_failed');
  assert.equal(receipts.at(-1).unread_inputs.count,4);
  assert.equal(receipts.at(-1).complete_sweep,false);
  Object.assign(ocr, {owner_configured:true, default_on_applied:"2026-12-12"});
  await run();
  assert.equal(prepared.filter(x=>x==='scan.pdf').length,1,'unchanged scans wait for an approved OCR policy change');
  await run(); await run();
  assert.equal(prepared.filter(x=>x==='broken.pdf').length,3,'transient extraction reaches exactly three attempts');
  assert.equal(state.unread_inputs.items['broken.pdf'].status,'review');
  assert.equal(state.unread_inputs.items['broken.pdf'].attempts,3);
  writeFileSync(join(source,'broken.pdf'),textPdf('The synthetic record now has a complete readable text layer. '.repeat(8)));
  await run();
  assert.ok(sent.includes('broken.pdf'),'a changed readable original reaches storage');
  assert.equal(state.unread_inputs.items['broken.pdf'],undefined,'only accepted readable replacement clears the gap');
});

test('unread evidence survives the real receipt and inventory into answer gaps and owner checkup', async t => {
  const {default:worker}=await import('../worker/src/index.js');
  const {sourceInventory,freshnessReport,coverageGapReport}=await import('../worker/src/lib/store-d1.js');
  const {ownerSourceRows}=await import('../operations/owner-checklist.mjs');
  const store=ingestPlanStore();t.after(()=>store.db.close());
  const env={...store.env,ADMIN_KEY:'fixture-unread-proof',SESSION_SIGNING_KEY:'fixture-unread-session'};
  const summary={version:1,count:12,reasons:{scan:9,too_large:3},retrying:0,review:12};
  const response=await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt',{
    method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':env.ADMIN_KEY},
    body:JSON.stringify({source:'fixture',kind:'upload',status:'ready',run_id:'unread-probe',lane:'manual',
      started_at:new Date(NOW).toISOString(),completed_at:new Date(NOW).toISOString(),files_seen:13,docs_added:1,
      docs_updated:0,docs_unchanged:0,docs_refused:12,docs_failed:0,walk_complete:true,complete_sweep:false,unread_inputs:summary}),
  }),env,{waitUntil(){}});
  assert.equal(response.status,200,'the real measured receipt was admitted');
  assert.deepEqual((await response.json()).unread_inputs,summary,'the committed Worker receipt acknowledges exact unread counts');
  const inv=await sourceInventory(env,{now:NOW});
  assert.deepEqual(inv.rows[0].receipt.latest_run.unread_inputs,summary);
  const health=await freshnessReport(env,{now:NOW});
  const ownerRows=ownerSourceRows(health.sources);
  assert.match(ownerRows.join('\n'),/12 files could not be fully read: 9 scans, 3 too large/);
  const coverage=await coverageGapReport(env,{now:NOW});
  assert.ok(coverage.gaps.some(g=>g.reason_code==='unread_inputs' && /12 files/.test(g.detail)), 'the answer coverage decision saw the saved omission');
});

test('native mail extraction and Gmail retain body text while declaring attachment contents unread', async t => {
  const {extract}=await import('../ingest/extract.mjs');
  const gmail=await import('../connectors/gmail.mjs');
  const mime=Buffer.from(['From: sender@example.invalid','To: recipient@example.invalid','Subject: Synthetic review',
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="synthetic-boundary"','','--synthetic-boundary',
    'Content-Type: text/plain','','The synthetic body contains a useful readable explanation and review date. '.repeat(4),
    '--synthetic-boundary','Content-Type: application/pdf','Content-Disposition: attachment; filename="synthetic.pdf"',
    'Content-Transfer-Encoding: base64','','c3ludGhldGljLW9yaWdpbmFs','--synthetic-boundary--',''].join('\r\n'));
  const got=await extract(mime,'synthetic.eml');
  assert.match(got.text,/useful readable explanation/,'the real MIME reader reached the body');
  assert.deepEqual(got.unread,{reason:'attachment',attachments:1});
  assert.equal(got.incomplete,true);
  let requests=0;
  const result=await gmail.toEnvelope(async()=> 'fixture-unused','synthetic-message',{}, {fetchImpl:async()=>{
    requests++;return Response.json({raw:mime.toString('base64url'),labelIds:['INBOX'],historyId:'42',internalDate:String(NOW)});
  }});
  assert.equal(requests,1,'the actual Gmail adapter fetched the production raw shape');
  assert.match(result.envelope.content,/useful readable explanation/);
  assert.equal(result.envelope.metadata.extraction_incomplete,true);
  assert.equal(result.unread.attachments,1);
  const imap=await import('../connectors/imap.mjs');
  const imapResult=await imap.toEnvelope({raw:mime,folder:'INBOX',uid:1,uidvalidity:'42',internaldate:'05-Dec-2026 12:00:00 +0000'},
    {sourceName:'imap',host:'mail.example.invalid'});
  assert.ok(imapResult.envelope,'the actual IMAP MIME path returned readable body text');
  assert.equal(imapResult.envelope.metadata.extraction_incomplete,true);
  assert.equal(imapResult.unread.attachments,1);

});

test('unread inputs cap internal scoring while leaving normal owner answer wording', async()=>{
  const {computeAnswerConfidence,documentConfidence}=await import('../worker/src/lib/confidence.js');
  const gaps=[{type:'history_unproven',reason_code:'unread_inputs',detail:'9 scanned originals remain unread.'}];
  const docs=['a','b','c'].map(id=>({source:id,source_id:id,doc_uid:`${id}:${id}`,snippet:'The synthetic figure is 125.',ts:'2026-12-05',date_reliable:true,text_reliable:true}));
  assert.ok(computeAnswerConfidence({approvedDocs:docs,gaps:[],claim:'The synthetic figure is 125.'}).percent>69, 'the ceiling changes the no-gap control');
  const score=computeAnswerConfidence({approvedDocs:docs,gaps,claim:'The synthetic figure is 125.'});
  assert.ok(score.percent<=69);
  assert.ok(documentConfidence({rows:docs,gaps}).percent<=69);
  const {finalizeDocumentAnswer}=await import('../worker/src/lib/document-answer-reading.js');
  const owner=finalizeDocumentAnswer({question:'What figure is saved?',draft:'The synthetic figure is 125. [1]',docs,approvedDocs:docs,gaps,searchComplete:true});
  assert.ok(owner.answer, 'the owner answer finalizer returned a reading');
  assert.match(owner.answer,/scanned originals remain unread/);
  assert.doesNotMatch(owner.answer,/\b(?:High|Medium|Low|confidence)\b|\d+%/i);
});

test('local health reads private checkpoints and exposes only aggregate counts', async t=>{
  const {localUnreadInputHealth}=await import('../brain.mjs');
  const {recordUnreadInput}=await import('../ingest/unread-inputs.mjs');
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'unread-health-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const state={};recordUnreadInput(state,'synthetic-private-identity','v1',{skip:{code:'download_limit'}},NOW);
  ingest.saveState(join(root,'.brain-ingest-fixture.json'),state);
  const lines=localUnreadInputHealth(join(root,'brain.manifest.json'));
  assert.match(lines.join('\n'),/1 file could not be fully read: 1 too large/);
  assert.doesNotMatch(lines.join('\n'),/synthetic-private-identity|brain-ingest|v1/);
  ingest.saveState(join(root,'.brain-ingest-second.json'),state);
  assert.match(localUnreadInputHealth(join(root,'brain.manifest.json')).join('\n'),/2 files could not be fully read: 2 too large/, 'health totals both source checkpoints even when their reason counts match');
});

test('the real isolated parser timeout has a closed retry reason and ends after three attempts', async t=>{
  const {pdfPassIsolated}=await import('../ingest/formats.mjs');
  const {recordUnreadInput,canAttemptUnread}=await import('../ingest/unread-inputs.mjs');
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'unread-timeout-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const child=join(root,'stalled-reader.mjs');
  writeFileSync(child,`process.stdout.write(JSON.stringify({type:'ready',version:1})+'\\n'); process.stdin.resume(); setInterval(()=>{},1000);`);
  const state={};let reached=0;
  while(canAttemptUnread(state,'synthetic.pdf','revision',NOW)){
    const got=await pdfPassIsolated(scanPdf(),{childPath:child,timeoutMs:1000});
    assert.equal(got.code,'pdf_timeout','the child reached its ready handshake before the extraction deadline');
    reached++;recordUnreadInput(state,'synthetic.pdf','revision',{skip:got},NOW);
  }
  assert.equal(reached,3);assert.equal(state.unread_inputs.items['synthetic.pdf'].reason,'timeout');
  assert.equal(state.unread_inputs.items['synthetic.pdf'].status,'review');
});

test('a partial native PDF remains queued after acceptance instead of borrowing its saved hash as full coverage',async t=>{
  const {recordUnreadInput,unreadInputSummary}=await import('../ingest/unread-inputs.mjs');
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'unread-partial-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'partial.pdf'),textPdf('A short synthetic page with a saved figure of 125.'));
  const walked=ingest.walk(root);assert.equal(walked.files.length,1,'the actual local walk admitted the PDF');
  const result=await ingest.prepare(walked.files[0],{sourceName:'fixture'});
  assert.ok(result.envelope?.metadata.extraction_incomplete,'the real text-layer parser observed a partial reading');
  const state={};assert.equal(recordUnreadInput(state,'partial.pdf','revision',result,NOW),true);
  assert.equal(unreadInputSummary(state).reasons.partial,1);
  assert.equal(state.unread_inputs.items['partial.pdf'].coverage.pages,1);
});

test('corrupt retry state is reported without erasing the saved checkpoint',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'unread-state-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'state.json');
  const bytes=JSON.stringify({version:1,done:{},skipped:{},unread_inputs:{version:1,items:{synthetic:{reason:'timeout',attempts:-1}}}});
  writeFileSync(path,bytes);
  assert.throws(()=>ingest.loadState(path),{code:'INGEST_FAILED',unreadStateInvalid:true});
  const {readFileSync}=await import('node:fs');assert.equal(readFileSync(path,'utf8'),bytes,'the invalid checkpoint was reached and preserved');
});

test('quiet provider checks stay current while unread coverage remains explicit', async t=>{
  const {default:worker}=await import('../worker/src/index.js');
  const {freshnessReport,sourceInventory}=await import('../worker/src/lib/store-d1.js');
  const store=ingestPlanStore();t.after(()=>store.db.close());
  const env={...store.env,ADMIN_KEY:'fixture-quiet-unread',SESSION_SIGNING_KEY:'fixture-session'};
  const summary={version:1,count:1,reasons:{attachment:1},retrying:0,review:1};
  const res=await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt',{
    method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':env.ADMIN_KEY},
    body:JSON.stringify({source:'gmail',kind:'gmail',status:'ready',run_id:'quiet-unread',lane:'incremental',
      started_at:new Date(NOW-1000).toISOString(),completed_at:new Date(NOW).toISOString(),files_seen:0,
      docs_added:0,docs_updated:0,docs_unchanged:0,docs_refused:0,docs_failed:0,walk_complete:true,provider_check_complete:true,
      complete_sweep:false,unread_inputs:summary}),
  }),env,{waitUntil(){}});
  assert.equal(res.status,200,'the quiet check reached the actual receipt decision');
  const row=store.db.prepare('SELECT last_ingest_at,last_complete_sweep_at FROM sources WHERE name=?').get('gmail');
  assert.equal(row.last_ingest_at,new Date(NOW).toISOString());assert.equal(row.last_complete_sweep_at,null);
  assert.equal((await sourceInventory(env,{now:NOW})).rows[0].receipt.latest_run.outcome,'partial');
  assert.equal((await freshnessReport(env,{now:NOW})).sources[0].unread_inputs.count,1);
});

test('Gmail CLI checkpoints the unread attachment and keeps accepting later mail',async t=>{
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const {fixture}=await import('./helpers/gmail-batch-fixture.mjs');
  const {toEnvelope}=await import('../connectors/gmail.mjs');
  const mime=Buffer.from(['From: sender@example.invalid','Subject: Synthetic attachment','MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="fixture"','','--fixture','Content-Type: text/plain','',
    'Readable synthetic correspondence about the agreed next review. '.repeat(5),'--fixture',
    'Content-Type: application/pdf','Content-Disposition: attachment; filename="synthetic.pdf"',
    'Content-Transfer-Encoding: base64','','c3ludGhldGlj','--fixture--',''].join('\r\n'));
  await fixture(async f=>{
    f.ids=['attachment-entry','healthy-entry'];
    f.customEnvelope=(id,opts,readOpts)=>id==='attachment-entry'?toEnvelope(async()=> 'synthetic',id,opts,readOpts):{
      version:'revision',envelope:{source_type:'gmail',source_id:id,title:'Synthetic correspondence',content:'Ordinary synthetic readable correspondence. '.repeat(4)}};
    f.providerFetch=()=>Response.json({raw:mime.toString('base64url'),labelIds:['INBOX'],historyId:'42',internalDate:String(NOW)});
    const run=await f.once();assert.ifError(run.error);
    assert.ok(f.reads.includes('attachment-entry'),'the CLI reached the actual mail extraction boundary');
    assert.ok(f.calls.flat().includes('healthy-entry'),'the later healthy mail reached the writer');
    assert.equal(run.state.unread_inputs.items['gmail:attachment-entry'].reason,'attachment');
    assert.equal(run.receipt.unread_inputs.count,1);assert.equal(run.receipt.complete_sweep,false);
  });
});

test('a complete approved OCR reading leaves the unread queue while keeping machine text unverified',async t=>{
  const {recordUnreadInput}=await import('../ingest/unread-inputs.mjs');
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'unread-ocr-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'scan.pdf'),scanPdf());const file=ingest.walk(root).files[0];
  let pages=0;const ocr=async()=>{pages++;return {text:'Synthetic statement for December 2026. The opening amount is 125 units. A reviewed deposit of 25 units brings the closing amount to 150 units. The stated figures are a fixture for reading the complete page and checking its recorded date.'};};
  ocr.maxPages=1;ocr.model='synthetic-reader';
  const prepared=await ingest.prepare(file,{sourceName:'fixture',ocr});
  assert.equal(pages,1,'the real scanned PDF rendered and reached the approved synthetic page callback');
  assert.equal(prepared.envelope.metadata.ocr.pages_unreadable,0);
  assert.equal(prepared.envelope.text_reliable,false,'a complete machine reading still requires verification');
  assert.equal(recordUnreadInput({},'scan.pdf','approved-reading',prepared,NOW),false,'read coverage is distinct from text reliability');
});

test('closed unread aggregates preserve existing cloud and provider omissions without source identities',async()=>{
  const {unreadInputsReason,parseUnreadInputs}=await import('../worker/src/lib/unread-inputs.js');
  const {localCloudWaitingReason,parseLocalCloudWaiting}=await import('../worker/src/lib/local-cloud-waiting.js');
  const {providerWithheldReason,parseProviderWithheldReason}=await import('../worker/src/lib/source-receipt.js');
  const summary={version:1,count:2,reasons:{scan:1,attachment:1},retrying:0,review:2};
  const waiting={files:3,folders:0,metadata_unavailable:false,bounded:false};
  const cloud=unreadInputsReason(summary,localCloudWaitingReason(waiting));
  assert.deepEqual(parseUnreadInputs(cloud),summary);assert.deepEqual(parseLocalCloudWaiting(cloud),waiting);
  const provider=unreadInputsReason(summary,providerWithheldReason({credential_detected:1}));
  assert.equal(parseProviderWithheldReason(provider,'gmail',1).count,1);
  assert.equal(parseUnreadInputs(provider).count,2);assert.ok(provider.length<=500);
  assert.equal(parseUnreadInputs(provider+'corrupt'),null);
});

test('an older Gmail extraction policy rechecks the mailbox through the bounded real CLI path',async t=>{
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const {fixture}=await import('./helpers/gmail-batch-fixture.mjs');
  const {createHash}=await import('node:crypto');
  const {gmailQuery,DEFAULT_EXCLUDED_LABEL_IDS}=await import('../connectors/gmail.mjs');
  await fixture(async f=>{
    f.ids=['synthetic-legacy-entry'];const state=f.state();
    state.gmail_policy_fingerprint=createHash('sha256').update(JSON.stringify({version:1,query:gmailQuery({since:null}),
      excludedLabelIds:[...DEFAULT_EXCLUDED_LABEL_IDS].sort(),extractionPolicyVersion:1,
      credentialScannerFingerprint:credentialScannerFingerprint(true)})).digest('hex');
    f.setState(state);const run=await f.once();assert.ifError(run.error);
    assert.ok(f.reads.includes('synthetic-legacy-entry'),'the legacy message reaches the actual entry boundary');
    assert.ok((f.listPages||f.fullLists||0)>0,'the new extraction policy takes the bounded mailbox recheck path');
    assert.equal(f.historyReads,0,'quiet history cannot certify old attachment contents as read');
  });
});

test('the receipt client requires acknowledgement of unread coverage instead of accepting an older silent response',async()=>{
  const {postSourceReceipt}=await import('../brain.mjs');
  const summary={version:1,count:1,reasons:{scan:1},retrying:0,review:1};
  const receipt={source:'fixture',status:'ready',run_id:'unread-ack',unread_inputs:summary};let calls=0;
  await assert.rejects(postSourceReceipt('https://fixture.invalid','fixture-unused',receipt,async()=>{
    calls++;return Response.json({source:'fixture',status:'ready',run_id:'unread-ack'});
  },{attempts:1}),/unread.*coverage.*confirm/i);
  assert.equal(calls,1,'the real receipt acknowledgement decision was reached');
  const acknowledged=await postSourceReceipt('https://fixture.invalid','fixture-unused',receipt,async()=>Response.json({...receipt}),{attempts:1});
  assert.deepEqual(acknowledged.unread_inputs,summary,'the acknowledged aggregate remains usable');
});
