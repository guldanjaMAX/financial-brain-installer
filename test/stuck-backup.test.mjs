import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {cmdIngestIphoneBackup} from '../brain.mjs';
import {loadBackupHistory} from '../connectors/iphone-backup.mjs';

test('a failed backup conversation preserves the later page and cannot prove a complete range',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const calls=[],receipts=[];
  const dir=mkdtempSync(join(tmpdir(),'backup-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const openDb=async()=>({close(){},db:{prepare:sql=>({all:(since,n)=>{
    if(sql.includes('sqlite_master'))return ['message','handle','chat','chat_message_join','chat_handle_join'].map(name=>({name}));
    if(sql.includes('pragma_table_info'))return ['guid','text','attributedBody','date','is_from_me','handle_id'].map(name=>({name}));
    return [1,2,3].filter(i=>i>since).slice(0,n).map(rowid=>({rowid,guid:'event'+rowid,text:'Sample',date_raw:750000000+rowid*86400,
      chat_guids:'[]',handle_identifier:'fixture',handle_service:'SMS'}));
  }})}});
  const iphoneBackup={resolveBackupDirectory:()=>({directory:'unused'}),locateSmsDatabase:async()=>({path:'unused',backup:{directory:'unused'}}),
    loadBackupHistory:args=>loadBackupHistory({...args,openDb,pageSize:1})};
  const r=await cmdIngestIphoneBackup({brain:{domain:'fixture.invalid'}},join(dir,'fixture'),{},{
    iphoneBackup,resolveAdminKey:()=> 'fixture',resolveBaseUrl:()=> 'https://fixture.invalid',
    postSourceReceipt:async(_,key,receipt)=>{receipts.push(receipt);},
    requestIngestBatch:async({docs})=>{
      calls.push(docs.length);
      return {res:{ok:true},raw:JSON.stringify({results:docs.map(d=>({source_id:d.source_id,status:calls.length===1?'failed':'created'}))})};
    }});
  assert.deepEqual(calls,[1,1,1]);
  assert.equal(r.documents_sent,2);
  const ledger=readFileSync(join(dir,'.brain-ingest-iphone-backup.backup-retries'),'utf8');
  assert.ok(!ledger.includes('event1') && !ledger.includes('Sample'));
  const [retry]=Object.values(JSON.parse(ledger).items);
  assert.equal(retry.reason,'delivery_failed');
  assert.ok(retry.retry_at>Date.now());
  assert.equal(r.outcome.kind,'partial');
  assert.equal(receipts.at(-1).status,'error');
  assert.equal(receipts.at(-1).docs_failed,1);
  assert.equal(receipts.at(-1).complete_sweep,false);
  assert.equal(receipts.at(-1).confirmed_range,undefined);
});
