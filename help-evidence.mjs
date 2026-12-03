import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { release, homedir } from 'node:os';
import { dirname, join, resolve, delimiter } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SUPPORT_COMMANDS, SUPPORT_ERROR_CODES, supportJournalPaths, supportScratchDirectory, writeSupportScratch, readSupportScratch } from './support-journal.mjs';
import { buildHelpDiagnostics, isHelpDiagnosticLine } from './help-diagnostics.mjs';
import { ACCEPTANCE_REASON_CODES, safeAcceptanceFailures } from './operations/owner-checklist.mjs';

// Support output is a closed language, never a redacted copy of arbitrary text.
// Even a known error in a line containing a key or a message emits ONLY its code.
const codes = new Set([...SUPPORT_ERROR_CODES, ...ACCEPTANCE_REASON_CODES, 'none', 'unknown', 'CHECK_OK', 'CHECK_WARN', 'CHECK_FAIL',
  ...Array.from({length:200},(_,i)=>`HTTP_${400+i}`),
  'EACCES', 'ENOENT', 'EPERM', 'INVALID_DATA', 'UNSAFE_FILE', 'NOT_RECORDED', 'COLLECTION_FAILED',
  'COVERAGE_INCOMPLETE', 'RECEIPT_INVALID', 'TRANSPORT_FAILED', 'CAPTURE_BLOCKED', 'WINDOWS_REQUIRED',
  'HISTORY_UNVERIFIED', 'SOURCE_STALE', 'SCHEDULE_OFF', 'HELPER_NOT_RUNNING', 'UNSUPPORTED_FILES',
  'DRIVE_CHECKPOINT_PENDING', 'IMESSAGE_OPEN_CONVERSATIONS', 'NO_VERIFIED_WORK',
  'CONFIG_ENDPOINT_REDIRECT', 'CONFIG_TEMPLATE_FIELD_MISSING', 'CONFIG_WORKER_SETTING_INVALID',
  'CONFIG_SOURCE_NAME_CLASH', 'CONFIG_SOURCE_IDENTITY_UNVERIFIED', 'CONFIG_BACKEND_UNSUPPORTED',
  'DUPLICATE_ROW_KEY', 'INVALID_RESPONSE', 'INVALID_ROW_KEY', 'PERSISTENCE_VERIFY_FAILED',
  'REDIRECT_REFUSED', 'RESPONSE_TOO_LARGE', 'RUN_BUSY', 'SECRET_IN_RESPONSE',
  'CONFIDENCE_UNAVAILABLE','ORACLE_LIMIT_EXCEEDED','ENGINE_INCOMPLETE','ENGINE_TRUNCATED',
  'FIGURE_UNAVAILABLE','RESULT_KEYS_MISMATCH','FIGURE_MISMATCH','NO_RECORDS','SELFCHECK_QUERY_FAILED',
  'STEP_STARTED','PROMPT_ASKED','RUN_COMPLETED','DOCUMENT_CITATION_UNVERIFIED',
  'AMBIGUOUS_RUN_ORDER','CHECKUP_EXPIRED','CHECKUP_CLOCK_INVALID','CHECKUP_VERSION_MISMATCH']);
const commands = new Set(SUPPORT_COMMANDS);
const kinds = new Set(['upload','drive','message','email','gmail','imap','calendar','folder','outlook','imessage',
  'whatsapp','iphone-backup','zoom','plaid','simplefin','bank_feed','bank_activity','quickbooks','custom_api',
  'dropbox','box','hubspot','microsoft','notion','obsidian','slack']);
const states = new Set(['ok','never_synced','stale','broken','review','indexing','manual','unscheduled','unregistered','unknown']);
const bankStates = new Set(['connected','not-connected','sign-in-required','reconnect-required','waiting','attention','unknown']);
const parts = new Set(['identity','checks','sources','capture','answers','update','copies','schema','daily','bank','journal','run','readiness']);
const results = new Set(['started','completed','failed','interrupted','control-lost','unknown']);
const steps = new Set(['launcher','broker','engine','preflight','discovery','lock','inventory','pause','bookmark',
  'migrate','deploy','verify','selfcheck','daily','capture','assistant','complete','unknown']);
