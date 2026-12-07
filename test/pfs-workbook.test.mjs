import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as XLSX from '@e965/xlsx';
import { createProductFixture, seedOwnedEntity } from '../worker/test/product-contract-fixture.mjs';
const day='2026-12-01';
const target=new URL('../operations/pfs-workbook.mjs',import.meta.url);
test('the PFS template has an executable workbook renderer',async()=>{
 assert.ok(existsSync(target),'required XLSX renderer path reached');
 const {runPfsTemplate}=await import(target);assert.equal(typeof runPfsTemplate,'function');
});
async function fixture(t){
 t.mock.timers.enable({apis:['Date'],now:Date.parse(day+'T19:00:00Z')});
 const f=await createProductFixture({env:{BRAIN_TIMEZONE:'America/Phoenix'}});t.after(()=>f.close());
 seedOwnedEntity(f,'owner','Synthetic Owner');seedOwnedEntity(f,'outside','Synthetic Outside');
 for(const [slug,kind,role,amount] of [['bank-a','checking','asset',123456],['bank-b','savings','asset',654321],['mortgage','loan','liability',23456789],['card','card','liability',23456],['outside-bank','checking','asset',99999999]]){
 f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,currency,feed_mode,provenance,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD','manual','owner_stated','confirmed',?)`,slug,slug.startsWith('outside')?'outside':'owner',slug,kind,role,day);
 f.raw(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?, ?,?,'USD','owner_stated','confirmed',?)`,slug,day,amount,day);
 }
 const quote=`Value as of ${day}: USD 4567.89`;
 f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,entity_slug,text_reliable) VALUES ('upload:broker','upload','broker','Synthetic statement',?,?,'owner',1)`,Date.parse(day), 'a'.repeat(64));
 f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source) VALUES ('broker:0','upload:broker',0,?,'upload')`,quote);
 const m=(slug,role)=>({kind:'money',measure:'balance',account_slug:slug,balance_role:role});
 const request={as_of:day,entity_filter:['owner'],bindings:{'PAGE 2!H7':m('bank-a','asset'),'PAGE 2!H8':m('bank-b','asset'),'PAGE 2!V26':{kind:'document',document_id:'upload:broker',quote,amount:'4567.89',as_of:day},'PAGE 3!P7':m('mortgage','liability'),'PAGE 1!O49':m('card','liability')}};
 return {f,request};
}
test('a generic owner uses real balance reads and reopens an XLSX with all four form pages',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 const before=f.seen.sql.length;const r=await runPfsTemplate(f.env,request);
 assert.ok(f.seen.sql.slice(before).some(s=>s.includes('fin_balance_snapshots')),'production balance reader reached');
 assert.ok(f.seen.sql.slice(before).some(s=>s.includes('documents')),'production dated document reader reached');
 const w=XLSX.read(r.xlsx,{type:'buffer',cellStyles:true});
 assert.deepEqual(w.SheetNames.slice(0,4),['PAGE 1','PAGE 2','PAGE 3','PAGE 4']);
 assert.equal(w.Sheets['PAGE 2'].V11.v,7777.77);
 assert.equal(w.Sheets['PAGE 2'].V41.v,4567.89);
 assert.equal(w.Sheets['PAGE 3'].P23.v,234567.89);
 assert.equal(w.Sheets['PAGE 1'].O49.v,234.56);
 assert.equal(w.Sheets['PAGE 1'].G46.v,7777.77);
 assert.ok(!w.Sheets['PAGE 1'].O60?.v,'current net worth stays blank');
 assert.ok(!w.Sheets['PAGE 4'].I43?.v,'income stays blank');
 assert.match(r.markdown,/not yet provided/);assert.match(r.markdown,/STOCKHOLDER'S EQUITY/);
 assert.match(r.markdown,/Entities: owner/,'coverage names the requested exact entity scope');
 assert.match(r.markdown,/Synthetic statement/,'the original document title travels with its figure');
 assert.match(r.markdown,/ending unavailable/,'bank ending is present or explicitly unavailable');
 for(const part of ['As of','Coverage:','Missing or counted twice:','Estimates:','How to check:'])assert.ok(r.markdown.includes(part));
 assert.doesNotMatch(r.markdown,/confidence|\b(?:High|Medium|Low)\b|refused|cannot answer|999,999\.99/i);
 assert.ok(w.Sheets['Evidence'],'sources travel with exported workbook');
 assert.equal(Object.values(w.Sheets['PAGE 1']).filter(c=>c?.f).length,0,'no executable copied formulas');
 f.raw("UPDATE fin_balance_snapshots SET current_minor=123457 WHERE account_slug='bank-a'");
 const fresh=await runPfsTemplate(f.env,request);assert.equal(fresh.cells['PAGE 2!V11'].amount_minor,'777778');
 f.raw("UPDATE fin_balance_snapshots SET current_minor=0 WHERE account_slug='bank-a'");
 const zero=await runPfsTemplate(f.env,request);assert.equal(zero.cells['PAGE 2!H7'].amount_minor,'0','a dated explicit zero is retained');
 assert.equal(XLSX.read(zero.xlsx,{type:'buffer'}).Sheets['PAGE 2'].H7.v,0,'a source-backed zero remains numeric in Excel');
});
test('missing banks and unread scans reach real decisions, retain other balances and never become zero',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 f.raw("DELETE FROM fin_balance_snapshots WHERE account_slug='bank-b'");f.raw("UPDATE documents SET text_reliable=0 WHERE doc_uid='upload:broker'");
 const before=f.seen.sql.length;const r=await runPfsTemplate(f.env,request);
 assert.ok(f.seen.sql.slice(before).some(s=>s.includes('bank-b')),'missing bank decision reached');
 assert.ok(f.seen.sql.slice(before).some(s=>s.includes('documents')),'unread scan decision reached');
 for(const key of ['PAGE 2!H8','PAGE 2!V11','PAGE 2!V41','PAGE 1!G62','PAGE 1!O60','PAGE 4!I43']){
 assert.equal(r.cells[key].amount_minor,null,key);assert.match(r.cells[key].status,/not yet provided/);
 }
 assert.equal(r.cells['PAGE 2!H7'].amount_minor,'123456');
 assert.match(r.cells['PAGE 2!H8'].missing.join(' '),/bank-b/,'the real bank gap survives presentation');
 assert.match(r.cells['PAGE 2!V26'].missing.join(' '),/upload:broker/,'the unread document decision survives presentation');
 const w=XLSX.read(r.xlsx,{type:'buffer'});assert.notEqual(w.Sheets['PAGE 2'].H8?.v,0);assert.ok(!w.Sheets['PAGE 2'].H8?.v);
 assert.equal(r.internal_confidence.percent,0);
});
test('wrong entity, role, stale date and conflicting observations cannot supply a balance',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 for(const source of [{kind:'money',measure:'balance',account_slug:'outside-bank',balance_role:'asset'},{kind:'money',measure:'balance',account_slug:'mortgage',balance_role:'asset'}]){
 request.bindings['PAGE 2!H7']=source;const before=f.seen.sql.length;const r=await runPfsTemplate(f.env,request);
 assert.ok(f.seen.sql.length>before);assert.equal(r.cells['PAGE 2!H7'].amount_minor,null);
 assert.ok(r.cells['PAGE 2!H7'].missing.join(' ').includes(source.account_slug),'the exact source mapping decision was reached');
 }
 request.bindings['PAGE 2!H7']={kind:'money',measure:'balance',account_slug:'bank-a',balance_role:'asset'};
 f.raw("UPDATE fin_balance_snapshots SET as_of_date='2026-11-30' WHERE account_slug='bank-a'");
 assert.equal((await runPfsTemplate(f.env,request)).cells['PAGE 2!H7'].amount_minor,null);
 f.raw("UPDATE fin_balance_snapshots SET as_of_date=? WHERE account_slug='bank-a'",day);
 f.raw(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES ('bank-a',?,1,'USD','derived','confirmed',?)`,day,day);
 assert.equal((await runPfsTemplate(f.env,request)).cells['PAGE 2!H7'].amount_minor,null);
});
test('duplicate balances cannot be counted twice and failure still produces the five answer parts',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 request.bindings['PAGE 2!H8']=structuredClone(request.bindings['PAGE 2!H7']);
 let r=await runPfsTemplate(f.env,request);assert.equal(r.cells['PAGE 2!V11'].amount_minor,null);assert.match(r.cells['PAGE 2!V11'].missing.join(' '),/count evidence twice/,'the nonempty duplicate inputs reached overlap detection');
 f.control.failEverything=true;const before=f.seen.sql.length;r=await runPfsTemplate(f.env,request);
 assert.ok(f.seen.sql.length>before,'failed reads reached');assert.match(r.markdown,/How to check:/);assert.ok(r.xlsx.length>0);
});
test('transaction measures and unsupported currency cannot enter balance-only output',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 request.bindings['PAGE 2!H7'].measure='net_receipts';
 let r=await runPfsTemplate(f.env,request);assert.equal(r.cells['PAGE 2!H7'].amount_minor,null);
 assert.match(r.cells['PAGE 2!H7'].missing.join(' '),/transaction measures/,'measure admission reached');
 request.bindings['PAGE 2!H7'].measure='balance';
 f.raw("UPDATE fin_accounts SET currency='EUR' WHERE account_slug='bank-a'");
 r=await runPfsTemplate(f.env,request);assert.equal(r.cells['PAGE 2!H7'].amount_minor,null);assert.match(r.cells['PAGE 2!H7'].missing.join(' '),/currency/,'currency admission reached');
 request.bindings['PAGE 4!I11']=structuredClone(request.bindings['PAGE 2!V26']);
 r=await runPfsTemplate(f.env,request);assert.equal(r.cells['PAGE 4!I11'].amount_minor,null);assert.match(r.cells['PAGE 4!I11'].missing.join(' '),/income is not yet provided/,'an actual dated document binding reached the income exclusion');
 assert.equal(r.cells['PAGE 2!V26'].amount_minor,'456789','the same readable document remains available in its balance field');
});

