import {OWNER_PAGE_CSS} from './owner-page-style.js';
export const MICROSOFT_PAGE_CSS=OWNER_PAGE_CSS+'\n[hidden]{display:none!important}.task>p,.task>details{margin-top:1rem}summary{cursor:pointer;color:var(--color-ink-soft);font-size:var(--text-sm)}details>div{margin-top:var(--space-3)}';
// Literal browser code keeps Wrangler keepNames helpers out of the page script.
export const MICROSOFT_PAGE_JS=String.raw`(function(){
 const status=document.getElementById('status'),connect=document.getElementById('connect'),enable=document.getElementById('enable'),check=document.getElementById('check'),disconnect=document.getElementById('disconnect');
 const introduction='Connect your Microsoft 365 account so your Brain can read your Outlook email and calendar. Read only: your Brain never sends, changes or deletes anything.';
 let busy=false,review;
 async function api(action,method='GET'){
  const r=await fetch('/api/oauth/microsoft/'+action,{method,credentials:'same-origin',redirect:'error',headers:{'X-Brain-App':'1'},cache:'no-store'});
  if(!r.ok)throw Error('unverified');return r.json();
 }
 function show(v){
  const connected=v.connected===true,sources=Array.isArray(v.enrollment?.sources)?v.enrollment.sources:[];
  const names={outlook:'Outlook','outlook-calendar':'Outlook calendar'};
  const valid=sources.length>0&&sources.every(s=>s&&Object.hasOwn(names,s.kind))&&
    new Set(sources.map(s=>s.kind)).size===sources.length;
  const calendarMissing=sources.some(s=>s?.kind==='outlook-calendar'&&s.missing==='MICROSOFT_CALENDAR_SCOPE_MISSING');
  const failed=Boolean(v.cloud_sync?.code)||sources.some(s=>Boolean(s?.error_code)||s?.paused===true);
  const selected=['outlook','outlook-calendar'].map(kind=>sources.find(s=>s?.kind===kind));
  const times=selected.map(s=>s?.status==='ready'&&s.enrolled===true?Date.parse(s.last_ingest_at):NaN);
  const enrolled=valid&&v.enrollment.enrolled===true&&sources.every(s=>s.enrolled===true);
  const done=enrolled&&times.every(Number.isFinite);
  const prepared=valid&&v.enrollment.state==='prepared'&&!enrolled;
  connect.textContent=connected?'Reconnect Microsoft':'Connect Microsoft';
  connect.className='btn '+(connected?'btn-secondary':'btn-primary');disconnect.hidden=!connected;
  enable.textContent=failed?'Resume Outlook refresh':'Enable Outlook refresh';
  enable.hidden=!connected||calendarMissing||!(prepared||enrolled&&failed);
  review=enable.hidden?null:JSON.stringify([failed,v.enrollment.state,sources.map(s=>s.kind)]);
  if(!connected)status.textContent=v.state==='renew_credential'
   ?'The Microsoft app credential needs renewal. Ask your installer to renew the client secret.':introduction;
  else if(calendarMissing)status.textContent='Reconnect Microsoft to add calendar access. Existing records remain available.';
  else if(failed)status.textContent='Connected. Microsoft refresh needs attention. Check Sources for the next step.';
  else if(prepared)status.textContent='Connected. Ready to enable '+sources.map(s=>names[s.kind]).join(' and ')+'.';
  else if(done)status.textContent='Connected and up to date. Last updated '+new Date(Math.min(...times)).toISOString().slice(0,19).replace('T',' ')+' UTC'+'.';
  else if(v.enrollment?.state==='needs_preparation')status.textContent='Connected. Ask your installer to finish preparing Outlook refresh.';
  else status.textContent='Connected. Your email and calendar are loading; this can take a few minutes. You can close this page.';
 }
 async function refresh(){const v=await api('status');show(v);return v;}
 async function run(fn){if(busy)return;busy=true;connect.disabled=enable.disabled=check.disabled=disconnect.disabled=true;
  try{return await fn();}catch{status.textContent='Microsoft connection could not be confirmed. Check status again or ask your installer to check the connection.';}
  finally{busy=false;connect.disabled=enable.disabled=check.disabled=disconnect.disabled=false;}}
 const start=()=>run(async()=>{const r=await api('start','POST'),u=new URL(r.authorization_url);
  if(u.origin!=='https://login.microsoftonline.com'||!/^\/[a-f0-9-]+\/oauth2\/v2\.0\/authorize$/i.test(u.pathname)||u.username||u.password)throw Error('unverified');
  location.assign(u.href);});
 const resume=()=>run(async()=>{
  const displayed=review;
  await refresh();
  if(displayed&&displayed===review){await api('enroll','POST');await refresh();}
 });
 connect.addEventListener('click',start);enable.addEventListener('click',resume);
 check.addEventListener('click',()=>run(refresh));disconnect.addEventListener('click',()=>run(async()=>{await api('disconnect','POST');await refresh();}));
 const ready=run(refresh);
 return {ready,start,resume,refresh};
})();`;
export function microsoftCloudPage(){return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Access | Microsoft</title><link rel="stylesheet" href="/app/assets/microsoft.css"><body><main class="task">
<a class="back" href="/app?view=access">Back to Access</a><h1 class="h1">Microsoft</h1>
<p id="status" role="status" aria-live="polite">Connect your Microsoft 365 account so your Brain can read your Outlook email and calendar. Read only: your Brain never sends, changes or deletes anything.</p>
<div class="actions"><button id="connect" class="btn btn-primary">Connect Microsoft</button><button id="enable" class="btn btn-secondary" hidden>Enable Outlook refresh</button>
<button id="check" class="btn btn-secondary">Check status</button><button id="disconnect" class="btn btn-secondary" hidden>Disconnect Microsoft</button></div>
<details><summary>What your Brain reads</summary><div class="stack">
<p>Your Brain reads Inbox, Sent Items and Archive plus your default Outlook calendar, from 30 days back to 90 days ahead. Other folders, OneDrive, SharePoint and shared calendars are not enabled.</p>
<p>Mail attachments are read after the mail itself, newest first, up to 8 MB each. Scans, pictures and some other kinds of attachments are only listed by name. A completed calendar window covers those dates; a connected account does not confirm complete mailbox history.</p>
<p>Existing records stay in your Brain when you disconnect.</p></div></details>
<noscript>Enable JavaScript to connect Microsoft.</noscript></main><script type="module" src="/app/assets/microsoft.js"></script></html>`;}
