import test from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createHash} from 'node:crypto';
import worker from '../src/index.js';
import {extractOwnerUpload} from "../src/lib/upload-extract.js";
import {mintSessionCookie} from '../src/lib/sessions.js';
import {capture,now,origin} from './crypto-fixtures.mjs';

async function setup(t,report=null){
  const trace=capture(t),credentialId=trace.marker(),admin=trace.marker();
  const hits={workspace:0,intent:0,admin:0,writes:0,report:0};
  const DB={prepare(sql){
    let params;
    return {
      bind(...values){params=values;return this},
      first(){
        if(sql.includes('FROM qbd_monthly_report_revisions')&&report&&params[0]===report.digest){hits.report++;return report}
        if(sql.includes('session_generation'))return {session_generation:1};
        if(sql.includes('fin_entities'))return {entity_slug:'test',relationship:'owned'};
        if(sql.includes('owner_action_requests'))hits.intent++;
        return null;
      },
      all(){
        if(sql==="SELECT 1")return {results:[],meta:{}};
        if(sql.includes('owner_passkeys'))return {results:[{credential_id:credentialId}]};
        if(sql.includes('sqlite_master')){hits.workspace++;return {results:params.map(name=>({name}))}}
        throw Error('unexpected query');
      },
      run(){hits.writes++;throw Error('unexpected write')}
    };
  },batch(){hits.writes++;throw Error('unexpected batch')}};
  const env={DB,STORAGE:'d1',SESSION_SIGNING_KEY:trace.marker(),OCR_ENABLED:'0',
    get ADMIN_KEY(){hits.admin++;return admin}};
  const Cookie=(await mintSessionCookie(env,1,{credentialId,now})).split(';')[0];
  trace.markers.push(Cookie);
  const post=async(ext,type,extra={})=>{
    const response=await worker.fetch(new Request(origin+'/api/owner/uploads',{method:'POST',
      headers:{Origin:origin,Cookie,'X-Brain-App':'1','Content-Type':'application/json'},
      body:JSON.stringify({request_id:'probe',entity_slug:'test',document_id:'test',file_name:'probe.'+ext,
        media_type:type,envelope:{},...extra})}),env,{});
    const {body,status}=await trace.read(response);
    const h=response.headers;
    assert.equal(h.get('Content-Type'),'application/json');
    assert.equal(h.get('X-Content-Type-Options'),'nosniff');
    assert.match(h.get('Cache-Control'),/private, no-store/);
    assert.ok(!h.has('Content-Disposition')&&!h.has('Content-Security-Policy'));
    return {status,data:JSON.parse(body)};
  };
  const get=path=>worker.fetch(new Request(origin+path,{headers:{Cookie,'X-Brain-App':'1'}}),env,{});
  return {post,hits,trace,get};
}
for(const [ext,type] of [['html','text/html'],['js','application/javascript'],['svg','image/svg+xml'],['php','application/x-httpd-php']]){
  test('owner upload .'+ext+' declared and relabelled as text/plain: 415 JSON nosniff',async t=>{
    const {post,hits}=await setup(t);
    for(const media of [type,'text/plain']){
      const {status,data}=await post(ext,media,{envelope:{content:'<p>synthetic</p>'}});
      assert.equal(status,415);
      assert.equal(data.unsupported_media,true);
      assert.equal(data.media_type,media);
      assert.match(data.reason,media===type?/media type is not accepted/:/extension does not match/);
      assert.ok(data.supported_media_types.includes('text/plain'));
    }
    assert.equal(hits.workspace,2);
    assert.equal(hits.intent+hits.writes,0);
  });
}
test('owner PNG upload: one value-free OCR event per read and separate authorization, before disabled OCR',async t=>{
  const {post,hits,trace}=await setup(t);
  for(let i=1;i<=2;i++){
    const {status,data}=await post('png','image/png',{content_base64:Buffer.from([137,80,78,71,13,10,26,10]).toString('base64')});
    assert.equal(status,409);
    assert.equal(data.code,'owner_upload_ocr_disabled');
    assert.equal(hits.intent,i);
    assert.equal(hits.admin,2*i);
    const events=trace.lines.filter(l=>l.startsWith('worker_secret_access ')).map(l=>JSON.parse(l.slice(21))).filter(e=>e.binding==='ADMIN_KEY');
    for(const e of events){
      assert.equal(e.version,1);
      assert.equal(e.service,'brain-worker');
      assert.deepEqual(Object.keys(e).sort(),['at','binding','operation','service','version']);
      assert.equal(new Date(e.at).toISOString(),e.at);
    }
    assert.deepEqual(events.map(e=>e.operation),Array(i).fill(['ocr','authorization']).flat());
    if(i===1){
      const line='worker_secret_access '+JSON.stringify(events[0]);
      trace.safe(line);
      assert.ok(trace.lines.includes(line));
    }
  }
  assert.equal(hits.writes,0);
});

