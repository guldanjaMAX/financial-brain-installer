/* Pure renderer shared by the local page and offline tests. State comes only from the engine. */
(function (global) {
 'use strict';
 const escape = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const eq = (a,b) => JSON.stringify(a)===JSON.stringify(b);
 // Display every stage from the start; engine completion remains separate.
 function stepsFor(flow,screen) { return flow.steps.concat(flow.recordSteps); }
 function validate(flow,e) {
  if (!flow || !e || !Object.hasOwn(flow.screens,e.step)) return false;
  const fields=['protocol','seq','id','phase','step','minutes','state','message','completed','actions'];
  if(Object.keys(e).length!==fields.length || Object.keys(e).some(k=>!fields.includes(k))) return false;
  const s=flow.screens[e.step];
  return e.protocol===1 && Number.isSafeInteger(e.seq) && e.seq>0 && typeof e.id==='string' && /^[a-zA-Z0-9-]{1,80}$/.test(e.id) &&
   e.phase===s.phase && e.state===s.state && (e.minutes===null || (Number.isSafeInteger(e.minutes) && e.minutes>0 && e.minutes<=240)) && e.message===s.message && eq(e.actions,s.actions) &&
   Array.isArray(e.completed) && new Set(e.completed).size===e.completed.length && e.completed.every(id=>s.allowedCompleted.includes(id)) && (!s.requiresAllCompleted || (s.recordProgress ? stepsFor(flow,s) : flow.steps).every(t=>e.completed.includes(t.id)));
 }
 function reduce(flow,current,next) { return validate(flow,next) && next.seq===(current ? current.seq+1 : 1) && (!current || current.completed.every(id=>next.completed.includes(id))) ? next : current; }
 function action(e,a) { return e && e.actions.includes(a) ? {type:'action',id:e.id,seq:e.seq,action:a} : null; }
 const clock='<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/><path d="M12 6v6l4 2" stroke="currentColor" stroke-width="1.7"/></svg>';
 const lock='<svg width="16" height="18" viewBox="0 0 14 16" fill="none" aria-hidden="true"><rect x="1.5" y="7" width="11" height="8" rx="2" stroke="currentColor" stroke-width="1.3"/><path d="M4 7V5a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.3"/></svg>';
 function render(flow,e,platform='windows') {
  if(!validate(flow,e)) throw new Error('EVENT_INVALID');
  const s=flow.screens[e.step],c=flow.copy;
  let html=`<div class="screen-top"><span class="status${e.state==='stop'?' warning':''}">${escape(e.state==='stop'?c.stopped:flow.copy.phases[e.phase])}</span>${!flow.timing.measured || e.minutes===null?'':`<span class="step-time">About ${escape(e.minutes)} min left</span>`}</div><h1 id="screen-title" tabindex="-1">${escape(s.title)}</h1>`;
  if(s.intro) html+=`<p class="intro">${escape(s.intro)}</p>`;
  html+=`<p class="intro screen-message" role="status">${escape(e.message)}</p>`;
  if(e.step==='welcome') html+=`<p class="session-note welcome-eligibility">${escape(c.welcomeEligibility)}</p>`;
  if(e.state==='stop') html+=`<p class="help-note" role="note">${escape(c.helpNote)}</p>`;
  // Keep consent before reassurance and expandable content at every window size.
  if(e.actions.length) html+=`<div class="actions">${e.actions.map(a=>`<button type="button" class="${a==='continue'?'primary':'secondary'}" data-action="${escape(a)}">${escape(e.step==='welcome'&&a==='continue'?c.consent:c[a])}</button>`).join('')}</div>`;
  if(e.step==='welcome') {
   const duration=flow.timing.measured && flow.timing.totalMinutes>0 ? c.measured.replace('{minutes}',flow.timing.totalMinutes) : c.unmeasured;
   html+=`<div class="hero-split"><div><p class="time-pill">${clock}${escape(duration)}</p><p class="intro"><strong>${escape(c.welcomeBold)}</strong></p></div><div class="badge-stack" aria-label="Trust and release checks">`;
   for(const b of flow.badges.filter(b=>b.platform==='all' || b.platform===platform)) html+=`<span class="badge">${lock}<span>${escape(b.label)}</span></span>`;
   html+='</div></div>';
   html+=`<ul class="trust">${flow.trust.map(t=>`<li>${lock}<span>${escape(t)}</span></li>`).join('')}</ul>`;
   html+=`<details class="installer-details"><summary>${escape(c.detailsTitle)}</summary><p>${escape(c.preparationDetails)}</p></details>`;
  }
  if(s.terminal) html+=`<section class="terminal"><h2>${escape(c.terminalTitle)}</h2><p>${escape(c.terminal)}</p></section>`;
  if(e.step!=='welcome' && e.state!=='stop') {
   const steps=stepsFor(flow,s);
   const active=s.progressStage===null ? null : steps.find(t=>t.id===s.progressStage && !e.completed.includes(t.id)) || steps.find(t=>!e.completed.includes(t.id));
   html+=`<section class="card" aria-label="${escape(c.progress)}"><div class="progress-head"><span>${escape(c.progress)}</span><span>${e.completed.length} / ${steps.length}</span></div><progress value="${e.completed.length}" max="${steps.length}" aria-label="${escape(c.progress)}"></progress><p class="current-stage">${escape(active ? active.label : e.completed.length===steps.length ? 'All stages complete' : s.title)}</p><details class="stage-details"><summary>Show all stages</summary><ol class="task-list">${steps.map(t=>`<li class="task${e.completed.includes(t.id)?' done':active?.id===t.id?' current':''}"${active?.id===t.id?' aria-current="step"':''}><span class="task-dot">${e.completed.includes(t.id)?'✓':active?.id===t.id?'›':'·'}</span><span class="task-text">${escape(t.label)}</span></li>`).join('')}</ol></details></section>`;
  }
  if(e.state==='handoff' || e.state==='ready-prompt') html+=`<p class="quiet footnote">${lock}<span>${escape(c.private)}</span></p>`;
  return html;
 }
 const api={escape,validate,render,reduce,action,stepsFor};
 if(typeof module==='object' && module.exports) module.exports=api;
 if(!global.document) return;
 const doc=global.document;let flow=null,current=null,preview=false;
 function draw(e) {
  const next=reduce(flow,current,e);if(next===current)return;
  current=next;doc.getElementById('screen').innerHTML=render(flow,next);
  doc.getElementById('phases').innerHTML=flow.copy.phases.map((name,i)=>`<li class="phase${i===e.phase?' active':''}${flow.steps.filter(t=>t.phase===i).length && flow.steps.filter(t=>t.phase===i).every(t=>e.completed.includes(t.id))?' complete':''}"${i===e.phase?' aria-current="step"':''}><span class="phase-circle">${i+1}</span>${escape(name)}</li>`).join('');
  doc.getElementById('screen-title').focus({preventScroll:true});
  if(preview && global.chrome?.webview) {
   doc.fonts.ready.then(()=>global.requestAnimationFrame(()=>global.requestAnimationFrame(()=>{
    global.chrome.webview.postMessage({type:'rendered',id:e.id,seq:e.seq,step:e.step});
   })));
  }
 }
 function receive(data) {
  if(data.type==='boot' && !flow) {
   flow=data.flow; preview=data.preview===true;
   doc.getElementById('version').textContent=flow.copy.version.replace('{version}',flow.version);
   doc.getElementById('footer-note').textContent=flow.copy.footer;
   if(preview) { const banner=doc.getElementById('preview-banner');banner.textContent=flow.copy.preview;banner.hidden=false; }
  } else if(data.type==='fixture-reset' && preview) current=null;
  else if(data.type==='event' && flow) draw(data.event);
 }
 doc.addEventListener('click',e=>{
  const btn=e.target.closest('[data-action]');if(!btn || !current || preview)return;
  const message=action(current,btn.dataset.action);if(!message)return;
  // Disable the whole action group. Engine acknowledgement produces the next state.
  doc.querySelectorAll('[data-action]').forEach(b=>{b.disabled=true;});
  global.chrome?.webview?.postMessage(message);
 });
 if(global.chrome?.webview) {
  global.chrome.webview.addEventListener('message',e=>receive(e.data));
  global.chrome.webview.postMessage({type:'ready'});
 }
 // Explicit fixture mode only, supplied by the host render harness before this script loads.
 if(global.__SETUP_REVIEW__) {
  receive({type:'boot',flow:global.__SETUP_REVIEW__.flow,preview:true});
  receive({type:'event',event:global.__SETUP_REVIEW__.event});
 }
})(typeof window==='object'?window:globalThis);
