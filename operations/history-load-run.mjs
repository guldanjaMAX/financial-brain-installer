import { normalizeGmailSince } from '../worker/src/lib/gmail-policy.js';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { canonicalSourceIngestStatePath } from './source-ingest-lock.mjs';
import { localDriveScopeReceipt } from './drive-scope-receipt.mjs';
import { sameDriveScope } from '../worker/src/lib/drive-source-scope.js';
import { configuredRefreshClient } from './refresh-ownership.mjs';
import { gmailItemFault, parseGmailBinding, gmailDigest, GMAIL_ORIGINS } from '../worker/src/lib/gmail-refresh-protocol.js';
import { HISTORY_CURSOR_FORMAT, HISTORY_BRIDGE_VERSION, parseHistoryCursor } from '../worker/src/lib/gmail-history-protocol.js';
import { EMAIL_ATTACHMENT_LIMITS } from '../worker/src/lib/email-attachments.js';
import { createRefreshBudget } from '../worker/src/lib/refresh-runner.js';
import {gmailTransferEnvelope} from '../worker/src/lib/gmail-attachment-state.js';
import {readMessage as readStructuredMessage,readAttachment} from '../worker/src/lib/cloud-gmail-reader.js';
const incomplete=()=>Object.assign(new Error('History loading is incomplete. Saved progress is retained.'),{code:'HISTORY_LOAD_PENDING'});
export function durableRetryAt(error,now) {
  const value=error?.retryAfter;
  const delay=typeof value==='string' && /^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-now;
  return Math.min(Number.MAX_SAFE_INTEGER,Math.ceil(now+Math.max(5000,Number.isFinite(delay)?delay:300000)));
}
/** One bounded invocation; D1 owns every position. No local checkpoint rename
 * can lose an accepted item or become authority after a response is lost. */
