import test from 'node:test';
import assert from 'node:assert/strict';
import {CURRENT_VERSION} from './helpers/package-version.mjs';
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runSupportSend,recordHelpCheckup} from '../support-send.mjs';
import {collectLocalHelpEvidence,buildHelpEvidence} from '../help-evidence.mjs';
import {validHelpEvidence as validIntakeEvidence,projectHelpDaily} from '../help-intake-contract.mjs';
import {collectHelpBundle} from '../help-bundle-data.mjs';
import {helpNoteTool,sendHelpNote} from '../worker/src/lib/help-note.js';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {freshnessReport} from '../worker/src/lib/store-d1.js';
import {runCustomApiWorker} from '../worker/src/lib/custom-api.js';
const now=Date.parse('2026-12-11T16:00:00.000Z');
const stamp='2026-12-11T15:00:00.000Z';
const source={name:'fixture',kind:'custom_api',state:'broken',reason_code:'CONFIG_ENDPOINT_REDIRECT',
  issue_code:'CONFIG_ENDPOINT_REDIRECT',last_good_run_at:stamp,last_attempt_at:stamp};
const checkup={productVersion:CURRENT_VERSION,completed:true,sources:[source],checks:[{name:'network',status:'ok'}],
  diagnostics:{observed_at:stamp,bank_tie_out_reason:'tie_out_gap',daily_last_result:'failed',daily_last_run_age_h:1}};
