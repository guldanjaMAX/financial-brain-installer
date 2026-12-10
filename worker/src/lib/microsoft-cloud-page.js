import {OWNER_PAGE_CSS} from './owner-page-style.js';
export const MICROSOFT_PAGE_CSS=OWNER_PAGE_CSS+'\n[hidden]{display:none!important}';
export const MICROSOFT_PAGE_JS=String.raw`(function(){
 const status=document.getElementById('status'),connect=document.getElementById('connect'),enable=document.getElementById('enable'),check=document.getElementById('check'),disconnect=document.getElementById('disconnect');
 const marker='brain-microsoft-connect';let busy=false;
 function remember(v){try{if(v)sessionStorage.setItem(marker,'1');else sessionStorage.removeItem(marker);}catch{}}
 function pending(){try{return sessionStorage.getItem(marker)==='1';}catch{return false;}}
 async function api(action,method='GET'){
  const r=await fetch('/api/oauth/microsoft/'+action,{method,credentials:'same-origin',redirect:'error',headers:{'X-Brain-App':'1'},cache:'no-store'});
  if(!r.ok)throw Error('unverified');return r.json();
 }
 async function refresh(){const v=await api('status');status.textContent=v.message;
  if(v.cloud_sync_line)status.textContent+=' '+v.cloud_sync_line;
  connect.textContent=v.connected?'Reconnect Microsoft':'Connect Microsoft';enable.hidden=!v.connected;
  enable.textContent=v.enrollment?.enrolled?'Resume Outlook refresh':'Enable Outlook refresh';disconnect.hidden=!v.connected;
  if(v.connected){for(const source of v.enrollment?.sources||[]){if(!source.enrolled)continue;status.textContent+=' '+(source.kind==='outlook-calendar'?(source.status==='ready'?'The last calendar window pass finished.':'Calendar import is pending or needs attention. Check Sources for what is missing.'):(source.status==='ready'?'The last selected-folder pass finished.':'Outlook mail import is pending or needs attention. Check Sources for what is missing.'));}}
  return v;
 }
 async function run(fn){if(busy)return;busy=true;connect.disabled=enable.disabled=check.disabled=disconnect.disabled=true;
  try{await fn();}catch{status.textContent='Microsoft connection could not be confirmed. Check status again or ask your installer to check configuration. Import completeness has not been confirmed.';}
  finally{busy=false;connect.disabled=enable.disabled=check.disabled=disconnect.disabled=false;}}
 connect.addEventListener('click',()=>run(async()=>{const r=await api('start','POST'),u=new URL(r.authorization_url);
  if(u.origin!=='https://login.microsoftonline.com'||!/^\/[a-f0-9-]+\/oauth2\/v2\.0\/authorize$/i.test(u.pathname)||u.username||u.password)throw Error('unverified');
  remember(true);location.assign(u.href);}));
 enable.addEventListener('click',()=>run(async()=>{await api('enroll','POST');remember(false);await refresh();}));
 check.addEventListener('click',()=>run(refresh));disconnect.addEventListener('click',()=>run(async()=>{await api('disconnect','POST');remember(false);await refresh();}));
 run(async()=>{const v=await refresh();if(pending()&&v.connected){await api('enroll','POST');remember(false);await refresh();}});
})();`;
export function microsoftCloudPage(){return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Access | Microsoft</title><link rel="stylesheet" href="/app/assets/microsoft.css"><body><main class="task">
<a class="back" href="/app?view=access">Back to Access</a><h1 class="h1">Microsoft</h1>
<p>Connect your work or school Microsoft 365 account. Outlook access is read only. This reads Inbox, Sent Items and Archive plus your default Outlook calendar, from 30 days back to 90 days ahead. Other folders, OneDrive, SharePoint and shared calendars are not enabled.</p>
<p>Only attachment names, types and sizes are read. The contents of attachments are missing. Existing records stay in your Brain when you disconnect. A connected account does not confirm complete mailbox history.</p>
<p id="status" role="status" aria-live="polite">Checking Microsoft connection...</p><div class="actions">
<button id="connect" class="btn btn-primary">Connect Microsoft</button><button id="enable" class="btn btn-primary" hidden>Enable Outlook refresh</button>
<button id="check" class="btn btn-secondary">Check status</button><button id="disconnect" class="btn btn-secondary" hidden>Disconnect Microsoft</button></div>
<noscript>Enable JavaScript to connect Microsoft.</noscript></main><script type="module" src="/app/assets/microsoft.js"></script></html>`;}
