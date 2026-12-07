import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,start} from './fixtures/drive-history.mjs';
import {createLocalDriveHistoryReader,runDriveHistorySlice} from '../operations/drive-history-load-run.mjs';
test('managed Drive uses the released PC extractor after lease acquisition with bounded provider reads',async t=>{
 const f=await fixture(t);await start(f);let tokenReads=0;
 const read=createLocalDriveHistoryReader({manifest:{},now:f.clock,readToken:async()=>{
 tokenReads++;assert.ok(f.row().lease_id,'the managed claim precedes token access');
 return {access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000};
 }});
 await runDriveHistorySlice({client:f.client,read,now:f.clock,transport:f.transport});
 assert.ok(tokenReads>0);
 await import('../connectors/google-drive.mjs');
 assert.equal((await f.client.historyProgress('drive')).loaded,1);
 assert.equal(f.calls.filter(x=>x.path==='/drive/v3/files/f1').length,3,'metadata, PC media extraction and post-extraction metadata all reached');
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive'").n,1);
});
