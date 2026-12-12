/** Explicit setup-control/2 client. No terminal fallback and no credential store. */
import { createConnection } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { TextDecoder } from 'node:util';

const sessions = new WeakSet();
const testAccounts = new WeakMap();
const created = new WeakSet();
const active = new WeakMap();
const ID = /^[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX = 16_384;
const integer = n => Number.isInteger(n) && n >= 1 && n <= 0x7fffffff;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const PAUSE_CODES = new Set(`
INSTALLER_ACCOUNT_INVALID
INSTALLER_ACCOUNT_MISMATCH
INSTALLER_ADMIN_KEY_REQUIRED
INSTALLER_BINDING_INVALID
INSTALLER_BROWSER_REQUIRED
INSTALLER_BUSY
INSTALLER_CALLBACK_ADAPTER_REQUIRED
INSTALLER_CALLBACK_REQUIRED
INSTALLER_CHILD_ENV_INVALID
INSTALLER_CLOUDFLARE_SWITCH
INSTALLER_CONNECTION_FAILED
INSTALLER_DECLINED
INSTALLER_DIRECT_ROUTE_REQUIRED
INSTALLER_DOCTOR_CANCELLED
INSTALLER_DOCTOR_POLICY_INVALID
INSTALLER_DOCTOR_PROCESS_FAILED
INSTALLER_DOCTOR_REPLAY
INSTALLER_DOCTOR_TRACE_REQUIRED
INSTALLER_DOCTOR_TTY_REQUIRED
INSTALLER_DOCTOR_UNKNOWN_STATE
INSTALLER_DOCTOR_VERSION_DRIFT
INSTALLER_FOLDER_CHOICE_REQUIRED
INSTALLER_FRAME_INVALID
INSTALLER_FRAME_TOO_LARGE
INSTALLER_GOOGLE_SCOPES_MISSING
INSTALLER_GOOGLE_UNFINISHED
INSTALLER_HANDSHAKE_INVALID
INSTALLER_HANDSHAKE_TIMEOUT
INSTALLER_HOST_INVALID
INSTALLER_INVENTORY_INCOMPLETE
INSTALLER_INVENTORY_INVALID
INSTALLER_MODEL_CHOICE_INVALID
INSTALLER_MODEL_PENDING
INSTALLER_NAVIGATION_FAILED
INSTALLER_NAVIGATION_INVALID
INSTALLER_OCR_INVALID
INSTALLER_OPERATION_INVALID
INSTALLER_PARTIAL_FRAME_TIMEOUT
INSTALLER_PASSKEY_HELPER_REQUIRED
INSTALLER_PASSKEY_PENDING
INSTALLER_PAUSED
INSTALLER_PREVIEW_CHANGED
INSTALLER_PROMPT_INVALID
INSTALLER_PROVIDER_FAILED
INSTALLER_PROVIDER_TRANSPORT_REQUIRED
INSTALLER_PROVIDER_UNFINISHED
INSTALLER_RECORD_CHANGED
INSTALLER_REPLACEMENT_REQUIRED
INSTALLER_REPLY_INVALID
INSTALLER_SAVED_RESOURCE_COLLISION
INSTALLER_SEQUENCE_INVALID
INSTALLER_SESSION_INVALID
INSTALLER_SESSION_UNVERIFIED
INSTALLER_SLUG_INVALID
INSTALLER_STATUS_INVALID
INSTALLER_TRANSPORT_LOST
INSTALLER_UNEXPECTED_FRAME
INSTALLER_UNKNOWN_PROMPT
INSTALLER_UNSAFE_TEXT
INSTALLER_UNSCOPED_APPROVAL
`.trim().split(/\s+/));
export const installerErrorCode = (error, fallback) => PAUSE_CODES.has(error?.code) ? error.code : fallback;
export function installerPause(code = 'INSTALLER_PAUSED') {
  const safe = PAUSE_CODES.has(code) ? code : 'INSTALLER_PAUSED';
  const error = new Error(safe); error.code = safe; return error;
}
const stop = code => { throw installerPause(code); };
export function installerText(value, max = 128) {
  if (typeof value !== 'string' || !value || value.length > max || Buffer.byteLength(value) > 512 ||
      value.normalize('NFC') !== value || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
      /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:sk|ghp|github_pat)[-_]|GOCSPX-|-----BEGIN|\b(?:password|token|secret)\s*[:=])/i.test(value) ||
      /[A-Za-z0-9_+/=-]{40,}/.test(value)) stop('INSTALLER_UNSAFE_TEXT');
  return value;
}
const slug = v => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{1,40}$/.test(v);
const digest = v => typeof v === 'string' && DIGEST.test(v);
const id = v => typeof v === 'string' && ID.test(v);
const hostname = v => typeof v === 'string' && v.length <= 253 && v.split('.').length >= 2 &&
  v.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) && /[a-z]/.test(v.split('.').at(-1));
