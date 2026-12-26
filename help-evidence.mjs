import { captureIssueCode, imessageCaptureFailureReason } from "./operations/imessage-capture-proof.mjs";
import { driveFailureDetail, sourceFailureDetailLine, isSourceFailureDetailLine } from './worker/src/lib/source-receipt.js';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { release, homedir } from 'node:os';
import { dirname, join, resolve, delimiter } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { supportJournalPaths, supportScratchDirectory, writeSupportScratch, readSupportScratch } from './support-journal.mjs';
import { buildHelpDiagnostics, isHelpDiagnosticLine, sourceRecoveryLine } from './help-diagnostics.mjs';
import { safeAcceptanceFailures } from './operations/owner-checklist.mjs';
import { signInHelpLine, isSignInHelpLine } from './worker/src/lib/provider-signin.js';
import { helpWireVersion } from './worker/src/lib/version.js';
import { buildHelpReasonLines, HELP_REASONS_HEADER, validHelpReasonLine } from './help-reasons.mjs';
import { helpBankCode, helpHttpFields } from './worker/src/lib/help-bank-codes.js';
import { DAILY_MISSED_AFTER_H } from './worker/src/lib/health-causes.js';
import { dailySlotTimes } from './operations/health-causes.mjs';

import { codes, HELP_CHECKUP_FAILURES, commands, kinds as intakeKinds, states as intakeStates, bankStates, parts, results, steps,
  HELP_DAILY_MISSED_LINES, helpAnswerReasonLines, gmailAttachmentFields, gmailAttachmentLine, gmailStopFields, gmailStopLine, prompts, helperStates, date, host, osVersion, version as intakeVersion, bankYearCoverageLabel, validBankYearCounts,
  projectHelpCloudConnections, helpBankTieOut, projectHelpCalendar, projectHelpDaily, HELP_MAX_DIAGNOSTICS_BYTES, validHelpEvidence as validIntakeEvidence } from './help-intake-contract.mjs';
const version = value => intakeVersion(helpWireVersion(value));
const kinds = new Set([...intakeKinds, 'granola']);
const states = new Set([...intakeStates, 'needs_you']);

const DETAIL_BUDGET = HELP_MAX_DIAGNOSTICS_BYTES;
const number = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000 ? String(n) : 'unknown';
const bool = n => n === true ? 'yes' : n === false ? 'no' : 'unknown';
const pick = (set, n) => set.has(n) ? n : 'unknown';
export const helpEvidenceCode = n => pick(codes,n);

const schedule = n => n === true || n === 'on' ? 'on' : n === false || n === 'off' ? 'off' : 'unknown';
const reason = s => helpEvidenceCode(s.reason_code ?? s.issue_code ?? s.last_failure?.code ??
  (s.state==='ok' ? 'CHECK_OK' : s.state==='unscheduled' ? 'SCHEDULE_OFF' : s.state==='stale' ? 'SOURCE_STALE' : 'NOT_RECORDED'));

export function sanitizeHelpRunLine(line) {
  const words = typeof line==='string' ? line.match(/\b[A-Z][A-Z_0-9]{2,79}\b/gu) ?? [] : [];
  const code = words.find(word=>codes.has(word));
  return code ?? 'unknown';
}