test('gap 1: the diagnostic phrase collects and previews on Windows and Mac before sending',async t=>{
  const skill=readFileSync(new URL('../skills/financial-brain-technician/SKILL.md',import.meta.url),'utf8');
  const help=skill.split('## Help with my Brain')[1].split('## Reconnect Microsoft')[0];
  assert.match(help,/diagnostic help.*bounded CLI/);
  assert.doesNotMatch(help,/Use `brain_send_help_note` or cloud `send_help_note` first/);
  assert.match(help,/short note/);
  assert.match(helpNoteTool('fixture').description,/explicit yes/);
  for(const platform of ['win32','darwin']){
    const temp=mkdtempSync(join(tmpdir(),'helpdiag-'));
    t.after(()=>rmSync(temp,{recursive:true,force:true}));
    let collected=0,posts=0;
    const result=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{
      temp,now:()=>now,platform,productVersion:CURRENT_VERSION,readJournal:()=>'',write:()=>{},helpRecipients:[],
      runCheckup:async()=>{collected++;recordHelpCheckup(checkup,{temp,now:()=>now});},
      fetch:async()=>{posts++;throw new Error('unexpected transport');}
    });
    assert.equal(collected,1,'bounded diagnostic collector was reached');
    assert.equal(result.status,'prepared');assert.equal(result.payload.platform,platform);
    assert.match(result.review,/Source 1 custom_api: broken \(CONFIG_ENDPOINT_REDIRECT\)/);
    assert.equal(posts,0,'preview never sends');
  }
});
test('gap 2: saved reply preference needs only the one send decision',async t=>{
  const temp=mkdtempSync(join(tmpdir(),'helpdiag-reply-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  let preferences=0,questions=0,posts=0;
  recordHelpCheckup(checkup,{temp,now:()=>now});
  const deps={temp,now:()=>now,platform:'win32',productVersion:CURRENT_VERSION,readJournal:()=>'',write:()=>{},helpRecipients:[],
    readReplyPreference:()=>{preferences++;return 'owner@example.invalid';},
    ask:async()=>{questions++;return 'no';},
    fetch:async(_url,init)=>{posts++;const body=JSON.parse(init.body);return Response.json({ok:true,reference_id:body.reference_id});}};
  const prepared=await runSupportSend({prepare:true},deps);
  assert.equal(preferences,1,'saved reply decision reached');assert.equal(prepared.status,'prepared');
  assert.equal(prepared.payload.reply_to,'owner@example.invalid');assert.equal(questions,0);assert.equal(posts,0);
  const sent=await runSupportSend({approvedPreview:prepared.path,expectSha:prepared.sha256},deps);
  assert.equal(sent.status,'sent');assert.equal(posts,1);assert.equal(questions,0,'approved preview asks no second question');
  const declined=await runSupportSend({},deps);
  assert.equal(declined.status,'local');assert.equal(questions,1);assert.equal(posts,1,'decline reached send question and sent nothing');
});
test('gap 3: daily result and measured age survive both projections',()=>{
  const observe=last_result=>collectLocalHelpEvidence({checkup,manifest:{brain:{domain:'brain.invalid'}},now,
    daily:{enabled:true,last_result,last_run_at:stamp,reasonEvidence:{present:true,enabled:true,fired:true,last_run_at:stamp,exit_code:0}},
    installedCopies:[{version:CURRENT_VERSION}]});
  const failed=observe('failed'),complete=observe('complete');
  assert.ok(failed.diagnostics.daily_proof.fired);
  assert.notEqual(buildHelpEvidence(failed,now),buildHelpEvidence(complete,now));
  assert.match(buildHelpEvidence(failed,now),/Daily last result: failed; last run: 2026-12-11T15:00:00.000Z; age hours: 1/);
  assert.equal(collectHelpBundle(failed,now).daily.last_result,'failed');
  assert.equal(collectHelpBundle(failed,now).daily.last_run_age_h,1);
  assert.equal(collectHelpBundle(failed,now).daily.available,true);
  assert.ok(validIntakeEvidence(buildHelpEvidence(failed,now).split('\n').find(line=>line.startsWith('Daily last result:'))));
  const unavailable=projectHelpDaily({last_result:'private text',last_run_at:'2027-01-01T00:00:00Z',last_run_age_h:0},now);
  assert.equal(unavailable.available,false);assert.equal(unavailable.last_run_age_h,undefined);
  assert.equal(unavailable.last_run_at,undefined);
  assert.equal(projectHelpDaily(null,now).available,false,'unavailable optional daily data is still reportable');
});
test('gap 4: store redirect reason survives the reason table',()=>{
  const evidence=buildHelpEvidence(checkup,now);
  assert.match(evidence,/Source 1 custom_api: broken \(CONFIG_ENDPOINT_REDIRECT\)/);
  assert.match(evidence,/Reason source 1: CONFIG_ENDPOINT_REDIRECT \|/);
  assert.equal(collectHelpBundle(checkup,now).sources[0].issue_code,'CONFIG_ENDPOINT_REDIRECT');
});
test('gap 5: Outlook calendar reasons and missing consent remain explicit',async t=>{
  for(const reason_code of ['OUTLOOK_CALENDAR_REFRESH_PENDING','OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING','MICROSOFT_CALENDAR_SCOPE_MISSING']){
    const input={...checkup,sources:[{...source,kind:'microsoft',reason_code,issue_code:reason_code}]};
    const text=buildHelpEvidence(input,now);const bundle=collectHelpBundle(input,now);
    assert.ok(text.includes(`Source 1 microsoft: broken (${reason_code})`));
    assert.ok(text.includes(`Reason source 1: ${reason_code} |`));
    assert.equal(bundle.sources.length,1);assert.equal(bundle.sources[0].issue_code,reason_code);
  }
  const {helpMicrosoftCalendarStatus}=await import('../worker/src/lib/cloud-sync-status.js');
  const f=await createProductFixture();t.after(()=>f.close());f.env.CLOUD_MICROSOFT_ENABLED='1';
  f.raw("INSERT INTO microsoft_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,redirect_uri,client_id,token_sealed,scopes,account_id) VALUES('primary','fixture-state','fixture-browser',0,'https://fixture.invalid/callback','fixture-client','synthetic-sealed','Mail.Read','fixture-account')");
  const status=await helpMicrosoftCalendarStatus(f.env,now);
  assert.ok(f.seen.sql.some(sql=>sql.includes('microsoft_cloud_connections')),'actual consent decision reached');
  assert.equal(status.consent,'missing');assert.equal(status.reason_code,'MICROSOFT_CALENDAR_SCOPE_MISSING');
  assert.notEqual(status.state,'ok');
  const input={...checkup,diagnostics:{...checkup.diagnostics,microsoft_calendar:status}};
  assert.match(buildHelpEvidence(input,now),/Microsoft calendar: needs_you; consent: missing; enrolled: no/);
  assert.equal(collectHelpBundle(input,now).microsoft_calendar.consent,'missing');
  const calendarLine=buildHelpEvidence(input,now).split('\n').find(line=>line.startsWith('Microsoft calendar:'));
  assert.ok(validIntakeEvidence(calendarLine));
  f.raw("UPDATE microsoft_cloud_connections SET scopes='User.Read Mail.Read Calendars.Read'");
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at) VALUES('outlook','microsoft','ready',?,?)",stamp,stamp);
  const mailOnly=await helpMicrosoftCalendarStatus(f.env,now);
  assert.equal(mailOnly.consent,'granted');assert.equal(mailOnly.enrolled,false);assert.equal(mailOnly.state,'pending');
  assert.equal(mailOnly.last_success_at,null,'mail success is not calendar completion');
  assert.doesNotMatch(JSON.stringify(collectHelpBundle(input,now)),/fixture-account|synthetic-sealed|Mail.Read/);
  const unavailable={...checkup,diagnostics:{microsoft_calendar:null}};
  assert.equal(collectHelpBundle(unavailable,now).sources.length,1,'calendar unavailability preserves other source rows');
  assert.match(buildHelpEvidence(unavailable,now),/Microsoft calendar: unavailable; consent: unavailable/);
});
test('gap 6: attachment preserves the existing sign-in source state',()=>{
  const input={...checkup,sources:[{...source,kind:'gmail',state:'needs_you',reason_code:'AUTH_EXPIRED'}]};
  assert.match(buildHelpEvidence(input,now),/Source 1 gmail: needs_you/);
  const bundle=collectHelpBundle(input,now);assert.equal(bundle.sources.length,1);assert.equal(bundle.sources[0].state,'needs_you');
});
test('gap 7: both projections disclose gap, verified, or unavailable bank tie-out',()=>{
  assert.match(buildHelpEvidence(checkup,now),/Bank balance check: tie_out_gap/);
  assert.equal(collectHelpBundle(checkup,now).bank_tie_out,'gap');
  for(const state of ['verified','unavailable']){
    const input={...checkup,diagnostics:{bank_tie_out_status:state}};
    assert.match(buildHelpEvidence(input,now),new RegExp(`Bank tie-out: ${state}`));
    assert.equal(collectHelpBundle(input,now).bank_tie_out,state);
  }
  assert.equal(collectHelpBundle({...checkup,diagnostics:{}},now).bank_tie_out,'unavailable');
});
test('gap 8: a verified store save supplies its own successful receipt',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  const config={enabled:true,source:'fixture-store',base_url:'https://store.invalid/api',token_secret:'CUSTOM_API_TOKEN_FIXTURE',
    endpoints:[{name:'records',path:'/records',row_key:['id'],document:{group_by:[],title_template:'Synthetic records',body_template:'{{rows_table}}',fields:['id','value']}}]};
  Object.assign(f.env,{CUSTOM_API_CONFIG:JSON.stringify(config),CUSTOM_API_TOKEN_FIXTURE:'synthetic-bearer-value'});
  let reads=0,result;
  for(let i=0;i<20;i++){
    result=await runCustomApiWorker(f.env,{now:()=>new Date(now),fetchImpl:async()=>{reads++;return Response.json([{id:'row',value:3}]);},sleep:async()=>{}});
    if(result.status==='completed'&&result.saved!==false)break;
  }
  assert.ok(reads>0,'real provider pull was dispatched to an injected transport');
  assert.equal(result.status,'completed');assert.notEqual(result.saved,false);
  assert.equal(f.first("SELECT last_ingest_at FROM sources WHERE name='fixture-store'").last_ingest_at,new Date(now).toISOString());
  const report=await freshnessReport(f.env,{now});const row=report.sources.find(s=>s.name==='fixture-store');
  assert.ok(row,'real freshness SQL projection reached');assert.equal(row.state,'ok');assert.equal(row.last_good_run_at,new Date(now).toISOString());
  f.raw("UPDATE sources SET last_ingest_at='2026-12-11T17:00:00Z',status='error',stale_reason='CONFIG_ENDPOINT_REDIRECT' WHERE name='fixture-store'");
  const later=(await freshnessReport(f.env,{now:now+7200000})).sources.find(s=>s.name==='fixture-store');
  assert.equal(later.last_good_run_at,new Date(now).toISOString(),'a later failed ingest timestamp cannot replace verified success');
  assert.equal(f.first("SELECT COUNT(*) AS n FROM sync_runs WHERE source='fixture-store'").n,0);
});
test('gap 8: independently observed cloud success survives both projections',()=>{
  const input={...checkup,diagnostics:{...checkup.diagnostics,cloud_connections:[{provider:'microsoft',
    code:null,last_attempt_at:stamp,last_success_at:stamp}]}};
  assert.equal(input.diagnostics.cloud_connections.length,1);
  assert.notEqual(buildHelpEvidence(input,now),buildHelpEvidence(checkup,now));
  assert.match(buildHelpEvidence(input,now),/Cloud connection 1 microsoft:.*last success: 2026-12-11T15:00:00.000Z/);
  assert.equal(collectHelpBundle(input,now).cloud_connections[0].last_success_at,stamp);
  const malformed={...checkup,diagnostics:{cloud_connections:[{provider:{toString:'private-payload'}}]}};
  assert.doesNotThrow(()=>buildHelpEvidence(malformed,now));
  assert.equal(collectHelpBundle(malformed,now).sources.length,1);
  assert.doesNotMatch(JSON.stringify(collectHelpBundle(malformed,now)),/private-payload/);
});

