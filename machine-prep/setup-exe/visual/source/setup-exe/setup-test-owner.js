// TEST-only owner-session probe. No admin key, token fabrication or production Plaid.
(function(global) {
  'use strict';
  const fail=code=>{throw Error(code);};
  const need=(yes,code)=>{if(!yes)fail(code);};
  const parts=['figurePeriod','coverage','gaps','estimates','sourceCheck'];
  const visibleConfidence=/\b(?:high|medium|low)\s+confidence\b|\bconfidence\s*[:=(]?\s*(?:high|medium|low|\d)|\b\d+(?:\.\d+)?\s*%\s*confidence\b/i;
  const amount=value=>{
    const m=/^([+-]?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(String(value));
    if(!m)return null;const n=Number(m[2].replace(/,/g,''))*100+Number((m[3]||'').padEnd(2,'0'));
    return Number.isSafeInteger(n)?(m[1]==='-'?-n:n):null;
  };
  const currencyAmount=value=>{
    value=value.replace(/−/g,'-');
    if(/^\(.*\)$/.test(value)) {const n=currencyAmount(value.slice(1,-1));return n!==null&&n>=0?-n:null;}
    const m=/^([+-]?)\s*(?:USD\s*|\$)\s*([+-]?)(.+)$/i.exec(value);
    if(m)return m[1]&&m[2]?null:amount((m[1]||m[2])+m[3]);
    const suffix=/^([+-]?\d[\d,]*(?:\.\d+)?)\s*(?:USD|(?:US\s+)?dollars?)$/i.exec(value);
    return suffix?amount(suffix[1]):null;
  };
  const sameSource=(r,id)=>r&&(r.id===id||r.doc_uid===id||r.source_id===id||
    r.source+':'+r.source_id===id||r.source+':'+r.ref===id);
  const sourceIdFor=r=>r?.id||r?.doc_uid||(r?.source&&r?.ref?r.source+':'+r.ref:null);
  const labels=[/^Coverage:\s*(\S.*)$/i,/^(?:Missing or counted twice|Missing|Gaps):\s*(\S.*)$/i,
    /^Estimates:\s*(\S.*)$/i,/^(?:How to check|Source check):\s*(\S.*)$/i];
  function figuresIn(text) {
    let section='lead',offset=0;const figures=[];
    for(const line of text.split('\n')) {
      const label=labels.findIndex(re=>re.test(line.replace(/\r$/,'')));
      if(label>=0)section=['coverage','gaps','estimates','sourceCheck'][label];
      for(const m of line.matchAll(/\(?[+−-]?[ \t]*(?:(?:USD[ \t]*|\$)[ \t]*[+−-]?\d[\d,]*(?:\.\d+(?:\.\d+)*)?(?:[ \t]*(?:thousand\b|million\b|billion\b|[kmb]\b|e[+-]?\d+))?|\d[\d,]*(?:\.\d+(?:\.\d+)*)?(?:[ \t]*(?:thousand\b|million\b|billion\b|[kmb]\b|e[+-]?\d+))?[ \t]*(?:USD\b|(?:US[ \t]+)?dollars?\b))\)?/gi)) {
        const token=m[0].trim(),index=offset+m.index+m[0].indexOf(token);
        figures.push({index,end:index+token.length,section,minor:currencyAmount(token)});
      }
      offset+=line.length+1;
    }
    return figures;
  }
  // Local TEST diagnostics only. Native receipt fields are closed in SetupTest.cs;
  // never attach this list to a journey receipt without a reviewed native schema.
  function answerFigureReceipt(value) {
    const figures=figuresIn(typeof value==='string'?value:'');
    return {figures:figures.slice(0,128).map(({section,minor})=>({section,minor})),truncated:figures.length>128};
  }
  // Separate TEST sidecar, never a receipt field. Arbitrary retrieved prose
  // and unknown-origin figures are redacted, even in a synthetic journey.
  function answerLeadEvidence(stage,body,id,expected,record={}) {
    const text=typeof body?.answer==='string'?body.answer:'',all=figuresIn(text);
    let quotes=[];
    try {quotes=quotedRecords(text);}catch { /* Unreadable quotes establish no synthetic provenance. */ }
    const records=[{...record,id},...(Array.isArray(record.context)?record.context:[])];
    let affirmative=false;
    if(record.synthetic===true)try{answerCheck(body,id,expected,record);affirmative=true;}catch{ /* A failed answer is still captured, without admitting its prose. */ }
    const safe=all.map(m=>{
      const cited=(Array.isArray(body?.citations)?body.citations:[]);
      const grounded=records.find(r=>r.synthetic===true&&typeof r.text==='string'&&m.minor!==null&&
        (r.onlyMinor===undefined||r.onlyMinor===m.minor)&&quotes.some(q=>
          m.index>=q.from&&m.end<=q.to&&containsQuote(r.text,q.value)&&
          cited.some(c=>c.n===q.n&&sameSource(c,r.id))&&cited.every(c=>c.n!==q.n||sameSource(c,r.id))));
      const plain=affirmative&&m===all[0];
      return {...m,minor:grounded||plain?m.minor:null,origin:grounded?(grounded.id===id?'target':'synthetic-context'):plain?'target':'unverified'};
    });
    const first=text.split(/\r?\n/).find(line=>line.trim())||'';
    const start=text.indexOf(first),end=start+first.length,lead=safe.filter(m=>m.index>=start&&m.end<=end);
    const money=minor=>'USD '+(minor<0?'-':'')+Math.floor(Math.abs(minor)/100)+'.'+String(Math.abs(minor)%100).padStart(2,'0');
    const leadLine=first?'[redacted]'+lead.slice(0,32).map(m=>' '+(m.minor===null?'[redacted figure]':money(m.minor))+' [redacted]').join('')+
      (lead.length>32?' [truncated]':''):'[unavailable]';
    return {schema:1,stage,route:['document','ledger','bank_handoff'].includes(body?.answer_contract?.kind)?body.answer_contract.kind:'unknown',
      leadLine,figures:safe.slice(0,128).map(({section,minor,origin})=>({section,minor,origin})),truncated:safe.length>128||lead.length>32};
  }
  function quotedRecords(text) {
    // Only whole attribution lines emitted by the document finalizer qualify.
    // A true quoted number cannot excuse a false assertion before/after it.
    return [...text.matchAll(/^(?:(?:Likely relevant: )?As of [^\r\n]+, the record "[^\r\n]*"|As of [^\r\n]+, the requested (?:record|row)|An additional retrieved excerpt from the same record|The requested row) says: ("(?:\\.|[^"\\\r\n])*") \[(\d+)\]\.\r?$/gm)]
      .map(m=>{const to=m.index+m[0].lastIndexOf(' [');return {from:to-m[1].length,to,
        n:Number(m[2]),value:JSON.parse(m[1]),date:/^(?:Likely relevant: )?As of (.*?), the (?:record|requested)/.exec(m[0])?.[1]};});
  }
  const flat=value=>String(value).replace(/\s+/g,' ').trim();
  function containsQuote(source,value) {
    const whole=flat(source),part=flat(value),money=figuresIn(whole);
    if(!part)return false;
    for(let start=whole.indexOf(part);start>=0;start=whole.indexOf(part,start+1)) {
      const end=start+part.length;
      // A substring ending inside 123.45 must not become a quote of 12.
      // The same complete-token test protects signs, units and scale words.
      if(money.every(m=>m.end<=start||m.index>=end||m.index>=start&&m.end<=end))return true;
    }
    return false;
  }
  function targetFigureFirst(value,target,expected) {
    const whole=flat(value),span=flat(target),first=figuresIn(whole)[0];
    if(!span||first?.minor!==expected)return false;
    for(let at=whole.indexOf(span);at>=0;at=whole.indexOf(span,at+1))
      if(first.index>=at&&first.end<=at+span.length)return true;
    return false;
  }
  function answerCheck(body,sourceId,expectedMinor,record={}) {
    const text=body?.answer;
    need(typeof text==='string'&&text.length>0&&!body.answer_error,'answer-unavailable');
    need(body.answer_contract?.version===1,'answer-contract');
    // The first part is the lead answer. The remaining four labels are the actual runtime contract.
    const lines=text.split(/\r?\n/),indexes=labels.map(label=>lines.findIndex(line=>label.test(line)));
    need(indexes[0]>0&&lines.slice(0,indexes[0]).join('\n').trim().length>0&&
      labels.every(label=>lines.filter(line=>label.test(line)).length===1)&&
      indexes.every((n,i)=>n>=0&&(i===0||n>indexes[i-1]))&&indexes[2]===indexes[1]+1&&indexes[3]===indexes[2]+1&&
      lines.slice(indexes[3]+1).every(line=>!line.trim()),'answer-parts');
    const coverageLines=lines.slice(indexes[0]+1,indexes[1]);
    if(coverageLines.length)need(coverageLines[0]==='What it read:'&&coverageLines.length>1&&
      coverageLines.slice(1).every(line=>quotedRecords(line).length===1||
        /^(?:Newer retrieved records were not cited in the draft:|Retrieved records that are not provably older, or that name the same subject, were not cited in the draft:)$/.test(line)||
        /^"[^\r\n]*" \([^\r\n]+\) \[\d+\]; its statement is included above\.$/.test(line)),'answer-parts');
    const lead=lines.slice(0,indexes[0]).join('\n'),first=lines.find(line=>line.trim());
    need(!visibleConfidence.test(text)&&!/(?:^|\n)\s*(?:confidence|certainty)\s*[:=]|\(\s*\d+(?:\.\d+)?%\s*\)/i.test(text),'answer-confidence-visible');
    // Owner-session JSON omits the internal assessment, including its display text.
    need(!Object.hasOwn(body,'confidence')&&!Object.hasOwn(body,'confidence_text'),'answer-confidence-field');
    need(!/\b(?:cannot|can't|unable to) answer\b|^The documents do not answer/i.test(text),'answer-refusal');
    const evidence=Array.isArray(body.citations)?body.citations:[];
    need(evidence.some(r=>sameSource(r,sourceId)),'answer-source');
    const cited=(n,id)=>Number.isInteger(n)&&n>0&&evidence.some(r=>r.n===n&&sameSource(r,id))&&
      evidence.every(r=>r.n!==n||sameSource(r,id));
    need(evidence.some(r=>cited(r.n,sourceId)&&lead.includes('['+r.n+']')),'answer-citation');
    // The five-part check requires a non-empty gaps line. When the session
    // includes a document coverage note, verify that the answer discloses it.
    if(body.answer_contract.kind==='document') {
      const note=body.source_coverage_note;
      need(note==null||typeof note==='string'&&note.trim().length>0&&text.includes(note),'answer-missing-evidence');
    }
    const figures=figuresIn(text);
    const records=[{id:sourceId,text:record.text},...(Array.isArray(record.context)?record.context:[])];
    if(record.row!==undefined)need(typeof record.text==='string'&&typeof record.row==='string'&&
      flat(record.row).length>0&&flat(record.text).includes(flat(record.row)),'answer-record');
    if(record.clause!==undefined)need(typeof record.text==='string'&&typeof record.clause==='string'&&
      flat(record.clause).length>0&&flat(record.text).includes(flat(record.clause)),'answer-record');
    const dateFor=c=>{
      const calendar=/^calendar:(?:event_start|all_day_start)$/.test(c.date_source||'');
      const observed=calendar?c.record_observation||{}:c;
      const raw=observed.ts,ts=typeof raw==='number'?new Date(raw).toISOString():raw;
      return (ts?String(ts).slice(0,10)+(observed.date_reliable?'':' (date unverified)'):'date unverified')+
        (c.question_time?'; '+(calendar?'event ':'')+c.question_time:'');
    };
    const grounded=quotedRecords(text).flatMap(q=>records.filter(r=>typeof r.text==='string'&&q.value.length>0&&
      cited(q.n,r.id)&&containsQuote(r.text,q.value)&&
      (q.date===undefined||evidence.some(c=>c.n===q.n&&q.date===dateFor(c)))).map(r=>({...q,id:r.id})));
    need(Number.isSafeInteger(expectedMinor)&&figures.length>0,'answer-figure-absent');
    const firstOffset=text.indexOf(first),firstEnd=firstOffset+first.length;
    // These synthetic one-amount questions admit a complete affirmative claim,
    // or the finalizer's exact target-record quotation. Finding the number in a
    // negation, another field or an invented quote is never enough, even at 100.
    const affirmative=[...text.matchAll(/^(?:(?:The[ \t]+)?(?:(?:recorded|listed)(?:[ \t]+(?:invoice|transaction))?[ \t]+amount|(?:invoice|transaction)[ \t]+amount)(?:[ \t]*:[ \t]*|[ \t]+(?:is|was)[ \t]+|[ \t]+))?([+-]?[ \t]*(?:USD[ \t]*|\$)[ \t]*[+-]?\d[\d,]*(?:\.\d+)?)[ \t]*\.?[ \t]*\[(\d+)\]\.?\r?$/gim)]
      .filter(m=>currencyAmount(m[1])===expectedMinor&&cited(Number(m[2]),sourceId))
      .map(m=>({from:m.index,to:m.index+m[0].length}));
    const targetSpan=record.row??record.clause;
    need(figures.filter(m=>m.section==='lead').length===1&&figures[0].minor===expectedMinor&&
      figures[0].index>=firstOffset&&figures[0].end<=firstEnd,'answer-figure-lead');
    need(affirmative.some(a=>a.from===firstOffset&&a.to<=firstEnd)||grounded.some(q=>q.id===sourceId&&
      q.from>=firstOffset&&q.to<=firstEnd&&figures[0].index>=q.from&&figures[0].end<=q.to&&
      (targetSpan===undefined||targetFigureFirst(q.value,targetSpan,expectedMinor))&&
      (record.row===undefined||flat(q.value)===flat(record.row))&&
      figures.some(m=>m.minor===expectedMinor&&m.index>=q.from&&m.end<=q.to)),'answer-figure-lead');
    // Every other amount needs an exact, independently read, cited quotation.
    // Neither a section label nor a second occurrence of the target is proof.
    for(const m of figures)need(m.minor!==null&&(m.minor===expectedMinor&&affirmative.some(a=>m.index>=a.from&&m.end<=a.to)||
      grounded.some(q=>m.index>=q.from&&m.end<=q.to)),
      'answer-figure-'+(m.section==='sourceCheck'?'source-check':m.section));
    // The gap disclosure and optional document note were checked above.
    return {status:'PASS',fiveParts:true,sources:true,figureChecked:true,missingDisclosed:true};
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
  function create(api,options={}) {
    let sequence=0, token=null, lastStep='start';
    const slug=v=>String(v||'x').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,24)||'x';
    const now=()=>api.Date.now();
    const request=async(path,body,headers={},timeoutMs=120000)=>{
      lastStep=String(path).split('?')[0];
      const response=await api.fetch(path,{method:body===undefined?'GET':'POST',credentials:'same-origin',
        cache:'no-store',redirect:'error',signal:api.AbortSignal.timeout(timeoutMs),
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
    const native=async (action,evidence)=>{
      lastStep='native-'+action;
      const value=await api.native(action,evidence);
      if(value&&typeof value.error==='string')fail(closed.test(value.error)?value.error:'native-failed');
      if(action==='answer-lead-evidence')need(value?.written===true,'answer-evidence-write');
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
    async function oauth(signedIn=false) {
      if(!signedIn)await login();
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
    async function answerRecords(body,id,record) {
      const context=[];
      // Citation metadata contains no source text. Read each distinct context
      // record whose quoted figure needs an exception, using the owner grant.
      for(const q of quotedRecords(typeof body?.answer==='string'?body.answer:'')) {
        if(!figuresIn(q.value).length)continue;
        const r=(Array.isArray(body.citations)?body.citations:[]).find(r=>r.n===q.n),other=sourceIdFor(r);
        if(!other||sameSource(r,id)||context.some(r=>r.id===other))continue;
        need(context.length<32,'answer-context-limit');
        const doc=await read(other);
        if(typeof doc?.text==='string')context.push({id:other,text:doc.text,
          synthetic:other===syntheticInvoiceId||sandboxSource(other),...(other===syntheticInvoiceId?{onlyMinor:73129}:{})});
      }
      return {...record,context};
    }
    async function observedAnswer(kind,question,id,expected,record) {
      let body=null,proof=null,issue=null,records=record;
      try {
        if(kind==='money') {
          need(question,'bank-account-unbound');
          need(expected!==null,'bank-figure-ambiguous');
        }
        body=await request('/api/rag/think',{q:question},kind==='money'?{'X-Brain-Test-Bank-Row':'1'}:{});
        records=await answerRecords(body,id,record);
        proof=answerCheck(body,id,expected,records);
      } catch(error) {issue=error;}
      // Diagnostic I/O must never mask a reached answer-quality failure.
      // Still require an acknowledged write for an otherwise passing stage.
      try {
        const evidence=answerLeadEvidence(kind,body,id,expected,records);
        if(kind==='money') {
          const digest=await api.crypto.subtle.digest('SHA-256',new TextEncoder().encode(id));
          const probe=body?.bank_row_probe;
          const exactBranch=typeof probe?.workerBranch==='string'&&
            /^exact-row-(?:verified|saved-row-mismatch|read-failed|unavailable|future-date|account-unavailable|ambiguous|no-match|posting-ineligible)$/.test(probe.workerBranch);
          const count=probe?.matchingPostingCount;
          evidence.bankRow={
            documentIdHash:Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join(''),
            rowDate:record.date,accountRef:record.accountRef||null,
            matchingPostingCount:exactBranch&&Number.isSafeInteger(count)&&count>=0&&count<=5000?count:null,
            workerBranch:exactBranch?probe.workerBranch:question?evidence.route:'not-requested',
          };
        }
        await native('answer-lead-evidence',evidence);
      }
      catch(error) {if(!issue)issue=error;}
      if(issue)throw issue;
      return proof;
    }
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
    const settledRow=/^\|\s*(\d{4}-\d{2}-\d{2})\s*\|([^|]+)\|\s*USD\s*(-?[\d,]+\.\d{2})\s*\|\s*(?:in|out)\s*\|$/;
    let bankDocumentSeen=false,futureBankRowSeen=false,latestBankDay=null,sandboxAccounts=[],syntheticInvoiceId=null;
    const sandboxRefFor=id=>typeof id==='string'&&sandboxAccounts.find(ref=>id.startsWith('bank_activity:'+ref+':')&&/^\d{4}-\d{2}$/.test(id.slice(('bank_activity:'+ref+':').length)));
    const sandboxSource=id=>Boolean(sandboxRefFor(id));
    function bankQuestion(record) {
      if(!record.accountRef)return null;
      const row=record.row.replace(/USD\s*(-?[\d,]+\.\d{2})/,'[amount to verify]');
      return 'What amount does the bank activity record list for this one Sandbox row for account '+record.accountRef+': '+row+
        '? Quote this one row only, not a sum.';
    }
    async function bankRecord() {
      futureBankRowSeen=false;
      for(const query of ['bank activity Sandbox','bank activity latest settled transactions']) {
        const listed=await find(query);
        for(const r of listed.results||[]) {
          if(typeof r.id!=='string'||!r.id.startsWith('bank_activity:'))continue;
          bankDocumentSeen=true;
          const doc=await read(r.id);
          // The owned-transfer table has different columns and cannot supply an exact settled-row answer.
          const rows=(typeof doc?.text==='string'?doc.text:'').split(/\r?\n/).map(s=>settledRow.exec(s))
            .filter(match=>match&&match[2].trim()&&[...match[0].matchAll(/USD\s*(-?[\d,]+\.\d{2})/g)].length===1);
          const eligible=latestBankDay?rows.filter(match=>match[1]<=latestBankDay):rows;
          if(eligible.length<rows.length)futureBankRowSeen=true;
          const selected=eligible.find(match=>!moneyWording.test(match[2]))||eligible[0];
          if(selected) {
            const [row,date,,minor]=selected;
            const accountRef=sandboxRefFor(r.id);
            return {id:r.id,text:doc.text,row,date,minor:amount(minor),
              accountRef,synthetic:Boolean(accountRef)};
          }
        }
      }
      return null;
    }
    async function moneyAnswer() {
      // Search can surface the document before all of its rows can be verified in the owner's zone.
      const record=await poll(bankRecord,()=>futureBankRowSeen?'bank-transaction-future':
        bankDocumentSeen?'bank-transaction-missing':'bank-document-missing',10);
      return observedAnswer('money',bankQuestion(record),record.id,record.minor,record);
    }
    async function bank() {
      // The bank save can finish before the serving Worker sees the configuration.
      await poll(async()=>{
        const status=await request('/api/bank-feed/status',undefined,{},5000);
        const providerVisible=status.provider!=null;
        if(providerVisible)need(status.provider==='plaid','bank-provider-not-plaid');
        if(providerVisible||status.environment!=null)need(status.environment==='sandbox','bank-not-sandbox');
        if(providerVisible||status.connections!=null)
          need(Array.isArray(status.connections)&&status.connections.length===0,'bank-not-fresh-sandbox');
        return providerVisible&&status.configured===true?status:null;
      },'bank-config-not-visible',1);
      const link=await request('/api/bank-feed/link-token',{request_id:random()});
      need(typeof link.session_ref==='string','bank-link-session');
      const sandbox=await native('sandbox-public-token');
      need(typeof sandbox.public_token==='string','sandbox-token');
      await request('/api/bank-feed/exchange',{session_ref:link.session_ref,public_token:sandbox.public_token,
        institution_ref:'ins_109508',institution_label:'First Platypus Bank',accounts:[]});
      sandbox.public_token=null;
      // The account list answers 503 until the first background sync has inventoried the new connection.
      const accounts=await poll(async()=>{const a=await request('/api/bank-feed/accounts');return a.accounts?.length?a:null;},'bank-accounts-timeout',10);
      sandboxAccounts=accounts.accounts.map(a=>a.account_ref).filter(ref=>typeof ref==='string'&&/^acct_[a-f0-9]{32}$/.test(ref));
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
      if(typeof observed.latest_bank_activity_day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(observed.latest_bank_activity_day))
        latestBankDay=observed.latest_bank_activity_day;
      return {status:'PASS',environment:'sandbox',accounts:accounts.accounts.length,
        transactions:observed.connections[0].history.transactions_seen,allAssigned:true,syncComplete:true,
        nextRun:observed.connections[0].health.next_due_at,plaidLinkUi:'NOT TESTED'};
    }
    // Opt-in TEST diagnostics. Dependencies describe evidence, never a permission to
    // manufacture a pass. The legacy sequence below is untouched when this is off.
    async function runKeepGoing() {
      const skipped=step=>({status:'SKIPPED',reason:'needs-'+step});
      const failed=error=>({status:'FAIL',reason:closed.test(error?.message||'')?error.message:
        ('probe-'+slug(lastStep)+'-'+slug(error?.name)).replace(/[0-9]/g,'').replace(/-+/g,'-').slice(0,63)});
      const receipt={schema:1,kind:'setup-test-owner-journey',mode:'LIVE_TEST',keepGoing:true,pass:false,
        firstAnswer:options.firstAnswerMatched===true&&!options.firstFailure?{status:'PASS'}:{status:'FAIL',reason:'first-answer-unmatched'},
        bankSave:options.bankSaved===true?{status:'PASS'}:{status:'FAIL',reason:'bank-save-failed'},
        bank:skipped('native'),daily:skipped('native'),folder:skipped('native'),
        connector:{...skipped('native'),claudeAiAddConnector:'NOT TESTED'},
        moneyAnswer:skipped('native'),documentAnswer:skipped('native')};
      let guard=false,signedIn=false,found=null,marker=null;
      const guarded=new Set(['owner-principal','oauth-state','mcp-unauthenticated',
        'bank-provider-not-plaid','bank-not-sandbox','bank-not-fresh-sandbox']);
      const checkpoint=()=>{
        receipt.pass=['firstAnswer','bankSave','bank','daily','folder','connector','moneyAnswer','documentAnswer'].every(key=>receipt[key].status==='PASS');
        if(typeof api.checkpoint==='function')api.checkpoint(receipt);
      };
      const attempt=async(name,fn)=>{
        receipt[name]={status:'FAIL',reason:'stage-incomplete',...(name==='connector'?{claudeAiAddConnector:'NOT TESTED'}:{})};
        checkpoint();
        try {receipt[name]=await fn();}
        catch(error){receipt[name]=failed(error);if(guarded.has(error?.message))guard=true;}
        if(name==='connector')receipt[name].claudeAiAddConnector='NOT TESTED';
        checkpoint();
      };
      try {
        // Owner authentication and connector quality are distinct. A failed money
        // tool must not hide an otherwise authorized bank or folder check.
        await attempt('connector',async()=>{await login();signedIn=true;return oauth(true);});
        if(signedIn&&!guard&&options.bankSaved===true)await attempt('bank',bank);
        else receipt.bank=skipped(guard||!signedIn?'connector':'bank-save');
        // Local schedule readback is independent of first answer, bank and MCP.
        await attempt('daily',async()=>{
          const daily=await native('daily-status');
          if(Array.isArray(daily.sources))for(const source of daily.sources)
            if(source.source==='bank_feed'&&source.owner==='worker-cron'&&receipt.bank.status==='PASS')source.nextRun=receipt.bank.nextRun;
          return dailyCheck(daily,now());
        });
        if(guard||!token)receipt.folder=skipped('connector');
        else if(receipt.daily.status!=='PASS')receipt.folder=skipped('daily');
        else await attempt('folder',async()=>{
          marker=await native('marker-description');
          need(typeof marker.marker==='string'&&marker.marker.length>0,'marker-description');
          need(!(await locate(marker.marker)),'marker-already-searchable');
          await native('drop-marker');await native('daily-run');
          found=await poll(()=>locate(marker.marker),'folder-search-timeout',25);
          need(found.doc.text.includes('USD 731.29'),'folder-content');syntheticInvoiceId=found.id;
          return {status:'PASS',watched:true,droppedAfterSchedule:true,searchable:true,refreshTrigger:'brain-daily-run'};
        });
        if(receipt.folder.status==='PASS')await attempt('documentAnswer',()=>observedAnswer('document',
          'What is the invoice amount in '+marker.marker+'?',found.id,73129,
          {text:found.doc.text,clause:'Invoice amount: USD 731.29.',synthetic:true,onlyMinor:73129}));
        else receipt.documentAnswer=skipped('folder');
        if(guard||!token)receipt.moneyAnswer=skipped('connector');
        else if(receipt.bank.status==='PASS')await attempt('moneyAnswer',moneyAnswer);
        else receipt.moneyAnswer=skipped('bank');
        checkpoint();
        return receipt;
      } finally {token=null;}
    }
    async function run() {
      if(options.keepGoing===true)return runKeepGoing();
      const receipt={schema:1,kind:'setup-test-owner-journey',mode:'LIVE_TEST',pass:false,
        bank:{status:'NOT TESTED'},daily:{status:'NOT TESTED'},folder:{status:'NOT TESTED'},
        connector:{status:'NOT TESTED',claudeAiAddConnector:'NOT TESTED'},
        moneyAnswer:{status:'NOT TESTED'},documentAnswer:{status:'NOT TESTED'}};
      let stage='connector';
      const failed=(stage,error)=>({status:'FAIL',reason:closed.test(error?.message||'')?error.message:('probe-'+slug(lastStep)+'-'+slug(error?.name)).replace(/[0-9]/g,'').replace(/-+/g,'-').slice(0,63),
        ...(stage==='connector'?{claudeAiAddConnector:'NOT TESTED'}:{})});
      const answerStage=async(name,fn)=>{try{receipt[name]=await fn();}catch(error){receipt[name]=failed(name,error);}};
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
        syntheticInvoiceId=found.id;
        receipt.folder={status:'PASS',watched:true,droppedAfterSchedule:true,searchable:true,refreshTrigger:'brain-daily-run'};stage='documentAnswer';
        await answerStage('documentAnswer',async()=>{
          const record={text:found.doc.text,clause:'Invoice amount: USD 731.29.',synthetic:true,onlyMinor:73129};
          return observedAnswer('document','What is the invoice amount in '+marker.marker+'?',found.id,73129,record);
        });stage='moneyAnswer';
        await answerStage('moneyAnswer',moneyAnswer);
        receipt.pass=receipt.documentAnswer.status==='PASS'&&receipt.moneyAnswer.status==='PASS';
      } catch(error) {
        receipt[stage]=failed(stage,error);
      } finally {token=null;}
      return receipt;
    }
    return {run,oauth};
  }
  if(typeof module==='object')module.exports={create,answerCheck,answerFigureReceipt,answerLeadEvidence,dailyCheck,parts};else global.SetupTestOwner={create};
})(globalThis);
