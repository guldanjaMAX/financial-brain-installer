// Loaded by SETUP_TEST only. The existing first-answer driver opts in explicitly.
(function(global) {
  'use strict';
  function create(api,options={}) {
    const keepGoing=options.keepGoing===true;let firstFailure=null;
    let folderReady=false, matched=false, finish=null, bank='waiting', requested=false, probing=false, failure='bank-ui-failed';
    // Closed TEST diagnostics only; never echo provider text or bank values.
    const bankFailures=['invalid','invalid-keys','unavailable','provider-conflict','environment-conflict',
      'deploy-failed','deploy-uncertain','save-failed','interrupted'];
    function fail(reason) {bank='failed';failure=reason;}
    const bridge=api.chrome.webview, doc=api.document;
    function cleanup() {for(const id of ['bankClientId','bankSecret']) {const input=doc.querySelector('#'+id);if(input)input.value='';}}
    const set=(id,value)=>{const input=doc.querySelector('#'+id);if(!input)return false;
      if(input.type==='checkbox')input.checked=value;else input.value=value;
      input.dispatchEvent(new api.Event('input',{bubbles:true}));input.dispatchEvent(new api.Event('change',{bubbles:true}));return true;};
    function receive(m) {
      if(keepGoing&&['bank-keys-ready','bank-keys-result'].includes(m?.type)&&m.operation!==finish?.operation)return;
      if(m?.type==='folder-result'&&m.outcome==='selected') folderReady=true;
      if(m?.type==='bank-keys-ready') {
        if(m.environment!=='sandbox'&&m.environmentLocked) { fail('bank-environment-locked');return; }
        bank='entry';
      }
      if(m?.type==='setup-test-bank-values'&&bank==='entry'&&m.operation===finish?.operation) {
        // This message is never sent to the robot channel, receipt, clipboard or console.
        // The key boxes render only after Setup leaves its "Preparing your bank settings" progress state,
        // so wait for them (up to 90 s) instead of failing on the first message.
        let cid=m.clientId, sec=m.secret; m.clientId=m.secret=null; bank='filling';
        const started=Date.now();
        const tryFill=()=>{
          if(bank!=='filling'){cid=sec=null;return;}
          if(doc.querySelector('#bankClientId')&&doc.querySelector('#bankSecret')){
            const ok=set('bankEnvironment','sandbox')&&set('bankClientId',cid)&&set('bankSecret',sec)&&set('bankRegistered',true);
            cid=sec=null;
            if(ok)bank='filled';else {cleanup();fail('bank-inputs-missing');}
            return;
          }
          if(typeof api.setTimeout!=='function'||Date.now()-started>90000){cid=sec=null;cleanup();fail('bank-inputs-missing');return;}
          api.setTimeout(tryFill,500);
        };
        tryFill();
      }
      if(m?.type==='bank-keys-result') {
        if(m.outcome==='saved')bank='saved';
        else fail('bank-result:'+(bankFailures.includes(m.outcome)?m.outcome:'unlisted'));
      }
    }
    function tick(click) {
      if(!finish||(!matched&&!firstFailure))return;
      if(bank==='failed'&&keepGoing&&failure!=='bank-environment-locked'&&
        !['bank-result:provider-conflict','bank-result:environment-conflict','bank-result:deploy-uncertain'].includes(failure)) {
        cleanup();click('bank-keys-later','journey-bank-back');bank='finished';
      }
      if(bank==='failed') {cleanup();bridge.postMessage({type:'setup-test-journey-stop',reason:failure});bank='stopped';return;}
      if(bank==='waiting')click('finish-open-bank','journey-open-bank');
      if(bank==='entry'&&!requested) {requested=true;bridge.postMessage({type:'setup-test-bank-values',operation:finish.operation});}
      if(bank==='filled')click('bank-keys-save','journey-bank-save');
      if(bank==='saved') {click('bank-keys-later','journey-bank-back');bank='returning';return;}
      if(bank==='returning'&&doc.querySelector('button[data-action="finish-start"]')) {
        click('finish-start','journey-finish');bank='finished';return;
      }
      if(bank==='finished'&&!probing) {probing=true;bridge.postMessage({type:'setup-test-journey-probe',operation:finish.operation,...(keepGoing?{firstFailure}: {})});}
    }
    return {get folderReady(){return folderReady;},get matched(){return matched;},
      withoutAnswer(reason){if(keepGoing)firstFailure=reason;},
      card(preview,text){
        if(/\bconfidence\s*[:=(]?\s*(?:high|medium|low|\d)|\b(?:high|medium|low)\s+confidence\b|\b\d+(?:\.\d+)?\s*%\s*confidence\b|\(\s*\d+(?:\.\d+)?%\s*\)/i.test(text))return false;
        matched=true;return true;
      },finish(m){finish=m;},receive,tick,cleanup};
  }
  if(typeof module==='object')module.exports={create};else global.SetupTestJourney={create};
})(globalThis);
