// TEST-only owner-session probe. No admin key, token fabrication or production Plaid.
(function(global) {
  'use strict';
  const fail=code=>{throw Error(code);};
  const need=(yes,code)=>{if(!yes)fail(code);};
  const parts=['figurePeriod','coverage','gaps','estimates','sourceCheck'];
  const visibleConfidence=/\b(?:high|medium|low)\s+confidence\b|\bconfidence\s*[:=(]?\s*(?:high|medium|low|\d)|\b\d+(?:\.\d+)?\s*%\s*confidence\b/i;
  const amount=value=>{
    const m=/^(-?)(\d+)(?:\.(\d{2}))?$/.exec(String(value).replace(/,/g,''));
    if(!m)return null;const n=Number(m[2])*100+Number(m[3]||0);return Number.isSafeInteger(n)?(m[1]?-n:n):null;
  };
  function answerCheck(body,sourceId,expectedMinor,options={}) {
    const text=body?.answer;
    need(typeof text==='string'&&text.length>0&&!body.answer_error,'answer-unavailable');
    need(body.answer_contract?.version===1,'answer-contract');
    // The first part is the lead answer. The remaining four labels are the actual runtime contract.
    need(/Coverage:/i.test(text)&&/Missing or counted twice:|Missing:|Gaps:/i.test(text)&&
      /Estimates:/i.test(text)&&/How to check:|Source check:/i.test(text),'answer-parts');
    need(!visibleConfidence.test(text)&&!/(?:^|\n)\s*(?:confidence|certainty)\s*[:=]|\(\s*\d+(?:\.\d+)?%\s*\)/i.test(text),'answer-confidence-visible');
    need(!/\b(?:cannot|can't|unable to) answer\b|^The documents do not answer/i.test(text),'answer-refusal');
    const evidence=body.citations || [];
    need(evidence.some(r=>r.id===sourceId||r.doc_uid===sourceId||r.source_id===sourceId||
      r.source+':'+r.source_id===sourceId||r.source+':'+r.ref===sourceId),'answer-source');
    need(evidence.some(r=>(r.source+':'+r.ref===sourceId||r.id===sourceId)&&Number.isInteger(r.n)&&
      text.includes('['+r.n+']')),'answer-citation');
    const score=body.confidence?.score ?? body.confidence?.percent;
    need(typeof score==='number'&&Number.isFinite(score)&&score>=0&&score<=100,'answer-internal-assessment');
    const missing=body.confidence?.missing;
    if(score<100)need(Array.isArray(missing)&&missing.length>0&&missing.every(s=>typeof s==='string'&&s.length>0&&text.includes(s)),'answer-missing-evidence');
    const figures=[...text.matchAll(/(?:USD\s*|\$)\s*(-?[\d,]+\.\d{2})/g)].map(m=>amount(m[1]));
    // A quoted bank table carries its neighbouring rows, so that one caller only requires the asked figure to be present.
    need(figures.length>0&&(options.otherFigures===true?figures.includes(expectedMinor):figures.every(n=>n===expectedMinor)),'answer-figure');
    // Return only booleans, never the internal confidence or answer/source contents.
    return {status:'PASS',fiveParts:true,sources:true,figureChecked:true,missingDisclosed:score===100||missing.length>0};
  }
  function dailyCheck(value,now) {
    need(value?.installed===true&&value.enabled===true&&value.verified===true&&
      Number.isFinite(Date.parse(value.nextRun))&&Date.parse(value.nextRun)>now,'daily-schedule');
    need(Array.isArray(value.sources)&&value.sources.length>0&&value.folderWatched===true,'daily-folder');
    need(value.sources.every(r=>r.connected===true&&r.scheduled===true&&['daily-task','worker-cron','existing-local-scheduler','push','resident-capture'].includes(r.owner)),'daily-sources');
    need(value.sources.every(r=>Number.isFinite(Date.parse(r.nextRun))&&Date.parse(r.nextRun)>now),'daily-source-next-run');
    need(value.sources.some(r=>r.source==='local_folder'),'daily-folder-source');
    return {status:'PASS',nextRun:value.nextRun,sources:value.sources,folderWatched:true};
  }
  function create(api) {
    let sequence=0, token=null, lastStep='start';
    const slug=v=>String(v||'x').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,24)||'x';
    const now=()=>api.Date.now();
    const request=async(path,body,headers={})=>{
      lastStep=String(path).split('?')[0];
      const response=await api.fetch(path,{method:body===undefined?'GET':'POST',credentials:'same-origin',
        cache:'no-store',redirect:'error',signal:api.AbortSignal.timeout(120000),
        headers:{'Content-Type':'application/json','X-Brain-App':'1',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
      if(!response.ok){const w={400:'badrequest',401:'unauthorized',403:'forbidden',404:'notfound',409:'conflict',413:'toolarge',429:'ratelimited',503:'unavailable'}[response.status]||(response.status>=500?'servererror':'httperror');fail(('owner-'+slug(lastStep).replace(/[0-9]/g,'')+'-'+w).replace(/-+/g,'-').slice(0,63));}return response.json();
    };
    const encode=bytes=>api.btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const random=()=>encode(api.crypto.getRandomValues(new Uint8Array(32)));
    const decode=s=>Uint8Array.from(api.atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    const closed=/^[a-z][a-z-]{1,63}$/;
    // While a poll waits, a 429/503/5xx answer or a dropped connection means "not ready yet", not a failed journey.
    const transient=error=>/-(?:unavailable|servererror|ratelimited)$/.test(error?.message||'')||
      ['TimeoutError','AbortError'].includes(error?.name)||(error?.name==='TypeError'&&/fetch|network/i.test(error.message||''));
    // A failed native step answers {error:<closed reason>}, so the receipt names the stage and the cause.
    const native=async action=>{
      lastStep='native-'+action;
      const value=await api.native(action);
      if(value&&typeof value.error==='string')fail(closed.test(value.error)?value.error:'native-failed');
      return value;
    };
    async function login() {
      const options=await request('/auth/login/options',{});
      lastStep='passkey-get';
      const credential=await api.navigator.credentials.get({publicKey:{challenge:decode(options.challenge),rpId:options.rp_id,
        userVerification:'required',allowCredentials:[],timeout:60000}});
      const result=await request('/auth/login/verify',{credentialId:credential.id,authenticatorData:encode(credential.response.authenticatorData),
        clientDataJSON:encode(credential.response.clientDataJSON),signature:encode(credential.response.signature)});
      need(result.signed_in===true,'owner-login');
      const me=await request('/api/app/me',{});
      need(me.signed_in===true&&me.principal?.kind==='owner'&&me.principal.grant_id===null,'owner-principal');
    }
    async function oauth() {
      await login();
      const redirect=api.location.origin+'/app',state=random(),verifier=random();
      const challenge=encode(await api.crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)));
      const client=await request('/oauth/register',{client_name:'Setup TEST journey',redirect_uris:[redirect]});
      need(typeof client.client_id==='string','oauth-client');
      const query=new URLSearchParams({client_id:client.client_id,redirect_uri:redirect,response_type:'code',scope:'librarian',
        state,code_challenge:challenge,code_challenge_method:'S256'});
      // Same owner-session consent endpoint used by the real Approve button.
      const decision=await request('/oauth/authorize/decision?'+query,{});
      const back=new URL(decision.redirect);
      need(back.origin===api.location.origin&&back.pathname==='/app'&&back.searchParams.get('state')===state&&
        back.searchParams.has('code')&&!back.searchParams.has('error'),'oauth-state');
      const grant=await request('/oauth/token',{grant_type:'authorization_code',client_id:client.client_id,
        redirect_uri:redirect,code:back.searchParams.get('code'),code_verifier:verifier});
      need(grant.token_type==='Bearer'&&grant.scope==='librarian'&&typeof grant.access_token==='string','oauth-token');
      token=grant.access_token;
      // Rejected unauthenticated access must reach the endpoint before the positive probe.
      lastStep='mcp-unauthenticated';
      const unauth=await api.fetch('/mcp',{method:'POST',redirect:'error',signal:api.AbortSignal.timeout(120000),
        headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++sequence,method:'tools/list'})});
      need(unauth.status===401,'mcp-unauthenticated');
      const listed=await rpc('tools/list');
      for(const name of ['search','fetch','brain_money_overview'])need(listed.tools?.some(t=>t.name===name&&t.inputSchema),'mcp-tool-schema');
      await tool('search',{query:'setup synthetic journey'});
      const money=await tool('brain_money_overview',{});
      const overview=payload(money);
      // The Worker answers a partial overview with null lists; name the unavailable part instead of a shape failure.
      if(!Array.isArray(overview.accounts)||!Array.isArray(overview.months))
        fail(('mcp-money-'+slug(overview.limitations?.[0]?.scope||overview.status||'shape').replace(/[0-9]/g,'')).replace(/-+/g,'-'));
      need(/^\d{4}-\d{2}-\d{2}$/.test(overview.today),'mcp-money-result');
      return {status:'PASS',ownerPasskey:true,pkce:true,search:true,moneyTool:'brain_money_overview',
        sandboxMoneyTools:'excluded-by-product',claudeAiAddConnector:'NOT TESTED'};
    }
    async function rpc(method,params) {
      const id=++sequence;
      const response=await request('/mcp',{jsonrpc:'2.0',id,method,...(params?{params}:{})},{Authorization:'Bearer '+token});
      need(response.id===id&&!response.error&&response.result,'mcp-rpc');return response.result;
    }
    async function tool(name,args) {const result=await rpc('tools/call',{name,arguments:args});need(!result.isError,'mcp-tool');return result;}
    function payload(result) {
      const text=result.content?.find(c=>c.type==='text')?.text;need(typeof text==='string','mcp-content');return JSON.parse(text);
    }
    // Lookups inside a poll: a tool-level refusal while the index settles is an empty answer, not a failed journey.
    const find=async query=>{const result=await rpc('tools/call',{name:'search',arguments:{query}});return result.isError?{results:[]}:payload(result);};
    const read=async id=>{const result=await rpc('tools/call',{name:'fetch',arguments:{id}});return result.isError?null:payload(result);};
    async function poll(fn,code,minutes) {
      const deadline=now()+minutes*60*1000;
      do {
        let result=null;
        try { result=await fn(); } catch(error) { if(!transient(error))throw error; }
        if(result)return result;await api.sleep(5000);
      } while(now()<deadline);
      fail(typeof code==='function'?code():code);
    }
    // Search is meaning-based and can return unrelated records, so the marker is located by its stored text.
    async function locate(marker) {
      const listed=await find(marker);
      need(Array.isArray(listed.results),'folder-search-shape');
      for(const r of listed.results) {
        if(typeof r.id!=='string'||!r.id.startsWith('documents:'))continue;
        const doc=await read(r.id);
        if(typeof doc?.text==='string'&&doc.text.includes(marker))return {id:r.id,doc};
      }
      return null;
    }
    // A payee that reads as a payment question would hand the question to the money tools instead of the document reader.
    const moneyWording=/\b(?:pay\w*|paid|spen[dt]\w*|ow(?:e|ed|ing)|due|unpaid|refund\w*|tax\w*|i|we|did|has|have|had|is|are|was|were|and|or|but|if|when)\b|["'?!;,]/i;
    let bankDocumentSeen=false;
    async function bankRecord() {
      for(const query of ['bank activity Sandbox','bank activity latest settled transactions']) {
        const listed=await find(query);
        for(const r of listed.results||[]) {
          if(typeof r.id!=='string'||!r.id.startsWith('bank_activity:'))continue;
          bankDocumentSeen=true;
          const doc=await read(r.id);
          // Choose an actual dated transaction row, with exactly one figure, from the indexed bank activity table.
          const rows=(typeof doc?.text==='string'?doc.text:'').split('\n').filter(s=>/^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(s)&&
            [...s.matchAll(/USD\s*(-?[\d,]+\.\d{2})/g)].length===1);
          const row=rows.find(s=>!moneyWording.test(s.split('|')[2]||''))||rows[0];
          if(row)return {id:r.id,row,minor:amount(/USD\s*(-?[\d,]+\.\d{2})/.exec(row)[1])};
        }
      }
      return null;
    }
    async function bank() {
      const before=await request('/api/bank-feed/status');
      need(before.provider==='plaid','bank-provider-not-plaid');
      need(before.environment==='sandbox','bank-not-sandbox');
      need(before.connections?.length===0,'bank-not-fresh-sandbox');
      const link=await request('/api/bank-feed/link-token',{request_id:random()});
      need(typeof link.session_ref==='string','bank-link-session');
      const sandbox=await native('sandbox-public-token');
      need(typeof sandbox.public_token==='string','sandbox-token');
      await request('/api/bank-feed/exchange',{session_ref:link.session_ref,public_token:sandbox.public_token,
        institution_ref:'ins_109508',institution_label:'First Platypus Bank',accounts:[]});
      sandbox.public_token=null;
      // The account list answers 503 until the first background sync has inventoried the new connection.
      const accounts=await poll(async()=>{const a=await request('/api/bank-feed/accounts');return a.accounts?.length?a:null;},'bank-accounts-timeout',10);
      let entities=await request('/api/fin/snapshot',{sections:['entities']});
      need(Array.isArray(entities.entities),'bank-owner-list');
      if(entities.entities.length===0) {
        await request('/api/owner/entities/create',{request_id:random(),entity_slug:'setup-test-owner',legal_name:'Synthetic test owner',kind:'person'});
        entities=await request('/api/fin/snapshot',{sections:['entities']});
      }
      const owners=entities.entities.filter(e=>e.status==='active'&&e.relationship==='owned');
      need(owners.length===1,'bank-owner-ambiguous');
      for(const [index,a] of accounts.accounts.entries()) {
        // The last owner choice is what resumes the held sync. Sandbox prepares its history shortly after the
        // Item exists, so wait before that choice instead of resuming into an empty first page.
        if(index===accounts.accounts.length-1)await api.sleep(90000);
        await request('/api/bank-feed/accounts/assign',{
          request_id:random(),account_ref:a.account_ref,entity_slug:owners[0].entity_slug});
      }
      const observed=await poll(async()=>{const s=await request('/api/bank-feed/status');
        return s.environment==='sandbox'&&s.connections?.length===1&&s.connections.every(c=>c.environment==='sandbox'&&
          c.status==='connected'&&c.health?.state==='healthy'&&c.history?.state==='complete'&&
          Number.isSafeInteger(c.history.transactions_seen)&&c.history.transactions_seen>0&&c.history.partial===false&&
          c.accounts_needing_owner===0&&!c.health.overdue&&!c.health.pending_overdue&&!c.health.needs_sign_in&&
          !c.health.needs_reconnect&&!c.health.last_error_code&&!c.replacement_ref&&c.access_reference_state!=='unreadable'&&
          Number.isFinite(Date.parse(c.health.last_successful_sync_at))&&now()-Date.parse(c.health.last_successful_sync_at)>=0&&
          now()-Date.parse(c.health.last_successful_sync_at)<=48*60*60*1000)?s:null;},'bank-sync-timeout',30);
      return {status:'PASS',environment:'sandbox',accounts:accounts.accounts.length,
        transactions:observed.connections[0].history.transactions_seen,allAssigned:true,syncComplete:true,
        nextRun:observed.connections[0].health.next_due_at,plaidLinkUi:'NOT TESTED'};
    }
    async function run() {
      const receipt={schema:1,kind:'setup-test-owner-journey',mode:'LIVE_TEST',pass:false,
        bank:{status:'NOT TESTED'},daily:{status:'NOT TESTED'},folder:{status:'NOT TESTED'},
        connector:{status:'NOT TESTED',claudeAiAddConnector:'NOT TESTED'},
        moneyAnswer:{status:'NOT TESTED'},documentAnswer:{status:'NOT TESTED'}};
      let stage='connector';
      try {
        receipt.connector=await oauth();stage='bank';receipt.bank=await bank();stage='daily';
        const daily=await native('daily-status');
        if(Array.isArray(daily.sources))for(const source of daily.sources)
          if(source.source==='bank_feed'&&source.owner==='worker-cron')source.nextRun=receipt.bank.nextRun;
        receipt.daily=dailyCheck(daily,now());stage='folder';
        const marker=await native('marker-description');
        need(typeof marker.marker==='string'&&marker.marker.length>0,'marker-description');
        need(!(await locate(marker.marker)),'marker-already-searchable');
        await native('drop-marker');
        await native('daily-run');
        const found=await poll(()=>locate(marker.marker),'folder-search-timeout',25);
        need(found.doc.text.includes('USD 731.29'),'folder-content');
        receipt.folder={status:'PASS',watched:true,droppedAfterSchedule:true,searchable:true,refreshTrigger:'brain-daily-run'};stage='documentAnswer';
        const documentAnswer=await request('/api/rag/think',{q:'What is the invoice amount in '+marker.marker+'?'});
        receipt.documentAnswer=answerCheck(documentAnswer,found.id,73129);stage='moneyAnswer';
        // The bank activity record is written and indexed after the sync, so it is awaited rather than read once.
        const record=await poll(bankRecord,()=>bankDocumentSeen?'bank-transaction-missing':'bank-document-missing',10);
        need(record.minor!==null,'bank-figure-ambiguous');
        // "What ... does the ... record list" is the Worker's record-question form. The earlier wording named a
        // transaction amount without a record verb and was handed to the money tools, which this probe excludes.
        const moneyAnswer=await request('/api/rag/think',{q:'What amount does the bank activity record list for this one Sandbox row: '+record.row+'? Quote this one row only, not a sum.'});
        receipt.moneyAnswer=answerCheck(moneyAnswer,record.id,record.minor,{otherFigures:true});receipt.pass=true;
      } catch(error) {
        receipt[stage]={status:'FAIL',reason:closed.test(error?.message||'')?error.message:('probe-'+slug(lastStep)+'-'+slug(error?.name)).replace(/[0-9]/g,'').replace(/-+/g,'-').slice(0,63),
          ...(stage==='connector'?{claudeAiAddConnector:'NOT TESTED'}:{})};
      } finally {token=null;}
      return receipt;
    }
    return {run,oauth};
  }
  if(typeof module==='object')module.exports={create,answerCheck,dailyCheck,parts};else global.SetupTestOwner={create};
})(globalThis);