/** Canonical, bounded text; raw names, messages, filenames and errors have no field. */
export function buildHelpEvidence(checkup = {}, now = Date.now(), journal, { includeReasons = true } = {}) {
  const d=checkup.diagnostics ?? {};
  const sources=Array.isArray(checkup.sources)?checkup.sources:[];
  const checks=(Array.isArray(checkup.checks)?checkup.checks:[]).flatMap(check=>buildHelpDiagnostics({checks:[check]},now).split('\n').filter(line=>line.startsWith('Check ')));
  const lines=[`Brain address: ${host(d.brain_host)}`,
    `Brain base URL: ${host(d.brain_host)==='unknown'?'unknown':'https://'+host(d.brain_host)}`,`OS version: ${osVersion(d.os_version)}`,
    `Worker version: ${version(d.worker_version)}`,
    `Observed at: ${date(d.observed_at,now)}`,`Checkup completion: ${checkup.completed===true?'completed':checkup.completed===false?'interrupted':'unknown'}`,
    `Brain schema: ${number(d.schema)}; accepting documents: ${bool(d.accepting_documents)}; ready: ${number(d.ready)}; pending: ${number(d.pending)}; unregistered: ${number(d.unregistered)}`];
  const append=(label,rows,budget)=>{
    let used=0,kept=0;
    for(const row of rows){if(used+Buffer.byteLength(row)+1>budget)break;lines.push(row);used+=Buffer.byteLength(row)+1;kept++;}
    if(kept<rows.length)lines.push(`Omitted ${label==='sources'?'source detail rows':label}: ${rows.length-kept}`);
  };
  append('checks',checks.map(line=>line+' '+(line.includes(': pass ')?'This check passed.':line.includes(': fail ')?'This check failed.':'This check needs attention.')),DETAIL_BUDGET);
  lines.push(`Source inventory: sources observed: ${number(Array.isArray(checkup.sources)?sources.length:null)}; stale: ${number(Array.isArray(checkup.sources)?sources.filter(s=>s?.state==='stale').length:null)}; schedules off: ${number(Array.isArray(checkup.sources)?sources.filter(s=>schedule(s?.schedule)==='off').length:null)}`);
  const sourceRows=[],failureRows=[];
  for(let i=0;i<sources.length;i++){
    const s=sources[i] ?? {},n=i+1;
    sourceRows.push(`Source ${n} ${pick(kinds,s.kind)}: ${pick(states,s.state)} (${reason(s)}); last good run: ${date(s.last_good_run_at,now)}; held: ${number(s.documents)}; pending: ${number(s.pending)}; skipped: ${number(s.skipped ?? s.gmail_unreadable_count)}; unsupported: ${number(s.unsupported)}; schedule: ${schedule(s.schedule)}; next run: ${schedule(s.schedule)==='off'?'none':date(s.next_run,now,true)}`);
    const recovery = sourceRecoveryLine(s,n);
    if (recovery) sourceRows.push(recovery);
    if(s.kind==='upload' && s.cloud_waiting) {
      const w=s.cloud_waiting;
      sourceRows.push(`Source ${n} cloud waiting: files: ${number(w.files)}; folders: ${number(w.folders)}; metadata unavailable: ${bool(w.metadata_unavailable)}; bounded: ${bool(w.bounded)}`);
    }
    if (s.kind === 'gmail') {
      const counts = gmailAttachmentLine(n, s.gmail_attachments);
      if (counts) sourceRows.push(counts);
      const line = gmailStopLine(n, s.gmail_stop);
      if (line) failureRows.push(line);
    }
    failureRows.push(sourceFailureDetailLine(s,n));
    const signIn = signInHelpLine(s.sign_in,n);
    if(signIn)failureRows.push(signIn);
    if(s.kind==='drive'){
      const v=s.drive ?? {},r=v.decisions ?? {};
      if(v.failure_detail)failureRows.push(sourceFailureDetailLine({...s,last_failure:v.failure_detail},n,'Drive'));
      const values=['trashed','removed_or_access_lost','folder_descendant_review','other'].filter(k=>Object.hasOwn(r,k)).map(k=>r[k]);
      const total=values.length && values.every(v=>Number.isSafeInteger(v)&&v>=0)?values.reduce((a,b)=>a+b,0):null;
      const folderChecks=v.internal_checks?.folders, fileChecks=v.internal_checks?.files;
      const checks=[folderChecks,fileChecks].every(n=>Number.isSafeInteger(n)&&n>=0) ? folderChecks+fileChecks : 0;
      if(checks) sourceRows.push(`Drive ${n}: internal checks that clear by themselves: ${number(checks)}; folder changes: ${number(folderChecks)}; skipped files: ${number(fileChecks)}`);
      if(!checks || total!==0) sourceRows.push(`Drive ${n}: pending decisions: ${number(total)}; trashed: ${number(r.trashed)}; removed or access lost: ${number(r.removed_or_access_lost)}; folder descendant review: ${number(r.folder_descendant_review)}; other: ${number(r.other)}; matching held documents: ${number(v.matching_held)}; comparison: ${pick(new Set(['checkpoint','worker-inventory']),v.match_basis)}`);
      const f=v.dry_run ?? {};
      sourceRows.push(`Drive ${n} dry run: at: ${date(f.at,now)}; scanned: ${number(f.scanned)}; prepared: ${number(f.prepared)}; skipped: ${number(f.skipped)}; would remove: ${number(f.would_remove)}; unsupported candidates: ${number(f.unsupported_candidates)}; images: ${number(f.images)}; extensionless: ${number(f.extensionless)}; shortcuts: ${number(f.shortcuts)}`);
    }
  }
  append('sources',[...sourceRows,...failureRows],DETAIL_BUDGET);
  const cloud=projectHelpCloudConnections(d.cloud_connections,now);
  lines.push(`Cloud connections observed: ${Array.isArray(d.cloud_connections)?number(d.cloud_connections.length):'unknown'}`);
  append('cloud',cloud.map(row=>`Cloud connection ${row.row} ${row.provider}: reason: ${row.code}; last attempt: ${date(row.last_attempt_at,now)}; last success: ${date(row.last_success_at,now)}`),DETAIL_BUDGET);
  const calendar=projectHelpCalendar(d.microsoft_calendar,now);
  lines.push(`Microsoft calendar: ${calendar.state}; consent: ${calendar.consent}; enrolled: ${bool(calendar.enrolled)}; reason: ${calendar.reason_code}; last success: ${date(calendar.last_success_at,now)}`);
  const messages=Array.isArray(d.messages)?d.messages:[];
  append('capture',messages.map(m=>`Messages ${number(m?.source)} last helper proof: helper: ${pick(helperStates,m?.helper)}; last captured: ${date(m?.last_captured,now)}; blocked by message: ${bool(m?.blocked_by_message)}`),DETAIL_BUDGET);
  append('capture',messages.filter(m=>m?.failure_detail).map(m=>sourceFailureDetailLine({kind:'imessage',last_failure:m.failure_detail},m.source,'Messages')),DETAIL_BUDGET);
  if(!messages.length)lines.push('Messages capture: unknown (NOT_RECORDED)');
  const a=d.answers ?? {},questions=Array.isArray(a.questions)?a.questions:[];
  const observedQuestions=questions.filter(q=>Number.isInteger(q?.question)&&q.question>=1&&q.question<=10);
  lines.push(`Answer configuration: Claude: ${schedule(a.claude ?? checkup.claudeConfigured)}; key present: ${bool(a.key_present ?? checkup.keyPresent)}; last answer error: ${helpEvidenceCode(a.last_error)}`);
  lines.push(`Answer self-check: questions observed: ${observedQuestions.length}; not checked: ${observedQuestions.filter(q=>q?.status==='not-checked').length}`);
  lines.push('Answer self-check expected questions: 10');
  lines.push(`Document citation check: ${a.document===true?'pass':a.document===false?'not-checked':'unknown'} (${a.document===true?'CHECK_OK':a.document===false?'DOCUMENT_CITATION_UNVERIFIED':'NOT_RECORDED'})`);
  append('questions',questions.map(q=>q?.question==null?`Answer receipt: not-checked (${helpEvidenceCode(q?.reason_code)})`:
    `Question ${number(q?.question)}: ${pick(new Set(['pass','fail','not-checked']),q?.status)} (${helpEvidenceCode(q?.reason_code)}); coverage: ${pick(new Set(['verified','limited','no_records','incomplete']),q?.coverage)}; difference: ${pick(new Set(['none','small','large']),q?.difference)}`),DETAIL_BUDGET);
  lines.push(...helpAnswerReasonLines(observedQuestions));
  if(!questions.length)lines.push('Answer questions: unknown (NOT_RECORDED)');
  const copies=Array.isArray(d.copies)?d.copies:[];
  lines.push(`Installed copies observed: ${Array.isArray(d.copies)?copies.length:'unknown'}`);
  append('copies',copies.map((c,i)=>`Installed copy ${i+1}: version: ${version(c?.version)}`),DETAIL_BUDGET);
  if(!copies.length)lines.push('Installed copies: unknown (NOT_RECORDED)');
  const u=d.update ?? {};
  lines.push(`Last update: at: ${date(u.at,now)}; from: ${version(u.from)}; to: ${version(u.to)}; result: ${pick(results,u.result)}; step: ${pick(steps,u.step)}; prompt count: ${number(u.prompt_count)}`);
  append('acceptance',safeAcceptanceFailures(u.acceptance_failures).map(row=>`Update acceptance: ${row.name} (${row.reason_code})`),DETAIL_BUDGET);
  lines.push(u.prompt_scope==='shared-cli'?'Update question coverage: shared CLI; other prompts: unknown.':'Update question coverage: unknown.');
  const promptRows=Array.isArray(u.prompts)?u.prompts:[];
  append('prompts',promptRows.map((p,i)=>`Update question ${i+1}: ${prompts.has(p)?p:'OTHER_PROMPT'}`),DETAIL_BUDGET);
  if(!Array.isArray(u.prompts))lines.push('Update questions: unknown (NOT_RECORDED)');
  lines.push(`Daily schedule: ${schedule(d.daily)}; next run: ${schedule(d.daily)==='off'?'none':date(d.daily_next_run,now,true)}`);
  const dailyResult=projectHelpDaily({last_result:d.daily_last_result,last_run_at:d.daily_last_run_at,observed_at:d.observed_at},now);
  lines.push(`Daily last result: ${dailyResult.last_result}; last run: ${date(dailyResult.last_run_at,now)}; age hours: ${number(dailyResult.last_run_age_h)}; observed at: ${date(dailyResult.observed_at,now)}; available: ${bool(dailyResult.available)}`);
  if(Object.hasOwn(HELP_DAILY_MISSED_LINES,d.daily_missed ?? ''))lines.push(HELP_DAILY_MISSED_LINES[d.daily_missed]);
  const dailySources=Array.isArray(d.daily_sources)&&d.daily_sources.every(s=>s&&number(s.source)!=='unknown'&&s.source>0)?d.daily_sources:null;
  lines.push(`Daily sources: ${dailySources===null?'unknown':dailySources.length?dailySources.slice(0,100).map(s=>`source ${number(s.source)} ${pick(kinds,s.kind)}`).join(', '):'none'}${dailySources?.length>100?`; omitted: ${dailySources.length-100}`:''}`);
  const banks=Array.isArray(d.bank)?d.bank:[];
  lines.push(`Bank connections observed: ${Array.isArray(d.bank)?banks.length:'unknown'}`);
  append('bank',banks.map((b,i)=>`Bank connection ${i+1}: ${pick(bankStates,b?.state)}`),DETAIL_BUDGET);
  if(!banks.length)lines.push(Array.isArray(d.bank)?'Bank connections: none':'Bank connections: unknown (NOT_RECORDED)');
  lines.push(`Bank tie-out: ${helpBankTieOut(d.bank_tie_out_status,d.bank_tie_out_reason)}`);
  if (d.bank_tie_out_reason === 'tie_out_gap') lines.push('Bank balance check: tie_out_gap');
  const { elapsed_months: elapsed, months_with_rows: counts } = d.bank_year_coverage ?? {};
  lines.push(validBankYearCounts(elapsed, counts)
    ? `${bankYearCoverageLabel}, out of ${elapsed} elapsed: ${counts.length ? counts.join(', ') : 'no accounts'}`
    : `${bankYearCoverageLabel}: unknown (NOT_RECORDED)`);
  const collection=Array.isArray(d.collection)?d.collection:[];
  for(const part of parts){const rows=collection.filter(c=>c?.part===part);const row=rows.find(c=>c.status==='failed') ?? rows.at(-1);
    lines.push(`Collection ${part}: ${row?.status==='ok'?'ok':row?.status==='failed'?'failed':'unavailable'} (${helpEvidenceCode(row?.code ?? 'NOT_RECORDED')})`);}
  let events=[];
  try {if(typeof journal==='string')events=journal.trim().split('\n').filter(Boolean).map(s=>{try{return JSON.parse(s);}catch{return {error_code:'INVALID_DATA'};}});} catch { /* Independent of every other collection. */ }
  const tail=events.slice(-40);
  lines.push(`Journal events: included: ${tail.length}; omitted older: ${Math.max(0,events.length-tail.length)}`);
  append('journal',tail.map((e,i)=>{
    const kind = e?.source === 'local' ? 'upload' : pick(intakeKinds, e?.source);
    const source = e?.command === 'ingest' ? `; source: ${kind}` : '';
    return `Journal ${i+1}: ${date(e?.timestamp,now)}; command: ${pick(commands,e?.command)}; code: ${helpEvidenceCode(e?.error_code)}${source}`;
  }),DETAIL_BUDGET);
  const run=d.run ?? {},rawLines=Array.isArray(run.lines)?run.lines:[];
  lines.push(`Latest run: ${pick(new Set(['doctor','update','installer']),run.kind)}; at: ${date(run.time,now)}; lines: ${Math.min(30,rawLines.length)}; omitted older: ${Math.max(0,rawLines.length-30)}`);
  append('run',rawLines.slice(-30).map((s,i)=>`Run line ${i+1}: ${sanitizeHelpRunLine(s)} (content redacted)`),DETAIL_BUDGET);
  if (!includeReasons) return boundHelpEvidence(mergeHelpRunEvidence(lines.join('\n'),d.run_evidence), DETAIL_BUDGET);
  const reasonLines = buildHelpReasonLines(checkup, Math.max(now, Date.parse(date(d.observed_at)) || now));
  if (typeof d.setup_reason === 'string' && d.setup_reason.startsWith('Reason Setup: ') &&
      validHelpReasonLine(d.setup_reason)) reasonLines.push(d.setup_reason);
  append('reason rows', reasonLines, 8500);
  return boundHelpEvidence(groupHelpReasons(mergeHelpRunEvidence(lines.join('\n'),d.run_evidence)), DETAIL_BUDGET);
}

