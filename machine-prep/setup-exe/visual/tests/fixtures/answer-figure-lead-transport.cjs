'use strict';
// Entirely synthetic transport, adapted from the existing continuation fixture.
const {createHash,webcrypto}=require('node:crypto');
const owner=require('../../source/setup-exe/setup-test-owner.js');
const next='2026-12-04T09:00:00.000Z',now=Date.parse('2026-12-03T13:00:00.000Z');
function daily(){return {installed:true,enabled:true,verified:true,nextRun:next,folderWatched:true,sources:[{source:'local_folder',owner:'daily-task',connected:true,scheduled:true,nextRun:next}]};}
function cited(amount){return {answer:'Recorded amount USD '+amount+' [1].\nCoverage: Synthetic records.\nMissing or counted twice: Original verification.\nEstimates: None.\nHow to check: Open source [1].',answer_contract:{version:1,kind:'document'},confidence:{percent:70,missing:['Original verification.']},citations:[{source:'documents',ref:'fixture',n:1}]};}
function transport(options={}) {
  const calls=[],native=[],credentials=[],authHeaders=[],answers=new Map();let dropped=false,assigned=0,clock=now;
  const respond=(value,status=200)=>({ok:status>=200&&status<300,status,json:async()=>value});
  const text=value=>({content:[{type:'text',text:JSON.stringify(value)}]});
  const api={Date:{now:()=>clock},AbortSignal,TextEncoder,URL,URLSearchParams,btoa,atob,
    crypto:webcrypto,location:{origin:'https://test.example.invalid'},sleep:async ms=>{clock+=ms;},
    navigator:{credentials:{async get(input){credentials.push(input);return {id:'virtual-test-credential',
      response:{authenticatorData:new Uint8Array([1]),clientDataJSON:new Uint8Array([2]),signature:new Uint8Array([3])}};}}},
    async native(action,evidence){native.push(action);if(action==='answer-lead-evidence'){options.evidence?.push(evidence);return {written:options.write!==false};}if(action==='sandbox-public-token')return {public_token:'public-sandbox-synthetic'};
      if(action==='answer-assessment'){
        const answer=answers.get(evidence.question);
        if(!answer||createHash('sha256').update(owner.answerIdentity(answer)).digest('base64url')!==evidence.digest)return {assessed:false};
        const {privateAssessment}=await import('../../source/setup-exe/setup-test-observe.mjs');
        return privateAssessment(answer);
      }
      if(action==='daily-status')return daily();if(action==='marker-description')return {marker:'synthetic-journey-marker',title:'Setup journey invoice'};
      if(action==='drop-marker'){dropped=true;return {dropped:true};}if(action==='daily-run')return {ran:true};throw Error('unknown-native');},
    async fetch(raw,init) {
      const url=new URL(raw,api.location.origin),body=init.body?JSON.parse(init.body):null;
      calls.push({path:url.pathname,query:url.searchParams,body,init});
      if(url.pathname==='/auth/login/options')return respond({challenge:btoa('synthetic-challenge'),rp_id:'test.example.invalid'});
      if(url.pathname==='/auth/login/verify')return respond({signed_in:true});
      if(url.pathname==='/api/app/me')return respond({signed_in:true,principal:{kind:options.grant?'grant':'owner',grant_id:options.grant?'grant':null}});
      if(url.pathname==='/oauth/register')return respond({client_id:'synthetic-client'});
      if(url.pathname==='/oauth/authorize/decision')return respond({redirect:api.location.origin+'/app?code=synthetic-code&state='+
        (options.badState?'wrong':url.searchParams.get('state'))});
      if(url.pathname==='/oauth/token')return respond({token_type:'Bearer',scope:'librarian',access_token:'synthetic-oauth-token'});
      if(url.pathname==='/mcp') {
        const authorized=init.headers.Authorization==='Bearer synthetic-oauth-token';authHeaders.push(authorized);
        if(!authorized)return respond({},options.acceptUnauth?200:401);
        let result;
        if(body.method==='tools/list')result={tools:['search','fetch','brain_money_overview'].map(name=>({name,inputSchema:{type:'object'}}))};
        else if(body.params.name==='brain_money_overview')result=text(options.moneyUnavailable?{accounts:null,months:null,today:null}:
          {accounts:[],limitations:[],months:[],today:'2026-12-03'});
        else if(body.params.name==='search') {
          const query=body.params.arguments.query;
          result=text({results:query==='synthetic-journey-marker'?(dropped?[{id:'documents:fixture',title:'journey-invoice.md'}]:[]):
            query==='bank activity Sandbox'?[{id:'bank_activity:synthetic-account:2026-12'}]:[]});
        } else if(body.params.name==='fetch')result=text({text:body.params.arguments.id==='documents:fixture'?
          'synthetic-journey-marker Invoice amount: USD 731.29.':'| 2026-12-01 | Synthetic transaction | USD 42.19 | out |'});
        return respond({jsonrpc:'2.0',id:body.id,result});
      }
      if(url.pathname==='/api/bank-feed/status')return respond({provider:'plaid',configured:true,environment:options.production?'production':'sandbox',
        connections:assigned?[{environment:'sandbox',status:'connected',health:{state:'healthy',next_due_at:next,
          last_successful_sync_at:'2026-12-03T12:00:00Z'},
          history:{state:'complete',transactions_seen:3,partial:options.bankPartial===true},accounts_needing_owner:0}]:[]});
      if(url.pathname==='/api/bank-feed/link-token')return respond({session_ref:'synthetic-link'});
      if(url.pathname==='/api/bank-feed/exchange')return respond({connected:true});
      if(url.pathname==='/api/bank-feed/accounts')return respond({accounts:[{account_ref:'synthetic-account'}]});
      if(url.pathname==='/api/fin/snapshot')return respond({entities:[{entity_slug:'synthetic-owner',kind:'person',status:'active',relationship:'owned'}]});
      if(url.pathname==='/api/bank-feed/accounts/assign'){assigned++;return respond({changed:true});}
      if(url.pathname==='/api/rag/think') {
        const money=body.q.includes('this one Sandbox row'),b=cited(money?'42.19':'731.29');
        if(money)b.citations=[{source:'bank_activity',ref:'synthetic-account:2026-12',n:1}];
        if(options.wrong)b.answer='As of 2026-12-03, the record \"Other record\" says: \"USD 91.13\" [9].\n'+b.answer;
        answers.set(body.q,b);
        const {confidence,...publicAnswer}=b;
        return respond(publicAnswer);
      }
      throw Error('unknown-path');
    }};
  return {api,calls,native,credentials,authHeaders};
}
module.exports={transport};