test('a correctly typed liability cannot enter a deposit slot',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 request.bindings['PAGE 2!H7']={kind:'money',measure:'balance',account_slug:'mortgage',balance_role:'liability'};
 const r=await runPfsTemplate(f.env,request);assert.equal(r.cells['PAGE 2!H7'].amount_minor,null);
 assert.match(r.cells['PAGE 2!H7'].missing.join(' '),/correct asset or liability role/,'role admission reached');
});

test('local XLSX/Markdown export reopens real report evidence and preserves existing files',async t=>{
 const {mkdtempSync,writeFileSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {spawnSync}=await import('node:child_process');
 const {f}=await fixture(t);
 const recipe={name:'Synthetic PFS balances',owner_wording:'Show my dated bank balance',date_rule:'fixed',fixed_as_of:day,entity_filter:['owner'],output_shape:'table',sections:[{title:'Deposit balances',lines:[{id:'deposit-a',label:'Bank A',currency:'USD',source:{kind:'money',measure:'balance',account_slug:'bank-a',balance_role:'asset'}}]}]};
 const post=async body=>{const r=await f.post('/api/admin/brain/reports',body,{'X-Admin-Key':f.env.ADMIN_KEY});assert.equal(r.status,200);return r.json();};
 assert.equal((await post({action:'save',request_id:'local-export',recipe})).version,1);
 const report=await post({action:'run',name:recipe.name});assert.equal(report.lines[0].amount_minor,'123456');
 const dir=mkdtempSync(join(tmpdir(),'pfs-export-')),input=join(dir,'evidence.json'),xlsx=join(dir,'output.xlsx'),md=join(dir,'output.md');
 writeFileSync(input,JSON.stringify({as_of:day,entity_filter:['owner'],reports:[report],mapping:{'deposit-a':'PAGE 2!H7'}}));
 const args=['scripts/render-pfs.mjs','--input',input,'--xlsx',xlsx,'--markdown',md];
 let result=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
 assert.equal(XLSX.read(readFileSync(xlsx),{type:'buffer'}).Sheets['PAGE 2'].H7.v,1234.56);assert.match(readFileSync(md,'utf8'),/Coverage:/);
 const before=readFileSync(xlsx);
 result=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(result.status,1);assert.match(result.stderr,/PFS_OUTPUT_EXISTS/,'overwrite decision reached');assert.deepEqual(readFileSync(xlsx),before);
});

test('workbook preserves the form grouped column widths and safely wraps section labels',async()=>{
 const {renderPfsEvidence}=await import(target);const r=renderPfsEvidence({as_of:day,entity_filter:['owner']});
 const w=XLSX.read(r.xlsx,{type:'buffer',cellStyles:true});
 assert.equal(w.Sheets['PAGE 2']['!cols'][1].width,4.75,'grouped deposit columns retain the raw form widths');
 const {unzipSync,strFromU8}=await import('fflate');const files=unzipSync(r.xlsx);
 const sheetXml=strFromU8(files['xl/worksheets/sheet2.xml']);
 const styleId=Number(/<c\b[^>]*r="A24"[^>]*s="(\d+)"/.exec(sheetXml)[1]);
 const xfs=strFromU8(files['xl/styles.xml']).match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)[1].match(/<xf\b[^>]*>[\s\S]*?<\/xf>|<xf\b[^>]*\/>/g);
 assert.match(xfs[styleId],/wrapText="1"/,'long form headers wrap inside merged cells');
 const overflowId=Number(/<c\b[^>]*r="A5"[^>]*s="(\d+)"/.exec(sheetXml)[1]);
 assert.doesNotMatch(xfs[overflowId],/wrapText="1"/,'the unmerged heading must overflow across its blank row rather than clip inside one narrow cell');
});