/** Prefer useful failure evidence and newest tails when physical limits require
 * list summaries. Header counts always describe the retained rows accurately. */
export function omitHelpEvidenceDetail(rows){
  let index=rows.findLastIndex(s=>/^Source \d+ .*: (?:ok|manual|unscheduled) /u.test(s));
  if(index<0){const seen=new Set();index=rows.findIndex(s=>{const m=/^Installed copy \d+: version: (.+)$/u.exec(s);if(!m)return false;if(seen.has(m[1]))return true;seen.add(m[1]);return false;});}
  if(index<0){const seen=new Set();for(let i=rows.length-1;i>=0;i--){const m=/^Update question \d+: (.+)$/u.exec(rows[i]);if(m){if(seen.has(m[1])){index=i;break;}seen.add(m[1]);}}}
  if(index<0)index=rows.findLastIndex(s=>/^Bank connection \d+: connected$/u.test(s));
  if(index<0)index=rows.findLastIndex(s=>/^Check .*: pass /u.test(s));
  if(index<0)index=rows.findLastIndex(s=>/^(?:Source \d|Drive \d)/u.test(s));
  if(index<0)index=rows.findIndex((s,i)=>/^Journal \d/u.test(s)&&i!==rows.findLastIndex(r=>/^Journal \d/u.test(r)));
  if(index<0)index=rows.findIndex((s,i)=>s.startsWith('Run line ')&&i!==rows.findLastIndex(r=>r.startsWith('Run line ')));
  if(index<0)index=rows.findLastIndex(s=>s.startsWith('Update acceptance: '));
  if(index<0)index=rows.findLastIndex(s=>/^(?:Bank connection \d|Installed copy \d|Update question \d|Question \d|Answer receipt:|Check )/u.test(s));
  if(index<0)index=rows.findLastIndex(s=>s.startsWith('Reason Claude routine '));
  if(index<0)index=rows.findLastIndex(s=>/^Reason (?:source|bank) /u.test(s));
  if(index<0)return false;
  const [removed]=rows.splice(index,1);
  if(/^Journal \d/u.test(removed)){
    const h=rows.findIndex(s=>s.startsWith('Journal events:'));
    if(h>=0)rows[h]=rows[h].replace(/included: (\d+); omitted older: (\d+)/u,(_,a,b)=>`included: ${Math.max(0,Number(a)-1)}; omitted older: ${Number(b)+1}`);
  }
  if(removed.startsWith('Run line ')){
    const h=rows.findIndex(s=>s.startsWith('Latest run:'));
    if(h>=0)rows[h]=rows[h].replace(/lines: (\d+); omitted older: (\d+)/u,(_,a,b)=>`lines: ${Math.max(0,Number(a)-1)}; omitted older: ${Number(b)+1}`);
  }
  return true;
}
export function boundHelpEvidence(text,maxBytes=DETAIL_BUDGET){
  const rows=text.split('\n');let omitted=0;
  const output=()=>[...rows,...(omitted?[`Omitted detail rows: ${omitted}`]:[])].join('\n');
  while(Buffer.byteLength(output())>maxBytes){if(!omitHelpEvidenceDetail(rows))break;omitted++;}
  return output();
}