const date = v => v === null || typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
export function installerDigest(value) {
  const canonical = value => {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    return JSON.stringify(value).replace(/\\[bfnrt]/g, (part, at, source) => {
      let preceding = 0;
      while (source[at - preceding - 1] === '\\') preceding++;
      return preceding % 2 ? part : '\\u00' + ({b:'08',f:'0c',n:'0a',r:'0d',t:'09'})[part[1]];
    });
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function installerManifestIdentities({ accountId, hostname, worker, database, slug }) {
  const brainIdentity = installerDigest({ accountId, hostname, worker, database });
  return { brainIdentity, manifestIdentity: installerDigest({ brainIdentity, slug }) };
}
const label = v => { try { installerText(v); return true; } catch { return false; } };
const schema = (fields, checks) => v => exact(v, fields) && checks(v);
const contexts = Object.freeze({
  'setup.name': schema(['initial'], v => label(v.initial)),
  'setup.slug': schema(['initial','reasonCode'], v => slug(v.initial) && ['initial','invalid'].includes(v.reasonCode)),
  'slug.collision': schema(['initial','reasonCode'], v => slug(v.initial) && v.reasonCode === 'collision'),
  'setup.ocr': schema(['costRevision'], v => integer(v.costRevision)),
  'choices.review': schema(['choices','scopeDigest','costRevision'], v => object(v.choices) &&
    digest(v.scopeDigest) && digest(v.costRevision)),
  'creation.approve': schema(['accountId','choicesDigest','scopeDigest'], v =>
    id(v.accountId) && digest(v.choicesDigest) && digest(v.scopeDigest)),
  'creation.resume': schema(['accountId','choicesDigest','scopeDigest'], v =>
    id(v.accountId) && digest(v.choicesDigest) && digest(v.scopeDigest)),
  'cloudflare.adopt': schema(['accountId','authAttempt'], v => id(v.accountId) && id(v.authAttempt)),
  'cloudflare.refresh': schema(['accountId','authAttempt'], v => id(v.accountId) && id(v.authAttempt)),
  'cloudflare.account': schema(['authAttempt','choices','page','totalPages'], v => id(v.authAttempt) &&
    integer(v.page) && integer(v.totalPages) && v.page <= v.totalPages && Array.isArray(v.choices) &&
    v.choices.length >= 1 && v.choices.length <= 20 && new Set(v.choices.map(c=>c.id)).size === v.choices.length &&
    v.choices.every(c => exact(c,['id','label','accountId']) && id(c.id) && label(c.label) && id(c.accountId))),
  'cloudflare.paid': schema(['accountId','label','authAttempt','costRevision'], v =>
    id(v.accountId) && label(v.label) && id(v.authAttempt) && (digest(v.costRevision) || integer(v.costRevision))),
  'model.choice': schema(['costRevision'], v => digest(v.costRevision) || integer(v.costRevision)),
  'passkey.start': schema(['hostname','attempt'], v => hostname(v.hostname) && id(v.attempt)),
  'source.review': schema(['sourceId','scopeDigest','previewRevision','count','from','through','costRevision'], v =>
    ['folder','drive','gmail','calendar'].includes(v.sourceId) && digest(v.scopeDigest) && integer(v.previewRevision) &&
    (v.count === null || Number.isSafeInteger(v.count) && v.count >= 0) && date(v.from) && date(v.through) &&
    (v.from === null || v.through === null || v.from <= v.through) && digest(v.costRevision)),
  'answer.check': schema(['answerReceipt','sourceReceipt'], v => id(v.answerReceipt) && id(v.sourceReceipt)),
  'connection.preview': v => connectionContext(v),
  'google.choice': v => exact(v, ['manifestIdentity']) && digest(v.manifestIdentity),
  'connection.replace': v => connectionContext(v),
  'doctor.action': schema(['toolVersion','stateId'], v => label(v.toolVersion) && /^[a-z][a-z0-9._-]{0,63}$/.test(v.stateId)),
});
function connectionContext(v) {
  return exact(v,['manifestIdentity','previewDigest','summary']) && digest(v.manifestIdentity) && digest(v.previewDigest) &&
    Array.isArray(v.summary) && v.summary.length <= 25 && v.summary.every(s =>
      exact(s,['changeKind','targetLabel']) && ['add','update','replace','remove','unchanged'].includes(s.changeKind) && label(s.targetLabel));
}
function replyAllowed(key, context, action, value) {
  if (action === 'pause') return value === null;
  if (['setup.name','setup.slug','slug.collision','setup.ocr'].includes(key)) {
    if (action !== 'submit') return false;
    return key === 'setup.name' ? label(value) : key === 'setup.ocr' ? typeof value === 'boolean' : slug(value);
  }
  if (key === 'cloudflare.account') return (action === 'switch' && value === null) ||
    (action === 'submit' && context.choices.some(c=>c.id===value)) ||
    (action === 'page' && integer(value) && value <= context.totalPages);
  if (key === 'model.choice') return (action === 'skip' && value === 'built-in') ||
    (action === 'submit' && value === 'paid-requested');
  if (key === 'cloudflare.paid') return (action === 'paid' && value === true) ||
    (['free','decline','switch'].includes(action) && value === null);
  if (key === 'passkey.start') return action === 'open' && value === null;
  if (key === 'google.choice') return (action === 'open' || action === 'later') && value === null;
  if (key === 'answer.check') return action === 'matched' && value === true || action === 'needs-help' && value === null;
  return (action === 'approve' && value === true) || (action === 'decline' && value === null);
}
export function installerBinding(value) {
  if (!exact(value,['revision','digest']) || !integer(value.revision) || !digest(value.digest)) stop('INSTALLER_BINDING_INVALID');
  return Object.freeze({...value});
}

/** Detect duplicate keys before JSON.parse; decode escapes before comparing keys. */
function parseFrame(bytes) {
  let source;
  try { source = new TextDecoder('utf-8',{fatal:true}).decode(bytes); } catch { stop('INSTALLER_FRAME_INVALID'); }
  let at=0;
  const white=()=>{while(/[\x20\t\r\n]/.test(source[at]??'!')) at++;};
  function string() {
    const start=at++;
    while(at<source.length) { const c=source[at++]; if(c==='\\') at++; else if(c==='"') return JSON.parse(source.slice(start,at)); }
    stop('INSTALLER_FRAME_INVALID');
  }
  function value(depth=0) {
    if(depth>32) stop('INSTALLER_FRAME_INVALID'); white();
    if(source[at]==='"') {string(); return;}
    if(source[at]==='{') {
      at++; white(); const keys=new Set(); if(source[at]==='}') {at++; return;}
      for(;;) {
        white(); if(source[at]!=='"') stop('INSTALLER_FRAME_INVALID'); const key=string();
        if(keys.has(key)) stop('INSTALLER_FRAME_INVALID'); keys.add(key); white(); if(source[at++]!==':') stop('INSTALLER_FRAME_INVALID');
        value(depth+1); white(); const c=source[at++]; if(c==='}') return; if(c!==',') stop('INSTALLER_FRAME_INVALID');
      }
    }
    if(source[at]==='[') { at++; white(); if(source[at]===']'){at++;return;} for(;;){value(depth+1);white();const c=source[at++];if(c===']')return;if(c!==',')stop('INSTALLER_FRAME_INVALID');} }
    const match=/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(source.slice(at));
    if(!match)stop('INSTALLER_FRAME_INVALID');at+=match[0].length;
  }
  try {value();white();if(at!==source.length)stop('INSTALLER_FRAME_INVALID');return JSON.parse(source);} catch {stop('INSTALLER_FRAME_INVALID');}
}

/** A pipe capability supplies connect() and optional private navigate(frame). String pipes use Windows IPC. */
export function createInstallerSession({pipe,run,build,catalog} = {}) {
  if(!id(run) || !digest(catalog) || typeof build!=='string' || !/^[\x20-\x7e]{1,80}$/.test(build) ||
    !(typeof pipe==='string' ? /^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,120}$/.test(pipe) : object(pipe) && typeof pipe.connect==='function')) stop('INSTALLER_SESSION_INVALID');
  let stream, lease, nextSeq, pending=false, failed=null, readyPromise, waiter=null, bytes=Buffer.alloc(0), expected=0;
  let handshakeTimer, frameTimer;
  function fail(code) {
    failed??=installerPause(code);clearTimeout(handshakeTimer);clearTimeout(frameTimer);bytes=Buffer.alloc(0);expected=0;
    const current=waiter;waiter=null;current?.reject(failed);stream?.destroy();
  }
  function send(frame) {
    if(failed)throw failed;
    const body=Buffer.from(JSON.stringify(frame));if(body.length>MAX)stop('INSTALLER_FRAME_TOO_LARGE');
    const prefix=Buffer.alloc(4);prefix.writeUInt32LE(body.length);
    try {stream.write(Buffer.concat([prefix,body]));} catch {fail('INSTALLER_TRANSPORT_LOST');throw failed;}
  }
  function receive() {
    if(failed)return Promise.reject(failed);
    if(waiter)stop('INSTALLER_BUSY');
    return new Promise((resolve,reject)=>{waiter={resolve,reject};});
  }
  function data(chunk) {
    try {
      let input=Buffer.from(chunk),offset=0;
      while(offset<input.length) {
        const needed=(expected||4)-bytes.length, count=Math.min(needed,input.length-offset);
        if(!frameTimer)frameTimer=setTimeout(()=>fail('INSTALLER_PARTIAL_FRAME_TIMEOUT'),10_000);
        bytes=Buffer.concat([bytes,input.subarray(offset,offset+count)]);offset+=count;
        if(bytes.length!==(expected||4))continue;
        if(!expected) { expected=bytes.readUInt32LE();bytes=Buffer.alloc(0);if(expected<1||expected>MAX)stop('INSTALLER_FRAME_TOO_LARGE');continue; }
        const frame=parseFrame(bytes);bytes=Buffer.alloc(0);expected=0;clearTimeout(frameTimer);frameTimer=null;
        const current=waiter;waiter=null;if(!current)stop('INSTALLER_UNEXPECTED_FRAME');current.resolve(frame);
      }
    } catch(error) {fail(installerErrorCode(error,'INSTALLER_FRAME_INVALID'));}
  }
  async function ready() {
    if (failed) throw failed;
    readyPromise??=(async()=>{
      try {
        stream=typeof pipe==='string'?createConnection(pipe):await pipe.connect();
        if(!stream || typeof stream.write!=='function' || typeof stream.on!=='function')stop('INSTALLER_TRANSPORT_LOST');
        stream.on('data',data);stream.on('error',()=>fail('INSTALLER_TRANSPORT_LOST'));stream.on('end',()=>fail('INSTALLER_TRANSPORT_LOST'));stream.on('close',()=>fail('INSTALLER_TRANSPORT_LOST'));
        const response=receive();handshakeTimer=setTimeout(()=>fail('INSTALLER_HANDSHAKE_TIMEOUT'),10_000);
        send({v:2,type:'hello',run,build,catalog,producer:'cli'});const frame=await response;clearTimeout(handshakeTimer);
        const test = Object.hasOwn(frame, 'testSession');
        if (test && (!exact(frame.testSession, ['schema','accountId']) || frame.testSession.schema !== 1 || !id(frame.testSession.accountId))) stop('INSTALLER_HANDSHAKE_INVALID');
        if(!exact(frame,['v','type','run','build','catalog','lease','nextSeq', ...(test ? ['testSession'] : [])]) || frame.v!==2 || frame.type!=='hello-ack' ||
          frame.run!==run || frame.build!==build || frame.catalog!==catalog || !id(frame.lease) || !integer(frame.nextSeq))stop('INSTALLER_HANDSHAKE_INVALID');
        lease=frame.lease;nextSeq=frame.nextSeq;sessions.add(session);
        if (test) testAccounts.set(session, frame.testSession.accountId);
        return session;
      } catch(error) {fail(installerErrorCode(error,'INSTALLER_HANDSHAKE_INVALID'));throw failed;}
    })();
    return readyPromise;
  }
  async function consume(request,seq,outcome) {
    const next=receive();send({v:2,type:'consumed',run,lease,seq,request,outcome});const frame=await next;
    if(!exact(frame,['v','type','run','lease','nextSeq']) || frame.v!==2 || frame.type!=='lease-ready' || frame.run!==run ||
      frame.lease!==lease || frame.nextSeq!==seq+1 || !integer(frame.nextSeq))stop('INSTALLER_SEQUENCE_INVALID');
    nextSeq=frame.nextSeq;
  }
  async function askSetup(key,context,binding,presentation) {
    await ready();if(pending)stop('INSTALLER_BUSY');
    const pin=installerBinding(binding);
    if(!Object.hasOwn(contexts,key) || !contexts[key](context))stop('INSTALLER_PROMPT_INVALID');
    // Snapshot before asynchronous IO. Caller mutation cannot broaden an approval.
    const snapshot=JSON.parse(JSON.stringify(context));pending=true;
    const request=randomBytes(16).toString('hex'),seq=nextSeq;
    try {
      const response=receive();send({v:2,type:'prompt',run,lease,seq,request,key,revision:pin.revision,binding:pin.digest,context:snapshot});
      if (presentation) sendPresentation(presentation);
      const frame=await response;
      if(!exact(frame,['v','type','run','lease','seq','request','key','revision','binding','action','value']) ||
        frame.v!==2 || frame.type!=='reply' || frame.run!==run || frame.lease!==lease || frame.seq!==seq || frame.request!==request ||
        frame.key!==key || frame.revision!==pin.revision || frame.binding!==pin.digest || !replyAllowed(key,snapshot,frame.action,frame.value))stop('INSTALLER_REPLY_INVALID');
      const outcome=['pause','needs-help'].includes(frame.action)?'paused':['decline','free'].includes(frame.action)?'declined':'accepted';
      if (outcome === 'paused' && pipe.native) {
        send({v:2,type:'consumed',run,lease,seq,request,outcome});
        stop('INSTALLER_PAUSED');
      }
      await consume(request,seq,outcome);
      if(outcome!=='accepted' && !(outcome==='declined' && ['source.review','connection.preview'].includes(key))) {
        fail(outcome==='paused'?'INSTALLER_PAUSED':'INSTALLER_DECLINED');throw failed;
      }
      return Object.freeze({action:frame.action,value:frame.value});
    } catch(error) {fail(installerErrorCode(error,'INSTALLER_REPLY_INVALID'));throw failed;}
    finally {pending=false;}
  }
  async function openProvider(operation) {
    await ready();if(pending)stop('INSTALLER_BUSY');
    if(!exact(operation,['operation','provider','binding','mode']) || !id(operation.operation) || !digest(operation.binding) ||
      !['cloudflare','google','claude','brain'].includes(operation.provider) || operation.mode!=='browser')stop('INSTALLER_OPERATION_INVALID');
    if(typeof pipe.navigate!=='function')stop('INSTALLER_PROVIDER_TRANSPORT_REQUIRED');
    const op=Object.freeze({...operation});const seq=nextSeq,request=randomBytes(16).toString('hex');pending=true;let opened=false,finished=false;
    let callbackReceipt, callbackOutcomeArrived = false;
    send({v:2,type:'operation-open',run,lease,seq,request,...op});
    const resultFrame = { v:2, type:'operation-result', run, lease, request, operation:op.operation, binding:op.binding };
    function matchesReceipt(frame) {
      return exact(frame,[...Object.keys(resultFrame),'result','reason']) &&
        Object.keys(resultFrame).every(key => frame[key] === resultFrame[key]);
    }
    return Object.freeze({
      async start() {
        if (!pipe.native || op.provider !== 'cloudflare' || opened || callbackReceipt || finished || failed)
          stop('INSTALLER_OPERATION_INVALID');
        const controller = new AbortController();
        callbackReceipt = receive().then(frame => {
          callbackOutcomeArrived = true;
          controller.abort();
          return frame;
        }, () => { controller.abort(); return null; });
        try {
          const ack = await pipe.navigate({v:2,type:'start',run,operation:op.operation,provider:op.provider});
          if (!exact(ack,['v','type','run','operation']) || ack.v!==2 || ack.type!=='opened' ||
              ack.run!==run || ack.operation!==op.operation) stop('INSTALLER_NAVIGATION_INVALID');
          opened = true;
          return Object.freeze({signal:controller.signal});
        } catch { fail('INSTALLER_NAVIGATION_FAILED'); throw failed; }
      },
      async navigate(uri) {
        if(finished||failed||opened||callbackReceipt)stop('INSTALLER_OPERATION_INVALID');
        // Provider code owns the exact origin allowlist and callback association.
        let url;try{url=new URL(uri);}catch{stop('INSTALLER_NAVIGATION_INVALID');}
        if(url.protocol!=='https:'||url.username||url.password)stop('INSTALLER_NAVIGATION_INVALID');
        try {
          const ack=await pipe.navigate({v:2,type:'navigate',run,operation:op.operation,provider:op.provider,uri});
          if(!exact(ack,['v','type','run','operation'])||ack.v!==2||ack.type!=='opened'||ack.run!==run||ack.operation!==op.operation)stop('INSTALLER_NAVIGATION_INVALID');
          opened=true;return Object.freeze({opened:true});
        } catch {fail('INSTALLER_NAVIGATION_FAILED');throw failed;}
      },
      async finish(result,reason) {
        if (callbackReceipt) {
          const valid = (result === 'verified' && reason === 'none') ||
            (result === 'cancelled' && reason === 'cancelled') ||
            (result === 'failed' && ['callback-port-in-use','timed-out','wrong-account','failed'].includes(reason));
          if (finished || failed || !opened || !valid) stop('INSTALLER_OPERATION_INVALID');
          finished = true;
          try {
            // If the native cancel already arrived, acknowledge it without sending a second result.
            if (!callbackOutcomeArrived) send({...resultFrame,result,reason});
            const receipt = await callbackReceipt;
            if (!matchesReceipt(receipt) ||
                !((receipt.result === result && receipt.reason === reason) ||
                  (receipt.result === 'cancelled' && receipt.reason === 'cancelled') ||
                  (receipt.result === 'expired' && receipt.reason === 'expired'))) stop('INSTALLER_PROVIDER_UNFINISHED');
            await consume(request, seq, {verified:'accepted',cancelled:'declined',failed:'invalid',expired:'invalid'}[receipt.result]);
            return Object.freeze({result:receipt.result,reason:receipt.reason});
          } catch { fail('INSTALLER_PROVIDER_UNFINISHED'); throw failed; }
          finally { pending = false; }
        }
        if(finished||failed||!opened||!['verified','cancelled','expired','failed'].includes(result)||
          !['provider_verified','provider_cancelled','provider_expired','provider_failed'].includes(reason) ||
          reason!==({verified:'provider_verified',cancelled:'provider_cancelled',expired:'provider_expired',failed:'provider_failed'})[result])stop('INSTALLER_OPERATION_INVALID');
        finished=true;
        try {
          const nativeReason = {verified:'none',cancelled:'cancelled',expired:'expired',failed:'failed'}[result];
          const response = pipe.native ? receive() : null;
          send({v:2,type:'operation-result',run,lease,request,operation:op.operation,binding:op.binding,
            result,reason:pipe.native ? nativeReason : reason});
          if (response) {
            const receipt = await response;
            if (!exact(receipt,['v','type','run','lease','request','operation','binding','result','reason']) ||
                receipt.v !== 2 || receipt.type !== 'operation-result' || receipt.run !== run || receipt.lease !== lease ||
                receipt.request !== request || receipt.operation !== op.operation || receipt.binding !== op.binding ||
                receipt.result !== result || receipt.reason !== nativeReason) stop('INSTALLER_PROVIDER_UNFINISHED');
          }
          const outcome = pipe.native ? {verified:'accepted',cancelled:'declined',expired:'paused',failed:'invalid'}[result]
            : result==='verified'?'accepted':'paused';
          if (pipe.native && outcome === 'paused') {
            send({v:2,type:'consumed',run,lease,seq,request,outcome});
            stop('INSTALLER_PROVIDER_UNFINISHED');
          }
          await consume(request,seq,outcome);
          if(result!=='verified')fail('INSTALLER_PROVIDER_UNFINISHED');
          return Object.freeze({result,reason});
        } catch {fail('INSTALLER_PROVIDER_UNFINISHED');throw failed;}finally{pending=false;}
      },
    });
  }
  async function reportStatus(status) {
    await ready();
    const operationValid = pipe.native ? ['setup','tools','choices','claude','doctor','cloudflare','creation','smoke',
      'passkey','model','google','connection','sources','answer','help','recovery'].includes(status.operation) : id(status.operation);
    const reasonValid = pipe.native ? ['none','awaiting-input','awaiting-provider','cancelled','expired','failed',
      'host-lost','invalid','offline','setup-paused','timed-out','unavailable','unverified'].includes(status.reason)
      : ['started','awaiting_owner','provider_verified','provider_cancelled','provider_expired','provider_failed','paused'].includes(status.reason);
    if(!exact(status,['operation','state','reason','workTick']) || !operationValid ||
      !['running','waiting','verified','paused','failed'].includes(status.state) ||
      !reasonValid ||
      !Number.isSafeInteger(status.workTick)||status.workTick<0)stop('INSTALLER_STATUS_INVALID');
    send({v:2,type:'status',run,lease,...status});
  }
  function sendPresentation(payload) {
    if (!pipe.native || !lease || !['answer-preview','sources','finish-ready','installation-finish','creation-restored',
      'setup-update-proof'].includes(payload?.type)) stop('INSTALLER_STATUS_INVALID');
    send({v:2,type:'journey-presentation',run,lease,payload});
  }
  async function returnToKit() {
    await ready();
    if (!pipe.native || pending) stop('INSTALLER_BUSY');
    const response = receive();
    send({v:2,type:'producer-return',run,lease});
    const ack = await response;
    if (!exact(ack,['v','type','run','lease']) || ack.v!==2 || ack.type!=='producer-return-ack' ||
        ack.run!==run || ack.lease!==lease) stop('INSTALLER_SEQUENCE_INVALID');
    stream.end();
  }
  const session=Object.freeze({run,askSetup,openProvider,reportStatus,sendPresentation,ready,returnToKit,close:()=>fail('INSTALLER_PAUSED')});
  created.add(session); active.set(session,()=>!failed && Boolean(lease));
  return session;
}

export function createNumberedInstallerSession({pipe, providerPipe, run, build, catalog}) {
  const prefix = '\\\\.\\pipe\\';
  if (![pipe, providerPipe].every(name => typeof name === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(name))) {
    stop('INSTALLER_SESSION_INVALID');
  }
  return createInstallerSession({run,build,catalog,pipe:{
    native:true,
    connect: () => createConnection(prefix + pipe),
    async navigate(frame) {
      const socket = createConnection(prefix + providerPipe);
      const timeout = setTimeout(() => socket.destroy(), 16 * 60_000);
      try {
        const body = Buffer.from(JSON.stringify(frame));
        if (body.length > MAX) stop('INSTALLER_FRAME_TOO_LARGE');
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.write(Buffer.concat([header, body]));
        let input = Buffer.alloc(0);
        for await (const chunk of socket) {
          if (input.length + chunk.length > MAX + 4) stop('INSTALLER_FRAME_TOO_LARGE');
          input = Buffer.concat([input, chunk]);
          if (input.length < 4) continue;
          const size = input.readUInt32LE();
          if (!size || size > MAX || input.length > size + 4) stop('INSTALLER_FRAME_INVALID');
          if (input.length === size + 4) return parseFrame(input.subarray(4));
        }
        stop('INSTALLER_NAVIGATION_FAILED');
      } finally {
        clearTimeout(timeout);
        socket.destroy();
      }
    },
  }});
}
export async function verifiedInstallerSession(session) {
  if(!created.has(session))stop('INSTALLER_SESSION_UNVERIFIED');
  // Only sessions created here can acquire the local brand after host negotiation.
  await session.ready();assertVerifiedInstallerSession(session);return session;
}
export function assertVerifiedInstallerSession(session) {
  if(!sessions.has(session) || !active.get(session)?.())stop('INSTALLER_SESSION_UNVERIFIED');
  return session;
}

const CONTROL_ENV = Object.freeze(['BRAIN_SETUP_CONTROL_PIPE','BRAIN_SETUP_CONTROL_RUN','BRAIN_SETUP_CONTROL_BUILD','BRAIN_SETUP_CONTROL_CATALOG']);
export function installerChildEnvironment(base={}) {
  const present=CONTROL_ENV.filter(k=>base[k]!==undefined);
  const provider = base.BRAIN_SETUP_PROVIDER_PIPE;
  const pipeName = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value);
  if(!present.length && provider===undefined)return {};
  if(present.length!==CONTROL_ENV.length || typeof base[CONTROL_ENV[0]]!=='string' ||
    !(/^\\\\\.\\pipe\\[A-Za-z0-9._-]{1,120}$/.test(base[CONTROL_ENV[0]]) || pipeName(base[CONTROL_ENV[0]]) && pipeName(provider)) ||
    (provider!==undefined && !pipeName(provider)) ||
    !id(base[CONTROL_ENV[1]]) || !/^[\x20-\x7e]{1,80}$/.test(base[CONTROL_ENV[2]]) || !digest(base[CONTROL_ENV[3]]))stop('INSTALLER_CHILD_ENV_INVALID');
  if (typeof base[CONTROL_ENV[2]] !== "string") stop('INSTALLER_CHILD_ENV_INVALID');
  return Object.fromEntries([...CONTROL_ENV, ...(provider===undefined?[]:['BRAIN_SETUP_PROVIDER_PIPE'])].map(k=>[k,base[k]]));
}