test('monthly report: authenticated citation escapes markup and download returns original bytes only as attachment',async t=>{
  const markup='<b>sample</b>';
  const bytes=Buffer.from('sample,amount\n'+markup+',123\n');
  const hash=value=>createHash('sha256').update(value).digest('hex');
  const contentHash=hash(bytes);
  const pack_json=JSON.stringify({company:{name:markup},reports:[{kind:'profit',title:markup,
    rows:[{label:markup,values:[{display:'123'}]}],
    originals:[{name:'safe name.csv',bytes:bytes.toString('base64'),contentHash,locations:[[{cell:'A2'}]]}]}]});
  const digest=hash(pack_json);
  const {get,hits}=await setup(t,{pack_json,digest});
  const path='/api/owner/monthly-report/'+digest+'/profit/'+contentHash+'/0';
  const page=await get(path),file=await get(path+'?download=1');
  assert.equal(hits.report,2);
  for(const r of [page,file]){
    assert.equal(r.status,200);
    assert.equal(r.headers.get('X-Content-Type-Options'),'nosniff');
    assert.match(r.headers.get('Cache-Control'),/private, no-store/);
  }
  assert.equal(page.headers.get('Content-Type'),'text/html; charset=utf-8');
  assert.ok(!page.headers.has('Content-Disposition'));
  assert.equal(page.headers.get('Content-Security-Policy'),"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  const text=await page.text();
  assert.ok(!text.includes(markup)&&text.includes('&lt;b&gt;sample&lt;/b&gt;'));
  assert.equal(file.headers.get('Content-Type'),'application/octet-stream');
  assert.equal(file.headers.get('Content-Disposition'),'attachment; filename="safe_name.csv"');
  assert.ok(!file.headers.has('Content-Security-Policy'));
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(bytes));
});