export function completeHelpEvidence(text,{journal,journalError,now,productVersion,checkupError,checkupAttemptError}={}){
  const fallback=buildHelpEvidence({productVersion,diagnostics:{os_version:release(),copies:[{version:productVersion}]}},now,journal);
  const original=validHelpEvidence(text)?text:fallback;
  const rows=original.split('\n');
  // Older receipts remain useful if a refresh fails. Derive only the public
  // origin from their already-validated host; never guess schedule membership.
  if(!rows.some(s=>s.startsWith('Brain base URL: '))){
    const address=rows.find(s=>s.startsWith('Brain address: '))?.slice(15);
    rows.push(`Brain base URL: ${host(address)==='unknown'?'unknown':'https://'+host(address)}`);
  }
  if(!rows.some(s=>s.startsWith('Daily sources: ')))rows.push('Daily sources: unknown');
  const journalRows=fallback.split('\n').filter(s=>s.startsWith('Journal ')||s.startsWith('Omitted journal:'));
  const start=rows.findIndex(s=>s.startsWith('Journal events:'));
  const end=rows.findIndex(s=>s.startsWith('Latest run:'));
  if(start>=0&&end>start)rows.splice(start,end-start,...journalRows);
  const index=rows.findIndex(s=>s.startsWith('Collection journal:'));
  if(index>=0)rows[index]=`Collection journal: ${journalError?'failed':journal===undefined?'unavailable':'ok'} (${journalError?helpEvidenceCode(journalError.code):journal===undefined?'NOT_RECORDED':'CHECK_OK'})`;
  const checkIndex=rows.findIndex(s=>s.startsWith('Collection checks:'));
  if(checkupError&&checkIndex>=0)rows[checkIndex]=`Collection checks: failed (${helpEvidenceCode(checkupError.code ?? 'RECEIPT_INVALID')})`;
  // The legacy wire sentence hardcodes a 60-second deadline. For a different
  // limit use the existing collection code, without misreporting the duration.
  if(checkupAttemptError?.code==='CHECKUP_TIMEOUT' && checkupAttemptError.timeoutMs != null &&
      checkupAttemptError.timeoutMs!==60_000 && checkIndex>=0){
    rows[checkIndex]='Collection checks: failed (CHECKUP_TIMEOUT)';
  }else if(checkupAttemptError){
    const code=HELP_CHECKUP_FAILURES.has(checkupAttemptError.code)?checkupAttemptError.code:'CHECKUP_FAILED';
    rows.push(`Checkup unavailable: ${HELP_CHECKUP_FAILURES.get(code)} (${code}).`);
  }
  try{
    const events=(journal??'').split('\n').filter(Boolean).map(s=>JSON.parse(s));
    const last=events.findLast(e=>e?.command==='ask');
    const at=rows.findIndex(s=>s.startsWith('Answer configuration:'));
    if(last&&at>=0)rows[at]=rows[at].replace(/last answer error: unknown$/u,'last answer error: '+helpEvidenceCode(last.error_code));
  }catch{/* The journal collection failure remains visible without dropping other parts. */}
  return rows.join('\n');
}