test('every numeric binding is the anchor of its merged form cell',async()=>{
 const {PFS_LAYOUT}=await import(target);
 for(const page of PFS_LAYOUT.pages)for(const key of Object.keys(PFS_LAYOUT.fields).filter(k=>k.startsWith(page.name+'!'))){
  const a=XLSX.utils.decode_cell(key.split('!')[1]);
  for(const range of page.merges.map(XLSX.utils.decode_range))if(a.r>=range.s.r&&a.r<=range.e.r&&a.c>=range.s.c&&a.c<=range.e.c)assert.deepEqual(a,range.s,'numeric binding must remain visible in '+key);
 }
});

test('a subtotal beyond Excel cent precision stays unknown while source balances survive',async t=>{
 const {f,request}=await fixture(t);const {runPfsTemplate}=await import(target);
 f.raw("UPDATE fin_balance_snapshots SET current_minor=600000000000000 WHERE account_slug IN ('bank-a','bank-b')");
 const before=f.seen.sql.length;const r=await runPfsTemplate(f.env,request);
 assert.ok(f.seen.sql.slice(before).some(s=>s.includes('fin_balance_snapshots')),'large balance reads reached');
 assert.equal(r.cells['PAGE 2!H7'].amount_minor,'600000000000000');
 assert.equal(r.cells['PAGE 2!V11'].amount_minor,null,'Excel cannot promise cent precision for a longer subtotal');
 assert.match(r.cells['PAGE 2!V11'].missing.join(' '),/Excel can preserve to the cent/,'the actual sum reached the precision guard');
});