export async function runHistoryLoadSlice({client,source='gmail',read,now=Date.now,maxUnits=10,
  quotaUnits=4800,limits,transport,monotonicNow,power=()=>({onBattery:false}),verifyParts=true}={}) {
  if(!client || typeof read!=='function' || !Number.isSafeInteger(maxUnits) || maxUnits<1 || maxUnits>20 ||
    !Number.isSafeInteger(quotaUnits) || quotaUnits<60 || quotaUnits>4800)throw incomplete();
  let state=await client.read(source);
  if(state.mode==='cloud')return client.historyProgress(source);
  if(state.cursorFormat!==HISTORY_CURSOR_FORMAT || state.bridgeVersion!==HISTORY_BRIDGE_VERSION)throw incomplete();
  if(power().onBattery)return {...await client.historyProgress(source),pause:'battery'};
  if(state.leased || state.retryAt>now())return client.historyProgress(source);
  let retryHint=null;
  const budget=createRefreshBudget({limits,now:monotonicNow,transport:async(...args)=>{
    retryHint=null;const response=await (transport??globalThis.fetch)(...args);
    if(!response.ok)retryHint=response.headers.get('Retry-After');
    return response;
  }});
  let owned,failed=false,retryAt=0,used=0;
  try {
    owned=await client.claimLaptop(source,state);let cursor=owned.cursor,context=owned.proposalContext;
    const sourceBudget=budget.source(GMAIL_ORIGINS),binding=parseGmailBinding(state.binding);
    // Verify the exact mailbox on every process restart, even mid-page.
    // An injected reader has the same obligation as the local raw reader.
    let verified=false,opened=0,filesLeft=EMAIL_ATTACHMENT_LIMITS.files;
    // A covered inventory can still have content or index obligations. Keep
    // reading later healthy changes while those older duties remain visible.
    if(parseHistoryCursor(cursor).phase==='ready') {
      const progress=await client.historyProgress(source);
      if(progress.blocked>0 || progress.pending>0 || progress.unreconciled>0 || progress.phase==='indexing') {
        budget.check();const covered=await client.coverLaptop(source,owned,{from:cursor,type:'catchup'});
        cursor=covered.cursor;context=covered.proposalContext;opened=1;
      }
    }
    for(let units=opened;units<maxUnits;units++) {
      budget.check();if(power().onBattery)break;
      const c=parseHistoryCursor(cursor);if(c.phase==='ready')break;
      const operation=c.phase==='anchor'?'profile':c.pending?.attachments?'attachment':c.pending?'message':c.phase==='inventory'?'inventory':'history';
      if(operation==='attachment' && !c.pending.attachments.part && !context?.retained && !context?.removed && filesLeft--<=0)break;
      const cost=operation==='message'?(read.messageQuotaUnits??60):operation==='attachment'?60:operation==='profile'?1:5;
      if(used+cost>quotaUnits)break;used+=cost;
      if(!verified && operation!=='profile' && read.verifyMailbox) {await read.verifyMailbox(binding,sourceBudget);verified=true;}
      const result=await budget.timed(()=>read({state:owned,operation,id:c.pending?.ids[0],pageToken:c.pageToken,
        history:c.history,continuation:c.continuation,budget:sourceBudget,context,position:c.pending?.attachments}));
      let proposal;
      if(['message','attachment'].includes(operation) && !sourceBudget.providerHold && gmailItemFault(result)) {
        proposal={from:cursor,type:'defer'};
      } else if(operation==='profile') {
        if(await gmailDigest(result.mailbox)!==binding.mailbox)throw incomplete();
        verified=true;proposal={from:cursor,type:'anchor',history:result.historyId};
      } else if(operation==='message') {
        if (result.code) throw incomplete();
        // Legacy/injected readers without a durable MIME plan cannot certify
        // independent children that they returned but never submitted.
        const attachments=result.attachments?.filter(x=>x.status!=='inline_excluded')??[];
        if(result.envelope&&attachments.length)result.envelope={...result.envelope,text_reliable:false,
          partial_flags:{...result.envelope.partial_flags,attachments_omitted:true,attachments_omitted_count:attachments.length}};
        const safe=gmailTransferEnvelope(result.envelope);
        const content=safe?.content;
        const withinBound=typeof content==='string' && new TextEncoder().encode(content).length<=450000;
        const outcome=result.envelope && withinBound?'loaded':result.envelope?'blocked':result.policy_skip || result.removal_cause==='explicit_deletion'?'excluded':'blocked';
        proposal={from:cursor,type:'message',id:c.pending.ids[0],result:{outcome,...(outcome==='loaded'?{envelope:safe,
          ...(result.attachmentsComplete?{attachmentsComplete:true}:{})}:{})}};
      } else if(operation==='attachment') {
        if(result.code)throw incomplete();
        if(result.envelope) {
          result.envelope=gmailTransferEnvelope(result.envelope);
          if(!result.envelope)throw incomplete();
        }
        proposal={from:cursor,type:'attachment',result};
      } else if(operation==='inventory')proposal={from:cursor,type:'page',page:result};
      else if(result.expired)proposal={from:cursor,type:'expired'};
      else proposal={from:cursor,type:'page',page:{ids:[...new Set([...result.ids,...result.deletedIds])],nextPageToken:null,
        history:result.historyId,continuation:result.continuation??null,more:result.hasMore===true}};
      const covered=await client.coverLaptop(source,owned,proposal);
      cursor=covered.cursor;context=covered.proposalContext;
      if(operation==='message' && covered.coverage==='loaded' && verifyParts) {
        const proof=await client.verifyHistoryParts(source,[proposal.result.envelope]);
        if(proof?.parts?.length!==1)throw incomplete();
      }
      if(covered.complete || proposal.type==='expired')break;
    }
  } catch(error) {
    if(error.code!=='budget') {failed=true;retryAt=durableRetryAt({retryAfter:error.retryAfter??retryHint},now());}
  } finally {
    budget.close();if(owned)await client.finishLaptop(source,owned,{failed,retryAt});
  }
  return client.historyProgress(source);
}