// Validation uses the same closed vocabulary as projection. It accepts no
// arbitrary plain line, including after a snapshot has been modified locally.
export function validHelpEvidence(text) {
  return validIntakeEvidence(text, line => {
    if (line === 'Bank balance check: tie_out_gap' || validHelpReasonLine(line) || isSignInHelpLine(line) ||
        isSourceFailureDetailLine(line) ||
        /^Source [1-9]\d{0,5} recovery: (?:reconnect_google|retry_refresh)$/u.test(line) ||
        /^Omitted reason rows: \d+$/u.test(line)) return true;
    if (line.startsWith('Check ')) {
      return ['This check passed.', 'This check failed.', 'This check needs attention.']
        .some(suffix => line.endsWith(' ' + suffix) && isHelpDiagnosticLine(line.slice(0, -suffix.length - 1)));
    }
    const source = /^Source ([1-9]\d{0,5}) ([a-z_]+): ([a-z_]+) \(/u.exec(line);
    if (!source || (!intakeKinds.has(source[2]) && source[2] !== 'granola') || !states.has(source[3])) return false;
    if (source[2] !== 'granola' && source[3] !== 'needs_you') return false;
    return validIntakeEvidence(line.replace(source[0], `Source ${source[1]} ${source[2] === 'granola' ? 'unknown' : source[2]}: ${source[3] === 'needs_you' ? 'broken' : source[3]} (`));
  });
}

/** Bounded regular-file read: no shell, key store, provider or credential helper. */
export function readHelpLocalJson(path,{publicMetadata=false}={}) {
  const before=lstatSync(path);
  if(!before.isFile()||before.nlink!==1||before.size>2*1024*1024||
    (!publicMetadata&&process.platform!=='win32'&&before.uid!==process.getuid?.()))throw Object.assign(new Error('Unsafe local observation'),{code:'UNSAFE_FILE'});
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
  try{const stat=fstatSync(fd);if(stat.ino!==before.ino||stat.dev!==before.dev||stat.size!==before.size||stat.mtimeMs!==before.mtimeMs)throw Object.assign(new Error('Changed observation'),{code:'UNSAFE_FILE'});
    const b=Buffer.alloc(stat.size);if(readSync(fd,b,0,b.length,0)!==b.length)throw new Error();
    const after=fstatSync(fd);if(stat.size!==after.size||stat.mtimeMs!==after.mtimeMs)throw new Error();
    try{return JSON.parse(b.toString('utf8'));}catch{throw Object.assign(new Error('Invalid local observation'),{code:'INVALID_DATA'});}
  }finally{closeSync(fd);}
}

// Large Gmail checkpoints exceed the help reader's size ceiling. Keep
// diagnostics bounded and reject an observation from any earlier checkpoint.
export function readGmailCounts(path, readJson = readHelpLocalJson) {
  try {
    const snapshot = readJson(path + '.gmail-counts');
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || snapshot.size !== file.size ||
        snapshot.mtime !== file.mtimeMs || snapshot.ino !== file.ino) return null;
    const fields = gmailAttachmentFields(snapshot.gmail_attachments);
    return fields.gmail_attachments ? { ...fields, older:snapshot.older === true, unread:snapshot.unread } : null;
  } catch { return null; }
}

function applyLocalIssue(s,issue,now){
  const at=Date.parse(issue?.observed_at);
  if(!s.name || issue?.source!==s.name || !(at<=now) || at<=Date.parse(s.last_attempt_at) ||
    at<=Date.parse(s.last_good_run_at) || helpEvidenceCode(issue.issue_code)==='unknown')return false;
  s.last_attempt_at=issue.observed_at;
  s.last_attempt_code=s.reason_code=issue.issue_code;
  delete s.provider_error_code;
  delete s.provider_error_message;
  delete s.last_attempt_refused;
  delete s.failed_documents;
  return true;
}

/** Did the last planned daily pass without a finished run? Unknown stays silent. */
export function localDailyMissed(manifest,daily,now) {
  const slots=daily?.enabled===true?dailySlotTimes(manifest,new Date(now)):null;
  if(!slots || now<=slots.last.getTime()+DAILY_MISSED_AFTER_H*3_600_000)return undefined;
  const ran=Date.parse(daily.last_run_at);
  if(!Number.isFinite(ran))return undefined;
  // A start a minute early is a clock difference, not yesterday's run.
  const open=ran<slots.last.getTime()-60_000 || daily.last_result==='failed' ||
    daily.last_result==='deferred' && !['daily_slot_already_checked','daily_no_source_check'].includes(daily.reason_code);
  return !open?undefined:daily.reason_code==='definition_obsolete'?'repair':'missed';
}