const prompts = new Set(['CONFIRM_UPDATE','CONNECT_GOOGLE','ANSWER_SETUP','CONFIRM_REMOVAL','SIGN_IN','OTHER_PROMPT']);
const helperStates = new Set(['running','completed','blocked','stopped','not-installed','permission-denied','unverified','unknown']);
const versionRE = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?$/u;
const DETAIL_BUDGET = 21000;
const number = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000 ? String(n) : 'unknown';
const bool = n => n === true ? 'yes' : n === false ? 'no' : 'unknown';
const pick = (set, n) => set.has(n) ? n : 'unknown';
export const helpEvidenceCode = n => pick(codes,n);
const version = n => typeof n === 'string' && versionRE.test(n) ? n : 'unknown';
const schedule = n => n === true || n === 'on' ? 'on' : n === false || n === 'off' ? 'off' : 'unknown';
function date(n, now = Infinity, future = false) {
  if (typeof n !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/u.test(n)) return 'unknown';
  const ms=Date.parse(n);
  return Number.isFinite(ms) && (future || ms <= now) && new Date(ms).toISOString().slice(0,10)===n.slice(0,10) ? n : 'unknown';
}
function host(n) {
  // Address only: never credentials, path, query, fragment, port or an email.
  return typeof n==='string' && n.length<=253 && n===n.toLowerCase() &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(n) &&
    !/(?:^|[.-])(?:sk-proj|sk-ant|bearer|access-token|password|secret)(?:[.-]|$)/iu.test(n) ? n : 'unknown';
}
const osVersion = n => typeof n==='string' && /^\d{1,5}(?:\.\d{1,5}){0,3}$/u.test(n) ? n : 'unknown';
const reason = s => helpEvidenceCode(s.reason_code ?? s.issue_code ?? s.last_failure?.code ??
  (s.state==='ok' ? 'CHECK_OK' : s.state==='unscheduled' ? 'SCHEDULE_OFF' : s.state==='stale' ? 'SOURCE_STALE' : 'NOT_RECORDED'));

export function sanitizeHelpRunLine(line) {
  const words = typeof line==='string' ? line.match(/\b[A-Z][A-Z_0-9]{2,79}\b/gu) ?? [] : [];
  const code = words.find(word=>codes.has(word));
  return code ?? 'unknown';
}