test('fixture repair: Drive scope is echoed through the real ingest exit fetch fixture',t=>{
  const temp=mkdtempSync(join(tmpdir(),'helpdiag-scope-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const key=join(temp,'fixture-key');writeFileSync(key,'synthetic-key',{mode:0o600});
  const fixture=new URL('./fixtures/ingest-exit-fetch.mjs',import.meta.url).href;
  const scope={account_id:'fixture-account',grant_generation:1,policy_fingerprint:'a'.repeat(64),scope:{root_folder_ids:['fixture-root'],exclude_file_ids:[],include_my_drive_root_files:false,exclude_paths:[],exclude_name_parts:[],private_path_prefixes:[]}};
  const receipt={source:'drive',kind:'drive',status:'ready',run_id:'fixture-run',drive_scope:scope};
  const script=`await import(${JSON.stringify(fixture)});const response=await fetch('https://fixture.invalid/api/admin/brain/source-receipt',{method:'POST',body:${JSON.stringify(JSON.stringify(receipt))}});process.stdout.write(JSON.stringify(await response.json()));`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:temp,USERPROFILE:temp,BRAIN_NO_WRANGLER_LOGIN:'1',
      BRAIN_INGEST_EXIT_TEST:'drive-healthy',BRAIN_INGEST_EXIT_USER_ROOT:temp,BRAIN_TEST_ADMIN_KEY_FILE:key}});
  assert.equal(child.status,0,child.stderr);
  const response=JSON.parse(child.stdout);
  assert.equal(response.source,receipt.source);assert.equal(response.run_id,receipt.run_id,'receipt decision reached');
  assert.deepEqual(response.drive_scope,scope);
});