/** Reuse already-observed doctor data and local checkpoints, never rerun a check. */
export function collectLocalHelpEvidence({manifestPath,manifest={},checkup={},daily,workerSchedule,now=Date.now(),readJson=readHelpLocalJson,installedCopies=[],home=checkup.helpHome,sealed=false}={}) {
  const d={...checkup.diagnostics,observed_at:new Date(now).toISOString(),brain_host:manifest.brain?.domain ?? checkup.diagnostics?.brain_host,
    os_version:release(),copies:installedCopies.length?installedCopies:[{version:checkup.productVersion}],daily:daily?.enabled,
    daily_last_result:daily?.last_result,daily_last_run_at:daily?.last_run_at,
    daily_missed:localDailyMissed(manifest,daily,now),
    daily_next_run:daily?.next_run_at,daily_proof:daily?.reasonEvidence,collection:[...(checkup.diagnostics?.collection??[])]};
  const mark=(part,status,code)=>d.collection.push({part,status,code});
  if(number(d.schema)!=='unknown')mark('schema','ok','CHECK_OK');
  if(Array.isArray(d.bank))mark('bank','ok','CHECK_OK');
  const copyFailures=installedCopies.collectionFailures??[];
  if(copyFailures.length)for(const code of copyFailures)mark('copies','failed',code);
  else mark('copies','ok','CHECK_OK');
  mark('identity',host(d.brain_host)==='unknown'?'failed':'ok',host(d.brain_host)==='unknown'?'NOT_RECORDED':'CHECK_OK');
  mark('checks',Array.isArray(checkup.checks)?'ok':'failed',Array.isArray(checkup.checks)?'CHECK_OK':'NOT_RECORDED');
  d.answers={...d.answers,claude:checkup.claudeConfigured,key_present:checkup.keyPresent};
  const root=manifestPath?dirname(resolve(manifestPath)):null;
  const sources=Array.isArray(checkup.sources)?checkup.sources.map(s=>({...s})):null;
  // A failed first wake can precede registration of the fixed bank source.
  if(sources && !sources.some(s=>s.name==='bank_activity') &&
    d.daily_proof?.issues?.some(issue=>issue?.source==='bank_activity' &&
      Date.parse(issue.observed_at)<=now && helpEvidenceCode(issue.issue_code)!=='unknown')){
    sources.push({name:'bank_activity',kind:'bank_activity',state:'unknown'});
  }
  // Join exact source identities locally, then disclose only ordinal and kind.
  d.daily_sources=daily?.enabled===false?[]:Array.isArray(daily?.sourceNames)&&sources&&
    daily.sourceNames.every(name=>sources.some(s=>s.name===name))
    ? sources.flatMap((s,i)=>daily.sourceNames.includes(s.name)?[{source:i+1,kind:s.kind}]:[]):undefined;
  if(sources)for(const s of sources){
    // A laptop failure can precede any Worker request. Project the newer
    // attempt into both forms of Help, preserving the last proven success.
    for(const issue of d.daily_proof?.issues??[]){
      applyLocalIssue(s,issue,now);
    }
    // Use the same exact identifier on both sides; no one-sided normalisation.
    if(daily?.replacementSources?.includes(s.name))s.schedule_present=true;
    else if(daily?.boundSources?.includes(s.name)){
      s.schedule_present=true;
      s.schedule_fired=daily.reasonEvidence?.fired;
    }
    else if(daily?.inspectionUnknown!==true && daily?.present===false && daily?.requiredSources?.includes(s.name))s.schedule_present=false;
    if(daily?.replacementSources?.includes(s.name))s.schedule='on';
    else if(daily?.runnable===true && daily.sourceNames?.includes(s.name)){
      s.schedule='on';
      if(daily.next_run_at)s.next_run=daily.next_run_at;
    }
    else if(daily?.inspectionUnknown!==true && daily?.requiredSources?.includes(s.name))s.schedule='off';
    if(['custom_api','bank_feed','plaid','simplefin'].includes(s.kind)){
      s.schedule=workerSchedule===true&&s.worker_refresh==='active'?'on':workerSchedule===false?'off':undefined;
      if(s.kind==='custom_api'&&s.worker_refresh==='active'&&typeof workerSchedule==='boolean')s.schedule_present=workerSchedule;
    }
    if (s.kind === 'gmail' && typeof s.name === 'string') {
      if (root && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(s.name)) {
        const counts = readGmailCounts(join(root, '.brain-ingest-' + s.name + '.json'), readJson);
        if (counts) s.gmail_attachments = counts.gmail_attachments;
      }
      const issues = daily?.reasonEvidence?.issues;
      const last = Array.isArray(issues) && issues.findLast(row => row?.source === s.name);
      Object.assign(s, gmailStopFields(last?.gmail_stop));
    }
    if(s.kind!=='drive'||!root)continue;
    try{
      if(typeof s.name!=='string'||!/^[A-Za-z0-9_-]{1,100}$/u.test(s.name))throw Object.assign(new Error(),{code:'UNSAFE_FILE'});
      const state=readJson(join(root,`.brain-ingest-${s.name}.json`));
      const decisions={trashed:0,removed_or_access_lost:0,folder_descendant_review:0,other:0};let matched=0;
      const internal_checks={folders:0,files:0};
      const pending=state.drive_pending_removals;
      if(!pending||typeof pending!=='object'||Array.isArray(pending))throw Object.assign(new Error(),{code:'INVALID_DATA'});
      for(const [uid,r] of Object.entries(pending)){
        const held=Object.hasOwn(state.done??{},uid)||state.drive_accepted_parts?.[uid]||r?.stored_verified||
          state.drive_restore_pending?.[uid]||state.ingest_pending_families?.[uid];
        if(!held && r?.reason==='folder_change_needs_descendant_review'){internal_checks.folders++;continue;}
        if(!held && r?.reason==='source_policy'){internal_checks.files++;continue;}
        const k=r?.reason==='trashed'?'trashed':r?.reason==='removed_or_access_lost'?'removed_or_access_lost':['folder_changed','folder_change','folder_descendant_review','folder_change_needs_descendant_review','left_configured_roots'].includes(r?.reason)?'folder_descendant_review':'other';
        decisions[k]++;if(Object.hasOwn(state.done??{},uid))matched++;
      }
      let dryRun;
      try{dryRun=readDriveHelpDryRun({manifestPath,sourceName:s.name,home});}
      catch(e){mark('sources','failed',helpEvidenceCode(e?.code));}
      s.drive={...s.drive,failure_detail:driveFailureDetail(state, {
        feedCaughtUp:state.drive_incremental_last_run?.feed_caught_up,
        blocked:Boolean(state.drive_incremental_last_run?.progress_checked !== true || state.drive_change_page || state.drive_removal_recheck_error ||
          state.drive_repair && state.drive_repair.phase !== 'done'),
      }),decisions,internal_checks,matching_held:matched,match_basis:'checkpoint',dry_run:dryRun??state.help_full_walk_dry_run};
      s.pending=Object.keys(pending).length;s.unsupported=Object.values(state.drive_failures??{})
        .filter(f=>f?.retryable===false&&['unsupported_extension','unsupported_google_type'].includes(f?.code)).length;
      mark('sources','ok','CHECK_OK');
    }catch(e){mark('sources','failed',helpEvidenceCode(e?.code));}
  }
  if(sources)mark('sources','ok','CHECK_OK');else mark('sources','failed','NOT_RECORDED');
  if(root && manifest.corpora?.imessage?.enabled===true){
    try{const proof=readJson(join(root,'.brain-ingest-imessage.json.capture-proof'));
      // The scheduled capture command always uses the default source.
      let index=sources?.findIndex(s=>s.kind==='imessage' && s.name==='imessage') ?? -1;
      const reason=imessageCaptureFailureReason(proof);
      const issue_code=proof.complete===false ? captureIssueCode(reason) : null;
      if(sources && issue_code && Date.parse(proof.observed_at)<=now){
        if(index<0 && !sources.some(s=>s.name==='imessage')){
          index=sources.push({name:'imessage',kind:'imessage',state:'unknown'})-1;
        }
        if(index>=0 && applyLocalIssue(sources[index],{source:'imessage',issue_code,observed_at:proof.observed_at},now)){
          sources[index].capture_reason=reason;
        }
      }
      d.messages=[{source:index+1||null,
        helper:proof.reason==='full_disk_access_denied'?'permission-denied':proof.complete===true?'completed':proof.reason==='credential_refused'?'blocked':'unverified',
        last_captured:proof.last_captured_at,blocked_by_message:proof.blocked_by_message,
        ...(proof.complete===false ? {failure_detail:proof.failure_detail} : {})}];mark('capture','ok','CHECK_OK');
    }catch(e){mark('capture','failed',helpEvidenceCode(e?.code));}
  }
  try{
    const latest=readHelpRunEvidence({home,brainHost:manifest.brain?.domain});
    if(latest){d.run_evidence=latest;mark('update','ok','CHECK_OK');}
  }catch(e){mark('update','failed',helpEvidenceCode(e?.code));}
  try{
    const binding=helpSetupBinding(manifestPath,manifest);
    const latest=binding&&readHelpRunEvidence({home,kind:'setup',binding});
    d.setup_reason=latest?.diagnostics.split('\n').find(line=>line.startsWith('Reason Setup: '));
    if (sealed) {
      d.sealed_logs = readHelpRunEvidence({ home, kind: 'both', binding, brainHost: manifest.brain?.domain })
        .map(({ diagnostics, at, kind }) => ({
          at, kind, lines: diagnostics.split('\n').filter(line => line.startsWith('Run line ')),
        }));
    }
  }catch { /* An unavailable setup receipt cannot displace other findings. */ }
  return {...checkup,sources,diagnostics:d};
}

