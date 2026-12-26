import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { handleBankFeed, encryptAccessReference } from '../src/lib/bank-feed.js';

const NOW = '2026-11-14T12:00:00.000Z';
const randomKey = () => 'v2.' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
async function fixture() {
  const f = await createProductFixture({env:{BANK_FEED_ENABLED:'true',BANK_FEED_PROVIDER:'plaid',BANK_FEED_ENV:'sandbox',BANK_FEED_TENANT:'primary',INGEST_VERSION:'fixture-build',BANK_FEED_CLIENT_ID:crypto.randomUUID(),BANK_FEED_SECRET:crypto.randomUUID(),BANK_FEED_WRAPPING_KEY_V2:randomKey()}});
  const sealed = await encryptAccessReference(f.env, crypto.randomUUID());
  const healthy = await encryptAccessReference(f.env, crypto.randomUUID());
  f.env.BANK_FEED_WRAPPING_KEY_V2 = randomKey();
  const readable = await encryptAccessReference(f.env, crypto.randomUUID());
  for (const [id, value] of [['old', sealed], ['healthy', readable]]) f.raw(`INSERT INTO bank_feed_items
    (tenant_id,item_ref,institution_ref,institution_label,access_ciphertext,access_iv,key_version,environment,status,status_detail,connected_at,last_synced_at,cursor)
    VALUES ('primary',?,'institution-fixture','Fixture bank',?,?,2,'sandbox','error','Needs attention','2026-09-01T00:00:00Z','2026-10-28T00:00:00Z','old-cursor')`,id,value.ciphertext,value.iv);
  f.raw("UPDATE bank_feed_items SET institution_ref='institution-healthy',status='connected',status_detail=NULL WHERE item_ref='healthy'");
  return {...f, sealed, healthy};
}
async function route(f, path, body, {operator=false, parsedUrl=true}={}) {
  const headers = operator ? {'X-Admin-Key':f.env.ADMIN_KEY} : await f.ownerHeaders();
  const request = new Request('https://brain.invalid'+path,{method:body===undefined?'GET':'POST',headers:{...headers,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const url = new URL(request.url);
  return handleBankFeed(f.env,request,parsedUrl ? url : null,url.pathname,{bankFeedNow:NOW,bankFeedFetchImpl:f.fetchImpl});
}
async function seeded() {
  const f=await fixture();seedOwnedEntity(f,'owned','Fixture business');
  f.raw(`INSERT INTO fin_accounts (tenant_id,account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,feed_mode,external_ref,source_feed,provenance,basis_state,recorded_at)
    VALUES ('primary','checking','owned','Fixture bank','Fixture checking','checking','asset','1234','USD','live','old-account','bank-feed:old','feed','confirmed',?)`,NOW);
  const {plaidPublicAccountRef}=await import('../src/lib/plaid-account-entities.js');
  const ref=await plaidPublicAccountRef('primary','old','old-account');
  f.raw(`INSERT INTO plaid_account_entity_assignments (tenant_id,item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('primary','old','old-account',?,'owned',?,?,?,?)`,ref,NOW,NOW,NOW,NOW);
  f.raw(`INSERT INTO fin_account_coverage (tenant_id,account_slug,coverage_status,covered_from,covered_to,basis_note,computed_at,provenance,source_feed,basis_state,recorded_at)
    VALUES ('primary','checking','complete','2024-10-01','2026-10-27','Statement compared',?,'feed','bank-feed:old','confirmed',?)`,NOW,NOW);
  for(const [id,date,amount] of [['older','2024-10-01',10000],['prior','2026-09-15',20000],['overlap','2026-10-27',30000]]) f.raw(`INSERT INTO fin_transactions
    (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,pending,external_id,provenance,source_feed,basis_state,recorded_at)
    VALUES ('primary',?,'checking',?,?,'outflow','USD','Fixture purchase','Fixture Store',0,?,'feed','bank-feed:old','confirmed',?)`,'plaid:'+id,date,amount,id,NOW);
  f.providerCalls=[];
  f.events=[event('changed-overlap','2026-10-27','300.00'),event('gap','2026-10-28','400.00'),event('november','2026-11-01','500.00')];
  f.inventory=[{account_id:'new-account',name:'Fixture checking',mask:'1234',type:'depository',subtype:'checking',balances:{iso_currency_code:'USD',current:'50.00',available:'45.00'}}];
  f.fetchImpl=async(url,init)=>{
    const path=new URL(url).pathname,body=JSON.parse(init.body);f.providerCalls.push({path,cursor:body.cursor});
    let data;
    if(path==='/link/token/create') data={link_token:crypto.randomUUID(),expiration:'2026-11-14T13:00:00.000Z'};
    if(path==='/item/public_token/exchange') data={item_id:f.currentItem || 'new',access_token:crypto.randomUUID()};
    if(path==='/item/get') data={item:{item_id:f.currentItem || 'new',institution_id:f.wrongInstitution?'wrong-institution':'institution-fixture',error:null}};
    if(path==='/accounts/get') data={accounts:f.inventory};
    if(path==='/transactions/sync') {
      if(f.failFetch) throw Error('fixture interrupted');
      data={added:f.events,modified:f.modified || [],removed:f.removed || [],next_cursor:'new-cursor-'+(f.providerCalls.filter(c=>c.path===path).length),has_more:false,transactions_update_status:'HISTORICAL_UPDATE_COMPLETE',...f.syncPage};
    }
    assert.ok(data,'injected provider decision reached');
    return Response.json(data);
  };
  return f;
}
// Ordinary sync stores the merchant name as the description. A supplies
// merchant with its provider category is a purchase the 0.4.28 type
// certificate can support independently, so High controls do not depend on
// raw bank text that ordinary sync never stores.
const event=(id,date,amount,extra={})=>({transaction_id:id,account_id:'new-account',amount,iso_currency_code:'USD',date,pending:false,name:'Fixture purchase',merchant_name:'Fixture Supplies',personal_finance_category:{primary:'GENERAL_MERCHANDISE',detailed:'GENERAL_MERCHANDISE_OFFICE_SUPPLIES'},...extra});
const mapping=[{account_slug:'checking',provider_id:'new-account',confirm:true}];
async function jsonRoute(f,action,body) {
  const response=await route(f,'/api/bank-feed/replacement/'+action,body);
  const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
}
async function start(f,itemRef='old') {
  const preview=await jsonRoute(f,'preview',{item_ref:itemRef});
  const approved=await jsonRoute(f,'approve',{item_ref:itemRef,approve:preview.plan_hash,expires_at:preview.expires_at,confirm_unrecoverable:true});
  const op=approved.operation_ref;
  await jsonRoute(f,'link',{operation_ref:op});
  await jsonRoute(f,'complete',{operation_ref:op,public_token:crypto.randomUUID()});
  return op;
}

export {NOW, randomKey, fixture, route, seeded, event, mapping, jsonRoute, start};
