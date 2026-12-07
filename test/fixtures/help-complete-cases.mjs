import { CURRENT_VERSION } from '../helpers/package-version.mjs';
export const NOW = Date.parse('2026-11-30T18:00:00Z');
const good = '2026-11-29T10:00:00Z';
const source = (kind, extra = {}) => ({kind, state:'ok', reason_code:'CHECK_OK', last_good_run_at:good,
  documents:10, pending:0, skipped:0, unsupported:0, schedule:'on', next_run:'2026-12-01T10:00:00Z', ...extra});
const base = () => ({productVersion:CURRENT_VERSION, completed:true, checks:[{name:'Node',status:'ok'}],
  bankConnection:'connected', claudeConfigured:true, keyPresent:true,
  diagnostics:{brain_host:'owner-a.invalid',os_version:'15.1.1',worker_version:'0.4.36',schema:72,accepting_documents:true,
    copies:[{version:'0.4.36'}],daily:'on',bank:[{state:'connected'}],
    answers:{claude:true,key_present:true,last_error:'none',questions:[]},
    update:{from:'0.4.34',to:'0.4.36',result:'completed',step:'complete',prompts:[],prompt_count:0},
    run:{kind:'doctor',time:'2026-11-30T17:55:00Z',lines:['CHECK_OK']}}});
export function cases(){
 const staleCodes=['SCHEDULE_OFF','SCHEDULE_OFF','SCHEDULE_OFF','SCHEDULE_OFF','CAPTURE_BLOCKED','AUTH_EXPIRED','RATE_LIMITED','INGEST_FAILED'];
 const a=base();a.sources=Array.from({length:14},(_,i)=>source(['gmail','drive','calendar','folder','imessage','imap','zoom','slack','notion','dropbox','upload','bank_feed','message','custom_api'][i],i<8?{state:'stale',reason_code:staleCodes[i],last_good_run_at:'2026-11-20T10:00:00Z',schedule:i<4?'off':'on'}:{}));
 a.diagnostics.messages=[{source:5,helper:'blocked',last_captured:'2026-11-20T10:00:00Z',blocked_by_message:true}];
 const b=base();b.diagnostics.brain_host='owner-b.invalid';b.diagnostics.copies.push({version:'0.4.29'});
 b.sources=[source('gmail',{documents:1072,skipped:3}),source('calendar',{documents:263}),source('folder',{documents:63}),source('bank_feed',{documents:11}),source('drive',{state:'stale',reason_code:'SAFETY_REVIEW_REQUIRED',documents:11,unsupported:4,last_good_run_at:'2026-11-20T10:00:00Z',drive:{decisions:{trashed:9,removed_or_access_lost:9,folder_descendant_review:3},matching_held:0,match_basis:'checkpoint',dry_run:{scanned:121,prepared:23,skipped:52,would_remove:52,unsupported_candidates:52,images:45,extensionless:4,shortcuts:3}}})];
 b.diagnostics.ready=6735;b.diagnostics.pending=0;b.diagnostics.unregistered=1;
 b.diagnostics.answers.questions=Array.from({length:8},(_,i)=>({question:i+1,status:[3,5].includes(i+1)?'pass':'not-checked',reason_code:[3,5].includes(i+1)?'CHECK_OK':'COVERAGE_INCOMPLETE',coverage:[3,5].includes(i+1)?'verified':'incomplete',difference:[3,5].includes(i+1)?'none':'unknown'}));
 b.diagnostics.update.prompt_count=null;b.diagnostics.update.prompts=null;
 const c=base();c.diagnostics.brain_host='owner-c.invalid';c.diagnostics.os_version='10.0.26100';c.sources=null;
 c.diagnostics.collection=[{part:'sources',status:'failed',code:'EACCES'},{part:'answers',status:'failed',code:'INVALID_DATA'}];
 c.diagnostics.update={from:'0.4.34',to:'0.4.36',result:'control-lost',step:'launcher',prompt_count:3,prompts:['CONFIRM_UPDATE','CONNECT_GOOGLE','ANSWER_SETUP']};
 c.diagnostics.run={kind:'update',time:'2026-11-30T17:55:00Z',lines:['Step launcher. Reason control-lost. Saved progress unknown.','engine WINDOWS_REQUIRED private content must disappear','broker control-lost']};
 return {'case-a':a,'case-b':b,'case-c':c};
}