/** Read only explicitly supplied installation roots; never execute a launcher. */
export function helpInstalledCopies(roots,readJson=p=>readHelpLocalJson(p,{publicMetadata:true})){
  const failures=[];
  const copies=roots.flatMap(root=>{try{const p=readJson(join(root,'package.json'));return p.name==='brain-installer'&&version(p.version)!=='unknown'?[{version:p.version}]:[];}catch(e){if(e.code!=='ENOENT'&&e.code!=='ENOTDIR')failures.push(helpEvidenceCode(e.code));return [];}});
  Object.defineProperty(copies,'collectionFailures',{value:failures});return copies;
}

export function discoverHelpCopies({path=process.env.PATH??'',readJson=p=>readHelpLocalJson(p,{publicMetadata:true}),realpath=realpathSync}={}){
  const roots=new Set([dirname(fileURLToPath(import.meta.url))]);
  for(const dir of path.split(delimiter).filter(Boolean)){
    roots.add(resolve(dir,'../lib/node_modules/brain-installer'));
    try{roots.add(dirname(realpath(join(dir,process.platform==='win32'?'brain.cmd':'brain'))));}catch{/* Absent launcher. */}
  }
  return helpInstalledCopies([...roots],readJson);
}

const RUN_FILE=/^(run-(\d{13})-[a-f0-9]{32})-(\d{6})\.json$/u;
function helpRunRoot(home,create=false){
  const p=supportJournalPaths({root:home??homedir()});
  if(create)for(const dir of [p.brainRoot,p.supportRoot,join(p.supportRoot,'help-runs')])supportScratchDirectory(dir);
  return join(p.supportRoot,'help-runs');
}
/** Persistent metadata receipt. No raw prompt text or response is ever stored. */
export function helpSetupBinding(manifestPath, manifest) {
  const account = manifest?.infrastructure?.cloudflare?.account_id;
  const slug = manifest?.client?.slug;
  if (!manifestPath || !account || !slug) return null;
  return createHash('sha256').update(JSON.stringify([realpathSync(manifestPath), account, slug])).digest('hex');
}

