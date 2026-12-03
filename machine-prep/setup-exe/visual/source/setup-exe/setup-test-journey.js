// Loaded by SETUP_TEST only. The existing first-answer driver opts in explicitly.
(function(global) {
  'use strict';
  function create(api) {
    let folderReady=false, matched=false, finish=null, bank='waiting', requested=false, probing=false;
    const bridge=api.chrome.webview, doc=api.document;
    function cleanup() {for(const id of ['bankClientId','bankSecret']) {const input=doc.querySelector('#'+id);if(input)input.value='';}}
    const set=(id,value)=>{const input=doc.querySelector('#'+id);if(!input)return false;
      if(input.type==='checkbox')input.checked=value;else input.value=value;
      input.dispatchEvent(new api.Event('input',{bubbles:true}));input.dispatchEvent(new api.Event('change',{bubbles:true}));return true;};
    function receive(m) {
      if(m?.type==='folder-result'&&m.outcome==='selected') folderReady=true;
      if(m?.type==='bank-keys-ready') {
        if(m.environment!=='sandbox'&&m.environmentLocked) { bank='failed';return; }
        bank='entry';
      }
      if(m?.type==='setup-test-bank-values'&&bank==='entry'&&m.operation===finish?.operation) {
        // This message is never sent to the robot channel, receipt, clipboard or console.
        const ok=set('bankEnvironment','sandbox')&&set('bankClientId',m.clientId)&&set('bankSecret',m.secret)&&set('bankRegistered',true);
        m.clientId=m.secret=null;
        if(ok)bank='filled';else {cleanup();bank='failed';}
      }
      if(m?.type==='bank-keys-result') bank=m.outcome==='saved'?'saved':'failed';
    }
    function tick(click) {
      if(!finish||!matched)return;
      if(bank==='failed') {cleanup();bridge.postMessage({type:'setup-test-journey-stop',reason:'bank-ui-failed'});bank='stopped';return;}
      if(bank==='waiting')click('finish-open-bank','journey-open-bank');
      if(bank==='entry'&&!requested) {requested=true;bridge.postMessage({type:'setup-test-bank-values',operation:finish.operation});}
      if(bank==='filled')click('bank-keys-save','journey-bank-save');
      if(bank==='saved') {click('bank-keys-later','journey-bank-back');bank='returning';return;}
      if(bank==='returning'&&doc.querySelector('button[data-action="finish-start"]')) {
        click('finish-start','journey-finish');bank='finished';return;
      }
      if(bank==='finished'&&!probing) {probing=true;bridge.postMessage({type:'setup-test-journey-probe',operation:finish.operation});}
    }
    return {get folderReady(){return folderReady;},get matched(){return matched;},
      card(preview,text){
        if(/\bconfidence\s*[:=(]?\s*(?:high|medium|low|\d)|\b(?:high|medium|low)\s+confidence\b|\b\d+(?:\.\d+)?\s*%\s*confidence\b|\(\s*\d+(?:\.\d+)?%\s*\)/i.test(text))return false;
        matched=true;return true;
      },finish(m){finish=m;},receive,tick,cleanup};
  }
  if(typeof module==='object')module.exports={create};else global.SetupTestJourney={create};
})(globalThis);