test('document read: a stored text chunk with markup returns as a JSON string',async t=>{
  const {marker,read}=capture(t);
  const id='upload:owner:test:probe',content_hash='a'.repeat(64),content='sample <b>plain</b>';
  let doc=0,chunk=0;
  const env={STORAGE:'d1',ADMIN_KEY:marker(),DB:{prepare(sql){return {bind(){return this},first(){
    if(sql.includes('FROM documents')){doc++;return {doc_uid:id,source:'upload',source_id:'owner:test:probe',
      source_kind:'upload',content_hash,title:'Synthetic text',text_source:'native',text_reliable:1,meta:'{}'}}
    return null;
  },all(){
    if(sql.includes('FROM chunks')){chunk++;return {results:[{chunk_ix:0,content_hash,text:content,total_chunks:1}]}}
    return {results:[]};
  }}}}};
  // The same header now protects the ordinary key-authorized read.
  const r=await worker.fetch(new Request(origin+'/api/admin/brain/document-read',{method:'POST',
    headers:{'X-Admin-Key':env.ADMIN_KEY,'Content-Type':'application/json'},body:JSON.stringify({id})}),env,{});
  assert.equal(doc,1);
  assert.equal(chunk,1);
  assert.equal(r.status,200);
  assert.equal(r.headers.get('Content-Type'),'application/json');
  assert.equal(r.headers.get('X-Content-Type-Options'),'nosniff');
  for(const h of ['Content-Disposition','Content-Security-Policy'])assert.ok(!r.headers.has(h));
  assert.match(r.headers.get('Cache-Control'),/private, no-store/);
  assert.ok(JSON.parse((await read(r)).body).text.includes(content));
});
function pdf(extra='') {
  let raw='%PDF-1.4\n';
  const text='BT /F1 12 Tf 20 40 Td (Fixture) Tj ET\n';
  const offsets=[];
  for(const body of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+text.length+' >>\nstream\n'+text+'endstream']) {
    offsets.push(raw.length);
    raw+=offsets.length+' 0 obj\n'+body+'\nendobj\n';
  }
  const xref=raw.length;
  raw+='xref\n0 6\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('');
  return new TextEncoder().encode(raw+'trailer\n<< /Size 6 /Root 1 0 R '+extra+' >>\nstartxref\n'+xref+'\n%%EOF\n');
}
const parse=extra=>extractOwnerUpload({},{mediaType:'application/pdf',bytes:pdf(extra)});
test('plain PDF still extracts',async()=>assert.match((await parse()).content,/Fixture/));
test('encryption declaration cannot degrade to ordinary text extraction',async()=>{
  await assert.rejects(parse('/Encrypt null'),{code:'unreadable_upload'});
  await assert.rejects(parse('/Encrypt << /Filter /Standard >>'),{code:'unreadable_upload'});
});
// Banks often lock a statement against changes. Such a file has an owner
// password, and still opens for everybody without one.
const md5=(...parts)=>createHash('md5').update(Buffer.concat(parts)).digest();
function rc4(key,data){
  const s=Uint8Array.from({length:256},(_,i)=>i),out=Buffer.from(data);
  for(let i=0,j=0;i<256;i++){j=(j+s[i]+key[i%key.length])&255;[s[i],s[j]]=[s[j],s[i]]}
  for(let k=0,i=0,j=0;k<out.length;k++){i=(i+1)&255;j=(j+s[i])&255;[s[i],s[j]]=[s[j],s[i]];out[k]^=s[(s[i]+s[j])&255]}
  return out;
}
function lockedPdf({user='',aes=false,filter='Standard',lock='6 0 R'}={}){
  const pad=Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a','hex');
  const padded=text=>Buffer.concat([Buffer.from(text),pad]).subarray(0,32);
  const hashed=key=>{for(let i=0;i<50;i++)key=md5(key);return key};
  const sealed=(key,data)=>{for(let i=0;i<20;i++)data=rc4(key.map(byte=>byte^i),data);return data};
  const id=md5(Buffer.from('fixture')),rights=Buffer.alloc(4);
  rights.writeInt32LE(-3904);
  const O=sealed(hashed(md5(padded('fixture-owner'))),padded(user));
  const key=hashed(md5(padded(user),O,rights,id));
  const U=Buffer.concat([sealed(key,md5(pad,id)),Buffer.alloc(16)]);
  let text=Buffer.from('BT /F1 12 Tf 20 40 Td (Fixture statement) Tj ET\n');
  const own=md5(key,Buffer.from([5,0,0,0,0]),Buffer.from(aes?'sAlT':''));
  if(aes){const iv=md5(id),cipher=createCipheriv('aes-128-cbc',own,iv);text=Buffer.concat([iv,cipher.update(text),cipher.final()])}
  else text=rc4(own,text);
  const method=aes?'/V 4 /R 4 /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF':'/V 2 /R 3';
  let raw='%PDF-1.6\n';
  const offsets=[];
  for(const body of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+text.length+' >>\nstream\n'+text.toString('latin1')+'\nendstream',
    `<< /Filter /${filter} ${method} /Length 128 /P -3904 /O <${O.toString('hex')}> /U <${U.toString('hex')}> >>`]) {
    offsets.push(raw.length);
    raw+=offsets.length+' 0 obj\n'+body+'\nendobj\n';
  }
  const xref=raw.length;
  raw+='xref\n0 7\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('');
  raw+=`trailer\n<< /Size 7 /Root 1 0 R /Encrypt ${lock} /ID [<${id.toString('hex')}> <${id.toString('hex')}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(raw,'latin1'));
}
const parseLocked=options=>extractOwnerUpload({},{mediaType:'application/pdf',bytes:lockedPdf(options)});
test('a PDF that opens without a password is still read',async()=>{
  assert.equal((await parseLocked()).content,'Fixture statement');
  assert.equal((await parseLocked({aes:true})).content,'Fixture statement');
});
test('a PDF that needs a password, or whose lock cannot be checked, is refused',async()=>{
  for(const options of [{user:'fixture-user'},{user:'fixture-user',aes:true},{filter:'Other'},{lock:'99 0 R'}])
    await assert.rejects(parseLocked(options),{code:'unreadable_upload',message:'the PDF could not be opened'});
});
test('unreadable Office files return no partial content',async()=>{
  for (const suffix of ['wordprocessingml.document','spreadsheetml.sheet','presentationml.presentation'])
    await assert.rejects(extractOwnerUpload({},{mediaType:'application/vnd.openxmlformats-officedocument.'+suffix,bytes:Uint8Array.of(80,75,3,4)}));
});

test('flagged Office ZIP is refused before XML extraction',async()=>{
  const name=Buffer.from('word/document.xml'), body=Buffer.from('<w:p>Fixture</w:p>');
  const header=Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);
  header.writeUInt32LE(body.length,18);header.writeUInt32LE(body.length,22);
  header.writeUInt16LE(name.length,26);
  const run=()=>extractOwnerUpload({},{mediaType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',bytes:Buffer.concat([header,name,body,Buffer.alloc(24)])});
  assert.equal((await run()).content,'Fixture');
  header.writeUInt16LE(1,6);
  await assert.rejects(run());
});
test('a damaged encryption entry in a Gmail attachment is refused like an upload',async()=>{
  const {extractGmailAttachment}=await import('../src/lib/gmail-attachment-extract.js');
  assert.match((await extractGmailAttachment(pdf(),'a.pdf')).text,/Fixture/);
  for(const entry of ['null','42','(text)','99 0 R','[1 2]'])
    assert.equal((await extractGmailAttachment(pdf('/Encrypt '+entry),'a.pdf')).text,null,entry);
});