export function recordHelpRunEvidence({brainHost,update,setup,run,binding},settings={}){
  const {home,now=Date.now,random=randomBytes}=settings;
  const d=buildHelpEvidence({diagnostics:{brain_host:brainHost,update,setup,run}},now());
  if(!validHelpEvidence(d))throw Object.assign(new Error('Invalid run evidence'),{code:'INVALID_DATA'});
  const root=helpRunRoot(home,true);
  settings.runId??=`run-${now()}-${random(16).toString('hex')}`;
  settings.sequence=(settings.sequence??0)+1;
  if(!/^run-\d{13}-[a-f0-9]{32}$/u.test(settings.runId)||settings.sequence>999999)throw new Error('Invalid run identity');
  const path=join(root,`${settings.runId}-${String(settings.sequence).padStart(6,'0')}.json`);
  if(setup&&!/^[a-f0-9]{64}$/u.test(binding??''))throw new Error('Invalid setup binding');
  writeSupportScratch(path,JSON.stringify({format_version:1,diagnostics:d,...(setup?{binding}: {})}));return path;
}
export function readHelpRunEvidence({home,brainHost,kind='update',binding}={}){
  const root=helpRunRoot(home);let names;
  try{names=readdirSync(root).filter(s=>RUN_FILE.test(s)).sort().reverse();}catch(e){if(e.code==='ENOENT')return kind==='both'?[]:null;throw e;}
  const groups=new Map();
  for(const name of names){const m=RUN_FILE.exec(name);if(!groups.has(m[1]))groups.set(m[1],name);}
  names=[...groups.values()];
  let selected=null,selectedAt=null;
  const logs=[];
  for(const name of names.slice(0,200)){
    const stamp=RUN_FILE.exec(name)[2];
    if(selectedAt!==null&&stamp<selectedAt)break;
    const r=JSON.parse(readSupportScratch(join(root,name),24000));
    if(r.format_version!==1||!validHelpEvidence(r.diagnostics))throw Object.assign(new Error('Invalid run evidence'),{code:'INVALID_DATA'});
    const lines=r.diagnostics.split('\n');
    const isSetup=lines.some(line=>line.startsWith('Reason Setup: '));
    if (kind==='both') {
      const bound = isSetup ? binding && r.binding===binding
        : host(brainHost)!=='unknown' && lines.includes('Brain address: '+host(brainHost));
      if (!bound) continue;
      if (logs.some(row => row.at===new Date(Number(stamp)).toISOString())) {
        throw Object.assign(new Error('Ambiguous run ordering'),{code:'AMBIGUOUS_RUN_ORDER'});
      }
      if (logs.length===2) break;
      logs.push({ diagnostics:r.diagnostics, at:new Date(Number(stamp)).toISOString(), kind:isSetup?'setup':'update' });
      continue;
    }
    if(kind==='setup'? !isSetup||r.binding!==binding : isSetup||!lines.includes('Brain address: '+host(brainHost)))continue;
    if(selected)throw Object.assign(new Error('Ambiguous run ordering'),{code:'AMBIGUOUS_RUN_ORDER'});
    selected={diagnostics:r.diagnostics};selectedAt=stamp;
  }
  return kind==='both'?logs:selected;
}

const driveBinding=(manifestPath,sourceName)=>createHash('sha256').update(JSON.stringify([realpathSync(manifestPath),sourceName])).digest('hex');
export function recordDriveHelpDryRun({manifestPath,sourceName,counts},{home,now=Date.now}={}){
  const root=helpRunRoot(home,true),binding=driveBinding(manifestPath,sourceName);
  const safe=Object.fromEntries(['scanned','prepared','skipped','would_remove','unsupported_candidates','images','extensionless','shortcuts'].map(k=>[k,number(counts?.[k])==='unknown'?null:counts[k]]));
  safe.at=new Date(now()).toISOString();
  writeSupportScratch(join(root,`drive-${binding}-${now()}-${randomBytes(8).toString('hex')}.json`),JSON.stringify(safe));
}
export function readDriveHelpDryRun({manifestPath,sourceName,home}){
  const root=helpRunRoot(home),prefix=`drive-${driveBinding(manifestPath,sourceName)}-`;
  let names;try{names=readdirSync(root).filter(n=>n.startsWith(prefix)&&/^drive-[a-f0-9]{64}-\d{13}-[a-f0-9]{16}\.json$/u.test(n)).sort();}catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(!names.length)return null;
  if(names.length>1&&names.at(-1).slice(prefix.length,prefix.length+13)===names.at(-2).slice(prefix.length,prefix.length+13))throw Object.assign(new Error('Ambiguous preview'),{code:'INVALID_DATA'});
  return JSON.parse(readSupportScratch(join(root,names.at(-1)),4096));
}
export function mergeHelpRunEvidence(diagnostics,run){
  if(!run?.diagnostics||!validHelpEvidence(run.diagnostics))return diagnostics;
  const oldTime=Date.parse(diagnostics?.match(/^Latest run: .*; at: ([^;]+)/mu)?.[1]??'');
  const newTime=Date.parse(run.diagnostics.match(/^Latest run: .*; at: ([^;]+)/mu)?.[1]??'');
  const prefix=['Last update:','Reason Update:','Update acceptance:','Omitted acceptance:','Update question ','Update questions:','Omitted prompts:',
    ...(!Number.isFinite(oldTime)||newTime>=oldTime?['Latest run:','Run line ','Omitted run:']:[])];
  const fresh=run.diagnostics.split('\n').filter(s=>prefix.some(p=>s.startsWith(p)));
  const original=(diagnostics??run.diagnostics).split('\n').filter(s=>!prefix.some(p=>s.startsWith(p)));
  const i=original.findIndex(s=>s.startsWith('Collection update:'));if(i>=0)original[i]='Collection update: ok (CHECK_OK)';
  return [...original,...fresh].join('\n');
}

export function groupHelpReasons(text, extra = []) {
  const lines = text.split('\n').filter(line => line !== HELP_REASONS_HEADER);
  const isReason = line => line.startsWith('Reason ') || line.startsWith('Omitted reason rows: ');
  const reasons = [...lines.filter(isReason), ...extra];
  return [...lines.filter(line => !isReason(line)), ...(reasons.length ? [HELP_REASONS_HEADER, ...reasons] : [])].join('\n');
}

export function helpOwnerReasonLines(checkup, now) {
  // Shown on this computer only: the exact code and the number of the bank's answer.
  // The note itself keeps to the lines the website knows.
  const bankLine = (line, start, row, code, rest) => {
    const bank = checkup.diagnostics.bank[row - 1], http = helpHttpFields(bank.http_status);
    return start + helpBankCode(bank.reason_code) + rest + (http.http_status ? ` | HTTP ${http.http_status}${http.http_redirect ? ' (redirect)' : ''}` : '');
  };
  const rows = buildHelpEvidence(checkup, now).split('\n').filter(line =>
    line.startsWith('Reason ') && line !== HELP_REASONS_HEADER)
    .map(line => line.replace(/^(Reason bank (\d+): )(\S+)(.*)$/u, bankLine));
  return rows.length ? [HELP_REASONS_HEADER, ...rows] : [];
}