// The marker is accepted only from the negotiated control pipe, never options/env.
export function installerTestAccount(session) {
  assertVerifiedInstallerSession(session);
  return testAccounts.get(session) ?? null;
}

// TEST package only (SETUP_TEST Setup negotiates testSession on the control pipe).
// No credential persistence. Kept in this module so the package keeps its 1013 files.
const TEST_ACCOUNT_ID = /^[a-f0-9]{32}$/;
const deniedTestToken = () => { throw installerPause('INSTALLER_UNSCOPED_APPROVAL'); };
async function cloudflareRead(route, token) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + route, {
    method:'GET', redirect:'error', signal:AbortSignal.timeout(30_000),
    headers:{Authorization:'Bearer ' + token},
  });
  if (!response.ok) deniedTestToken();
  const body = await response.json();
  if (body?.success !== true) deniedTestToken();
  return body.result;
}
export async function verifyInstallerTestToken({ accountId, environment, request = cloudflareRead }) {
  try {
    const token = environment?.CLOUDFLARE_API_TOKEN;
    if (!TEST_ACCOUNT_ID.test(accountId ?? '') || environment?.CLOUDFLARE_ACCOUNT_ID !== accountId ||
        typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,2048}$/.test(token)) deniedTestToken();
    // The pinned doctor also supports this endpoint: an active account-owned
    // token is bound by Cloudflare to the account in the URL. Prefer it; no
    // global token-management permission is needed for the runner credential.
    let accountOwned = false;
    try {
      const verified = await request(`/accounts/${accountId}/tokens/verify`, token);
      accountOwned = verified?.status === 'active' && TEST_ACCOUNT_ID.test(verified?.id ?? '');
    } catch { /* A user-owned token can instead prove its explicit policies. */ }
    if (!accountOwned) {
      const verified = await request('/user/tokens/verify', token);
      if (verified?.status !== 'active' || !TEST_ACCOUNT_ID.test(verified?.id ?? '')) deniedTestToken();
      // Status/visibility alone do not prove a user-owned token's scope. If the token can read its
      // own policies, every policy must allow exactly the test account. If it cannot (Cloudflare 9109:
      // no "API Tokens Read"; the read throws or returns no result), the exact GET /accounts check
      // below bounds every account-scoped permission to the test account (founder decision 12-02).
      let detail = null;
      try { detail = await request('/user/tokens/' + verified.id, token); } catch { detail = null; }
      if (detail != null && (detail.id !== verified.id || !Array.isArray(detail.policies) || !detail.policies.length ||
          detail.policies.some(policy => policy?.effect !== 'allow' || !policy.resources ||
            Object.keys(policy.resources).length !== 1 ||
            policy.resources['com.cloudflare.api.account.' + accountId] !== '*'))) deniedTestToken();
    }
    const accounts = await request('/accounts', token);
    if (!Array.isArray(accounts) || accounts.length !== 1 || accounts[0]?.id !== accountId) deniedTestToken();
    installerText(accounts[0].name);
    if (accounts[0].name.includes(token)) deniedTestToken();
    return Object.freeze({id:accountId, name:accounts[0].name});
  } catch { deniedTestToken(); } // Provider errors may contain credentials; never forward them.
}