/** Canonical, bounded text; raw names, messages, filenames and errors have no field. */
export function buildHelpEvidence(checkup = {}, now = Date.now(), journal) {
  const d=checkup.diagnostics ?? {};
  const sources=Array.isArray(checkup.sources)?checkup.sources:[];
  const checks=(Array.isArray(checkup.checks)?checkup.checks:[]).flatMap(check=>buildHelpDiagnostics({checks:[check]},now).split('\n').filter(line=>line.startsWith('Check ')));
  const lines=[`Brain address: ${host(d.brain_host)}`,`OS version: ${osVersion(d.os_version)}`,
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
  const sourceRows=[];
  for(let i=0;i<sources.length;i++){
    const s=sources[i] ?? {},n=i+1;
    sourceRows.push(`Source ${n} ${pick(kinds,s.kind)}: ${pick(states,s.state)} (${reason(s)}); last good run: ${date(s.last_good_run_at,now)}; held: ${number(s.documents)}; pending: ${number(s.pending)}; skipped: ${number(s.skipped ?? s.gmail_unreadable_count)}; unsupported: ${number(s.unsupported)}; schedule: ${schedule(s.schedule)}; next run: ${schedule(s.schedule)==='off'?'none':date(s.next_run,now,true)}`);
    if(s.kind==='drive'){
      const v=s.drive ?? {},r=v.decisions ?? {};
      const values=['trashed','removed_or_access_lost','folder_descendant_review','other'].filter(k=>Object.hasOwn(r,k)).map(k=>r[k]);
      const total=values.length && values.every(v=>Number.isSafeInteger(v)&&v>=0)?values.reduce((a,b)=>a+b,0):null;
      sourceRows.push(`Drive ${n}: pending decisions: ${number(total)}; trashed: ${number(r.trashed)}; removed or access lost: ${number(r.removed_or_access_lost)}; folder descendant review: ${number(r.folder_descendant_review)}; other: ${number(r.other)}; matching held documents: ${number(v.matching_held)}; comparison: ${pick(new Set(['checkpoint','worker-inventory']),v.match_basis)}`);
      const f=v.dry_run ?? {};
      sourceRows.push(`Drive ${n} dry run: at: ${date(f.at,now)}; scanned: ${number(f.scanned)}; prepared: ${number(f.prepared)}; skipped: ${number(f.skipped)}; would remove: ${number(f.would_remove)}; unsupported candidates: ${number(f.unsupported_candidates)}; images: ${number(f.images)}; extensionless: ${number(f.extensionless)}; shortcuts: ${number(f.shortcuts)}`);
    }
  }
  append('sources',sourceRows,DETAIL_BUDGET);
  const messages=Array.isArray(d.messages)?d.messages:[];
  append('capture',messages.map(m=>`Messages ${number(m?.source)} last helper proof: helper: ${pick(helperStates,m?.helper)}; last captured: ${date(m?.last_captured,now)}; blocked by message: ${bool(m?.blocked_by_message)}`),DETAIL_BUDGET);
  if(!messages.length)lines.push('Messages capture: unknown (NOT_RECORDED)');
  const a=d.answers ?? {},questions=Array.isArray(a.questions)?a.questions:[];
  const observedQuestions=questions.filter(q=>Number.isInteger(q?.question)&&q.question>=1&&q.question<=10);
  lines.push(`Answer configuration: Claude: ${schedule(a.claude ?? checkup.claudeConfigured)}; key present: ${bool(a.key_present ?? checkup.keyPresent)}; last answer error: ${helpEvidenceCode(a.last_error)}`);
  lines.push(`Answer self-check: questions observed: ${observedQuestions.length}; not checked: ${observedQuestions.filter(q=>q?.status==='not-checked').length}`);
  lines.push('Answer self-check expected questions: 10');
  lines.push(`Document citation check: ${a.document===true?'pass':a.document===false?'not-checked':'unknown'} (${a.document===true?'CHECK_OK':a.document===false?'DOCUMENT_CITATION_UNVERIFIED':'NOT_RECORDED'})`);
  append('questions',questions.map(q=>q?.question==null?`Answer receipt: not-checked (${helpEvidenceCode(q?.reason_code)})`:
    `Question ${number(q?.question)}: ${pick(new Set(['pass','fail','not-checked']),q?.status)} (${helpEvidenceCode(q?.reason_code)}); coverage: ${pick(new Set(['verified','limited','no_records','incomplete']),q?.coverage)}; difference: ${pick(new Set(['none','small','large']),q?.difference)}`),DETAIL_BUDGET);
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
  const banks=Array.isArray(d.bank)?d.bank:[];
  lines.push(`Bank connections observed: ${Array.isArray(d.bank)?banks.length:'unknown'}`);
  append('bank',banks.map((b,i)=>`Bank connection ${i+1}: ${pick(bankStates,b?.state)}`),DETAIL_BUDGET);
  if(!banks.length)lines.push(Array.isArray(d.bank)?'Bank connections: none':'Bank connections: unknown (NOT_RECORDED)');
  const collection=Array.isArray(d.collection)?d.collection:[];
  for(const part of parts){const rows=collection.filter(c=>c?.part===part);const row=rows.find(c=>c.status==='failed') ?? rows.at(-1);
    lines.push(`Collection ${part}: ${row?.status==='ok'?'ok':row?.status==='failed'?'failed':'unavailable'} (${helpEvidenceCode(row?.code ?? 'NOT_RECORDED')})`);}
  let events=[];
  try {if(typeof journal==='string')events=journal.trim().split('\n').filter(Boolean).map(s=>{try{return JSON.parse(s);}catch{return {error_code:'INVALID_DATA'};}});} catch { /* Independent of every other collection. */ }
  const tail=events.slice(-40);
  lines.push(`Journal events: included: ${tail.length}; omitted older: ${Math.max(0,events.length-tail.length)}`);
  append('journal',tail.map((e,i)=>`Journal ${i+1}: ${date(e?.timestamp,now)}; command: ${pick(commands,e?.command)}; code: ${helpEvidenceCode(e?.error_code)}`),DETAIL_BUDGET);
  const run=d.run ?? {},rawLines=Array.isArray(run.lines)?run.lines:[];
  lines.push(`Latest run: ${pick(new Set(['doctor','update','installer']),run.kind)}; at: ${date(run.time,now)}; lines: ${Math.min(30,rawLines.length)}; omitted older: ${Math.max(0,rawLines.length-30)}`);
  append('run',rawLines.slice(-30).map((s,i)=>`Run line ${i+1}: ${sanitizeHelpRunLine(s)} (content redacted)`),DETAIL_BUDGET);
  return boundHelpEvidence(mergeHelpRunEvidence(lines.join('\n'),d.run_evidence),DETAIL_BUDGET);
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
  if(index<0)index=rows.findIndex(s=>/^Journal \d/u.test(s));
  if(index<0)index=rows.findIndex(s=>s.startsWith('Run line '));
  if(index<0)index=rows.findLastIndex(s=>s.startsWith('Update acceptance: '));
  if(index<0)index=rows.findLastIndex(s=>/^(?:Bank connection \d|Installed copy \d|Update question \d|Question \d|Answer receipt:|Check )/u.test(s));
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

export function completeHelpEvidence(text,{journal,journalError,now,productVersion,checkupError}={}){
  const fallback=buildHelpEvidence({productVersion,diagnostics:{os_version:release(),copies:[{version:productVersion}]}},now,journal);
  const original=validHelpEvidence(text)?text:fallback;
  const rows=original.split('\n');
  const journalRows=fallback.split('\n').filter(s=>s.startsWith('Journal ')||s.startsWith('Omitted journal:'));
  const start=rows.findIndex(s=>s.startsWith('Journal events:'));
  const end=rows.findIndex(s=>s.startsWith('Latest run:'));
  if(start>=0&&end>start)rows.splice(start,end-start,...journalRows);
  const index=rows.findIndex(s=>s.startsWith('Collection journal:'));
  if(index>=0)rows[index]=`Collection journal: ${journalError?'failed':journal===undefined?'unavailable':'ok'} (${journalError?helpEvidenceCode(journalError.code):journal===undefined?'NOT_RECORDED':'CHECK_OK'})`;
  const checkIndex=rows.findIndex(s=>s.startsWith('Collection checks:'));
  if(checkupError&&checkIndex>=0)rows[checkIndex]=`Collection checks: failed (${helpEvidenceCode(checkupError.code ?? 'RECEIPT_INVALID')})`;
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
  if(typeof text!=='string'||!text||Buffer.byteLength(text)>21000)return false;
  const numeric='(?:unknown|0|[1-9]\\d{0,9})',dt='(?:unknown|\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z)?)';
  const grammar=[
    /^Checkup completion: (?:completed|interrupted|unknown)$/u,
    new RegExp(`^Brain schema: ${numeric}; accepting documents: (?:yes|no|unknown); ready: ${numeric}; pending: ${numeric}; unregistered: ${numeric}$`,'u'),
    new RegExp(`^Source inventory: sources observed: ${numeric}; stale: ${numeric}; schedules off: ${numeric}$`,'u'),
    new RegExp(`^Source ${numeric} (${[...kinds,'unknown'].join('|')}): (${[...states].join('|')}) \\(([^)]+)\\); last good run: ${dt}; held: ${numeric}; pending: ${numeric}; skipped: ${numeric}; unsupported: ${numeric}; schedule: (?:on|off|unknown); next run: (?:none|${dt})$`,'u'),
    new RegExp(`^Drive ${numeric}: pending decisions: ${numeric}; trashed: ${numeric}; removed or access lost: ${numeric}; folder descendant review: ${numeric}; other: ${numeric}; matching held documents: ${numeric}; comparison: (?:checkpoint|worker-inventory|unknown)$`,'u'),
    new RegExp(`^Drive ${numeric} dry run: at: ${dt}; scanned: ${numeric}; prepared: ${numeric}; skipped: ${numeric}; would remove: ${numeric}; unsupported candidates: ${numeric}; images: ${numeric}; extensionless: ${numeric}; shortcuts: ${numeric}$`,'u'),
    new RegExp(`^Messages ${numeric} last helper proof: helper: (?:${[...helperStates].join('|')}); last captured: ${dt}; blocked by message: (?:yes|no|unknown)$`,'u'),
    /^Messages capture: unknown \(NOT_RECORDED\)$/u,
    /^Answer configuration: Claude: (?:on|off|unknown); key present: (?:yes|no|unknown); last answer error: [A-Z_a-z0-9]+$/u,
    /^Answer self-check: questions observed: \d+; not checked: \d+$/u,
    /^Answer self-check expected questions: 10$/u,
    /^Answer receipt: not-checked \([A-Z_a-z0-9]+\)$/u,
    /^Update question coverage: (?:shared CLI; other prompts: unknown\.|unknown\.)$/u,
    /^Document citation check: (?:pass|not-checked|unknown) \((?:CHECK_OK|DOCUMENT_CITATION_UNVERIFIED|NOT_RECORDED)\)$/u,
    /^Bank connections: none$/u,
    new RegExp(`^Question ${numeric}: (?:pass|fail|not-checked|unknown) \\(([^)]+)\\); coverage: (?:verified|limited|no_records|incomplete|unknown); difference: (?:none|small|large|unknown)$`,'u'),
    /^(?:Answer questions|Installed copies|Update questions|Bank connections): unknown \(NOT_RECORDED\)$/u,
    /^Installed copy \d+: version: (?:unknown|\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?)$/u,
    /^Worker version: (?:unknown|\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?)$/u,
    new RegExp(`^(?:Installed copies|Bank connections) observed: ${numeric}$`,'u'),
    new RegExp(`^Last update: at: ${dt}; from: ([^;]+); to: ([^;]+); result: (?:${[...results].join('|')}); step: (?:${[...steps].join('|')}); prompt count: ${numeric}$`,'u'),
    new RegExp(`^Update question \\d+: (?:${[...prompts].join('|')})$`,'u'),
    new RegExp(`^Daily schedule: (?:on|off|unknown); next run: (?:none|${dt})$`,'u'),
    new RegExp(`^Bank connection \\d+: (?:${[...bankStates].join('|')})$`,'u'),
    new RegExp(`^Collection (?:${[...parts].join('|')}): (?:ok|failed|unavailable) \\(([^)]+)\\)$`,'u'),
    /^Journal events: included: \d+; omitted older: \d+$/u,
    new RegExp(`^Journal \\d+: ${dt}; command: (?:${[...commands,'unknown'].join('|')}); code: [A-Z_a-z0-9]+$`,'u'),
    new RegExp(`^Latest run: (?:doctor|update|installer|unknown); at: ${dt}; lines: \\d+; omitted older: \\d+$`,'u'),
    /^Run line \d+: [A-Z_a-z0-9]+ \(content redacted\)$/u,
    /^Omitted (?:checks|source detail rows|capture|questions|copies|prompts|acceptance|bank|journal|run|detail rows): \d+$/u,
  ];
  return text.split('\n').every(line=>{
    if(line.startsWith('Brain address: '))return host(line.slice(15))===line.slice(15);
    if(line.startsWith('OS version: '))return osVersion(line.slice(12))===line.slice(12);
    if(line.startsWith('Observed at: '))return date(line.slice(13))===line.slice(13);
    if(line.startsWith('Check '))return ['This check passed.','This check failed.','This check needs attention.'].some(s=>line.endsWith(' '+s)&&isHelpDiagnosticLine(line.slice(0,-s.length-1)));
    if(line.startsWith('Update acceptance: ')){
      const m=/^Update acceptance: (.+) \(([^)]+)\)$/u.exec(line);
      if(!m)return false;
      const [safe]=safeAcceptanceFailures([{name:m[1],reason_code:m[2]}]);
      return safe.name===m[1]&&safe.reason_code===m[2];
    }
    if(!grammar.some(re=>re.test(line)))return false;
    for(const match of line.matchAll(/\(([^)]+)\)/gu))if(match[1]!=='content redacted'&&!codes.has(match[1]))return false;
    for(const match of line.matchAll(/(?:last answer error|code): ([A-Z_a-z0-9]+)/gu))if(!codes.has(match[1]))return false;
    if(line.startsWith('Run line ')&&!codes.has(line.split(': ')[1].split(' ')[0]))return false;
    if(line.startsWith('Last update: ')){const m=/; from: ([^;]+); to: ([^;]+)/u.exec(line);if(m.some((v,i)=>i>0&&version(v)!==v))return false;}
    for(const match of line.matchAll(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?\b/gu))if(date(match[0])!==match[0])return false;
    return true;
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

/** Reuse already-observed doctor data and local checkpoints, never rerun a check. */
export function collectLocalHelpEvidence({manifestPath,manifest={},checkup={},daily,workerSchedule,now=Date.now(),readJson=readHelpLocalJson,installedCopies=[],home=checkup.helpHome}={}) {
  const d={...checkup.diagnostics,observed_at:new Date(now).toISOString(),brain_host:manifest.brain?.domain,
    os_version:release(),copies:installedCopies.length?installedCopies:[{version:checkup.productVersion}],daily:daily?.enabled,
    daily_next_run:daily?.next_run_at,collection:[...(checkup.diagnostics?.collection??[])]};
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
  if(sources)for(const s of sources){
    // Use the same exact identifier on both sides; no one-sided normalisation.
    if(daily?.replacementSources?.includes(s.name))s.schedule='on';
    else if(daily?.runnable===true && daily.sourceNames?.includes(s.name)){
      s.schedule='on';
      if(daily.next_run_at)s.next_run=daily.next_run_at;
    }
    else if(daily?.inspectionUnknown!==true && daily?.requiredSources?.includes(s.name))s.schedule='off';
    if(['custom_api','bank_feed','plaid','simplefin'].includes(s.kind))s.schedule=workerSchedule===true&&s.worker_refresh==='active'?'on':workerSchedule===false?'off':undefined;
    if(s.kind!=='drive'||!root)continue;
    try{
      if(typeof s.name!=='string'||!/^[A-Za-z0-9_-]{1,100}$/u.test(s.name))throw Object.assign(new Error(),{code:'UNSAFE_FILE'});
      const state=readJson(join(root,`.brain-ingest-${s.name}.json`));
      const decisions={trashed:0,removed_or_access_lost:0,folder_descendant_review:0,other:0};let matched=0;
      const pending=state.drive_pending_removals;
      if(!pending||typeof pending!=='object'||Array.isArray(pending))throw Object.assign(new Error(),{code:'INVALID_DATA'});
      for(const [uid,r] of Object.entries(pending)){
        const k=r?.reason==='trashed'?'trashed':r?.reason==='removed_or_access_lost'?'removed_or_access_lost':['folder_changed','folder_change','folder_descendant_review','left_configured_roots'].includes(r?.reason)?'folder_descendant_review':'other';
        decisions[k]++;if(Object.hasOwn(state.done??{},uid))matched++;
      }
      let dryRun;
      try{dryRun=readDriveHelpDryRun({manifestPath,sourceName:s.name,home});}
      catch(e){mark('sources','failed',helpEvidenceCode(e?.code));}
      s.drive={...s.drive,decisions,matching_held:matched,match_basis:'checkpoint',dry_run:dryRun??state.help_full_walk_dry_run};
      s.pending=Object.keys(pending).length;s.unsupported=Object.values(state.drive_failures??{})
        .filter(f=>f?.retryable===false&&['unsupported_extension','unsupported_google_type'].includes(f?.code)).length;
      mark('sources','ok','CHECK_OK');
    }catch(e){mark('sources','failed',helpEvidenceCode(e?.code));}
  }
  if(sources)mark('sources','ok','CHECK_OK');else mark('sources','failed','NOT_RECORDED');
  if(root && manifest.corpora?.imessage?.enabled===true){
    try{const proof=readJson(join(root,'.brain-ingest-imessage.json.capture-proof'));
      d.messages=[{source:sources?.findIndex(s=>s.kind==='imessage')+1||null,
        helper:proof.reason==='full_disk_access_denied'?'permission-denied':proof.complete===true?'completed':proof.reason==='credential_refused'?'blocked':'unverified',
        last_captured:proof.last_captured_at,blocked_by_message:proof.blocked_by_message}];mark('capture','ok','CHECK_OK');
    }catch(e){mark('capture','failed',helpEvidenceCode(e?.code));}
  }
  try{
    const latest=readHelpRunEvidence({home,brainHost:manifest.brain?.domain});
    if(latest){d.run_evidence=latest;mark('update','ok','CHECK_OK');}
  }catch(e){mark('update','failed',helpEvidenceCode(e?.code));}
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
export function recordHelpRunEvidence({brainHost,update,run},settings={}){
  const {home,now=Date.now,random=randomBytes}=settings;
  const d=buildHelpEvidence({diagnostics:{brain_host:brainHost,update,run}},now());
  if(!validHelpEvidence(d))throw Object.assign(new Error('Invalid run evidence'),{code:'INVALID_DATA'});
  const root=helpRunRoot(home,true);
  settings.runId??=`run-${now()}-${random(16).toString('hex')}`;
  settings.sequence=(settings.sequence??0)+1;
  if(!/^run-\d{13}-[a-f0-9]{32}$/u.test(settings.runId)||settings.sequence>999999)throw new Error('Invalid run identity');
  const path=join(root,`${settings.runId}-${String(settings.sequence).padStart(6,'0')}.json`);
  writeSupportScratch(path,JSON.stringify({format_version:1,diagnostics:d}));return path;
}
export function readHelpRunEvidence({home,brainHost}={}){
  const root=helpRunRoot(home);let names;
  try{names=readdirSync(root).filter(s=>RUN_FILE.test(s)).sort().reverse();}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const groups=new Map();
  for(const name of names){const m=RUN_FILE.exec(name);if(!groups.has(m[1]))groups.set(m[1],name);}
  names=[...groups.values()];
  let selected=null,selectedAt=null;
  for(const name of names.slice(0,200)){
    const stamp=RUN_FILE.exec(name)[2];
    if(selectedAt!==null&&stamp<selectedAt)break;
    const r=JSON.parse(readSupportScratch(join(root,name),24000));
    if(r.format_version!==1||!validHelpEvidence(r.diagnostics))throw Object.assign(new Error('Invalid run evidence'),{code:'INVALID_DATA'});
    if(!r.diagnostics.split('\n').includes('Brain address: '+host(brainHost)))continue;
    if(selected)throw Object.assign(new Error('Ambiguous run ordering'),{code:'AMBIGUOUS_RUN_ORDER'});
    selected={diagnostics:r.diagnostics};selectedAt=stamp;
  }
  return selected;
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
  const prefix=['Last update:','Update acceptance:','Omitted acceptance:','Update question ','Update questions:','Omitted prompts:',
    ...(!Number.isFinite(oldTime)||newTime>=oldTime?['Latest run:','Run line ','Omitted run:']:[])];
  const fresh=run.diagnostics.split('\n').filter(s=>prefix.some(p=>s.startsWith(p)));
  const original=(diagnostics??run.diagnostics).split('\n').filter(s=>!prefix.some(p=>s.startsWith(p)));
  const i=original.findIndex(s=>s.startsWith('Collection update:'));if(i>=0)original[i]='Collection update: ok (CHECK_OK)';
  return [...original,...fresh].join('\n');
}