/** Uses the existing MIME/attachment extractor and its read-only OAuth store.
 * Imports and token lookup are deferred until AFTER the source lease. */
export function createLocalHistoryReader({tokenProvider,loadStore,storageOptions,now=Date.now}={}) {
  let connector,provider=tokenProvider,activeBudget;
  const load=async budget=>{
    activeBudget=budget;connector??=await import('../connectors/gmail.mjs');
    if(!provider) {
      const auth=await import('../connectors/google-auth.mjs'),store=(loadStore??auth.loadTokensReadOnly)(storageOptions).google;
      if(!store?.refresh_token || !store.scopes?.includes('gmail'))throw incomplete();
      provider=auth.createTokenProvider({clientId:store.client_id,clientSecret:store.client_secret,refreshToken:store.refresh_token,
        fetchImpl:(url,opts)=>activeBudget.request(String(url),opts,{metadata:true})});
    }
    return {attempts:1,deferQuota:true,now,deadlineAt:now()+90000,requestTimeoutMs:15000,
      fetchImpl:(url,opts)=>budget.request(String(url),opts,{metadata:!String(url).includes('format=raw')})};
  };
  async function profile(budget) {const opts=await load(budget);return connector.api(provider,'/users/me/profile',opts);}
  const read=async({state,operation,id,pageToken,history,continuation,budget,context,position})=>{
    const opts=await load(budget),bound=parseGmailBinding(state.binding);
    const structuredDeps=async()=>({sourceName:state.source,policy:{since:bound.since},accessToken:await provider(),
      reserveBytes:n=>budget.requireBytes(n),
      transport:(url,options)=>budget.request(url,options,{base64:/\/attachments\//.test(new URL(url).pathname)})});
    if(operation==='profile') {const p=await profile(budget);return {mailbox:p.emailAddress,historyId:p.historyId};}
    if(operation==='inventory') {budget.page();return connector.listMessagePage(provider,{query:connector.gmailQuery({since:bound.since}),pageToken,pageSize:100,opts});}
    if(operation==='history') {budget.page();return connector.listHistory(provider,history,{...opts,windowPages:1,maxWindowMessages:100,continuation});}
    if(operation==='attachment')return readAttachment(id,position,context,await structuredDeps());
    // Inventory attachment IDs before a whole raw MIME acquisition. A large
    // attachment would otherwise be downloaded twice and could exceed the
    // baseline's response budget before its bounded child cursor existed.
    const full=await readStructuredMessage(id,await structuredDeps());
    if(!budget.providerHold && gmailItemFault(full))return full;
    if(full.code||full.cursor_blocking)throw incomplete();
    if(full.outcome==='excluded')return {policy_skip:true};
    if(full.outcome==='removed')return full.reason==='deleted'?{removal_cause:'explicit_deletion'}:{policy_skip:true};
    if(full.envelope?.metadata?.gmail_attachment_manifest?.length) {
      const envelope=full.envelope;
      if(new TextEncoder().encode(envelope.content).length>450000) {
        envelope.title='Email body exceeds the history reading limit';
        envelope.content='The complete email body is missing because it exceeds the history text limit. Attachment readings are accounted for separately.';
        envelope.text_reliable=false;envelope.partial_flags={...envelope.partial_flags,body_parts_unreadable:true};
      }
      return {envelope,...(context?.complete&&context.meta.gmail_attachment_revision===envelope.metadata.gmail_attachment_revision?{attachmentsComplete:true}:{})};
    }
    const r=await connector.toEnvelope(provider,id,{sourceName:state.source},opts);
    if(r.envelope) {
      const decision=connector.gmailLabelDecision(r.envelope.metadata?.labels,{since:bound.since,
        internalDate:r.envelope.occurred_at?String(Date.parse(r.envelope.occurred_at)):null});
      if(!decision.allowed)return {policy_skip:decision.policy};
    }
    return r;
  };
  read.verifyMailbox=async(binding,budget)=>{const p=await profile(budget);if(await gmailDigest(p.emailAddress)!==binding.mailbox)throw incomplete();};
  read.messageQuotaUnits=120; // Full MIME inventory plus the ordinary raw fallback.
  return read;
}
export async function historyLoadMain(args,{readManifest=p=>JSON.parse(readFileSync(p,'utf8')),clientFactory=configuredRefreshClient,
  readerFactory=createLocalHistoryReader,driveReaderFactory,readDriveState=p=>JSON.parse(readFileSync(p,'utf8')),write=console.log,schedulerOptions={}}={}) {
  const [action,path,...rest]=args;
  if(!path || !['run','start','progress','promote','retry','register'].includes(action))throw incomplete();
  let selected=null;
  if(rest[0]==='--source') {selected=rest[1];rest.splice(0,2);if(!['gmail','drive'].includes(selected))throw incomplete();}
  const manifest=readManifest(path),client=await clientFactory(path,manifest);
  const enabled=[...(manifest.corpora?.gmail?.enabled?['gmail']:[]),...(manifest.corpora?.google_drive?.enabled?['drive']:[])];
  const sources=selected?[selected]:enabled;
  const drive=await import('./drive-history-load-run.mjs');
  const {DRIVE_HISTORY_FORMAT,reviewedDriveScope}=await import('../worker/src/lib/drive-history-protocol.js');
  function driveScope() {
    const config=manifest.corpora?.google_drive;if(!config?.enabled||config.exclude_file_ids_file)throw incomplete();
    return reviewedDriveScope({root_folder_ids:config.root_folder_ids,exclude_file_ids:config.exclude_file_ids??[],
      include_my_drive_root_files:config.include_my_drive_root_files??false,exclude_paths:config.exclude_paths??[],
      exclude_name_parts:config.exclude_name_parts??[],private_path_prefixes:manifest.safety?.private_path_prefixes??[]});
  }
  let result;
  if(action==='start') {
    const source=selected??'gmail';
    if(source==='drive') {
      if(rest.length!==3 && rest.length!==4 || rest[0]!=='--drive-account'||rest[2]!=='--writers-quiescent'||rest.length===4&&rest[3]!=='--reconcile-existing')throw incomplete();
      const scope=driveScope();let localDrivePolicy;
      if(rest.length===4) {
        let state;
        try {state=readDriveState(canonicalSourceIngestStatePath({manifestPath:path,sourceName:source}));}
        catch(error) {if(error.code!=='ENOENT')throw incomplete();}
        if(state) {
          const {driveConnectorConfig,drivePolicyFingerprint,ocrPolicy}=await import('../brain.mjs');
          const policy=driveConnectorConfig(manifest,path),policyFingerprint=drivePolicyFingerprint(policy,
            manifest.safety?.credential_scanner?.enabled!==false,ocrPolicy(manifest).enabled);
          localDrivePolicy=localDriveScopeReceipt({policy,policyFingerprint,state,accountId:rest[1]});
          if(!localDrivePolicy || !sameDriveScope(localDrivePolicy.scope,scope))throw incomplete();
        }
      }
      result=await client.startHistory(source,{accountId:rest[1],scope,writersQuiescent:true,reconcileExisting:rest.length===4,
        ...(localDrivePolicy?{localDrivePolicy}:{})});
    } else {
      if(rest.length!==3 || rest[0]!=='--mailbox' || rest[2]!=='--writers-quiescent' || !manifest.corpora?.gmail?.enabled)throw incomplete();
      result=await client.startHistory(source,{mailbox:rest[1],since:manifest.corpora.gmail.since??null,writersQuiescent:true});
    }
  } else {
    if(rest.length && !(action==='run' && rest.length===2 && rest[0]==='--definition-hash'))throw incomplete();
    if(action==='run'&&rest.length) {
      const {verifyHistoryLoadSchedule}=await import('./history-load-scheduler.mjs');
      verifyHistoryLoadSchedule(path,manifest,{...schedulerOptions,definitionHash:rest[1]});
    }
    const results=[],started=performance.now();let scheduleNeeded=false;
    for(const source of sources) {
      const state=await client.read(source);
      if(state.code==='unmanaged' && ['run','register'].includes(action)) {results.push({source,phase:'not_started'});continue;}
      const historyFormat=source==='drive'?DRIVE_HISTORY_FORMAT:HISTORY_CURSOR_FORMAT;
      if(state.cursorFormat!==historyFormat) {
        const progress=await client.historyProgress(source);
        if(['run','register','progress'].includes(action) && (progress.legacyManaged===true || ['cloud','returned'].includes(progress.phase))) {results.push(progress);continue;}
        throw incomplete();
      }
      if(action!=='progress') {
        if(!enabled.includes(source))throw incomplete();
        if(source==='drive' && JSON.stringify(JSON.parse(state.binding).scope)!==JSON.stringify(driveScope()))throw incomplete();
        if(source==='gmail' && parseGmailBinding(state.binding).since!==normalizeGmailSince(manifest.corpora.gmail.since))throw incomplete();
      }
      if(action==='register') {
        if(state.mode==='cloud' && (await client.historyProgress(source)).phase==='cloud')continue;
        if(state.mode!=='laptop')throw incomplete();
        scheduleNeeded=true;continue;
      }
      let current;
      if(action==='retry') {
        const owned=await client.claimLaptop(source,state);
        try {await client.coverLaptop(source,owned,{from:owned.cursor,type:'retry'});}
        finally {await client.finishLaptop(source,owned,{failed:false});}
        current=await client.historyProgress(source);
      }
      if(action==='progress')current=await client.historyProgress(source);
      if(action==='promote')current=await client.promoteHistory(source,{expected:state});
      if(action==='run') {
        if(state.code==='unmanaged') {results.push({source,phase:'not_started'});continue;}
        const elapsed=Math.ceil(performance.now()-started);
        if(elapsed>=105000){results.push(await client.historyProgress(source));continue;}
        const limits={admitMs:105000-elapsed,abortMs:110000-elapsed,totalMs:120000-elapsed};
        current=source==='drive'?await drive.runDriveHistorySlice({client,source,limits,read:(driveReaderFactory??drive.createLocalDriveHistoryReader)({manifest})}):
          await runHistoryLoadSlice({client,source,limits,read:readerFactory()});
        if(current.phase==='ready' && current.blocked===(current.accounted_attachment_skips??0) && current.unreconciled===0) {
          try {await client.promoteHistory(source,{expected:await client.read(source)});current=await client.historyProgress(source);}
          catch {current={...current,pause:'searchability_or_promotion_pending'};}
        }
      }
      results.push(current);
    }
    if(action==='register') {
      if(!scheduleNeeded)result={code:'history',scheduleNeeded:false,sources:results};
      else {const {historySchedulePlan,registerHistoryLoadSchedule}=await import('./history-load-scheduler.mjs');
      const receipt=registerHistoryLoadSchedule(historySchedulePlan(path,manifest,schedulerOptions),schedulerOptions);result={code:'registered',verified:receipt.verified};}
    } else {
      result=results.length===1?results[0]:{code:'history',sources:results};
      if(action==='run'&&results.length&&results.every(r=>r.phase==='cloud'||r.legacyManaged===true)&&rest.length) {
        const {historySchedulePlan,retireHistoryLoadSchedule}=await import('./history-load-scheduler.mjs');
        await retireHistoryLoadSchedule(historySchedulePlan(path,manifest,schedulerOptions),{...schedulerOptions,client});
      }
    }
  }
  write(JSON.stringify(result));return result;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)historyLoadMain(process.argv.slice(2)).catch(()=>{console.error('History loading is incomplete. Saved progress is retained.');process.exitCode=1;});
