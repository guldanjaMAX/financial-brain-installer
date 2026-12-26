import test from 'node:test';
import assert from 'node:assert/strict';
import { syncMicrosoftGraph } from '../connectors/microsoft-graph.mjs';
const start=Date.UTC(2026,0,1);
const delta='https://graph.microsoft.com/v1.0/drives/d/root/delta?next';
const file=id=>({id,file:{mimeType:'text/plain'},name:id+'.txt',size:70,
  '@microsoft.graph.downloadUrl':'https://test.sharepoint.com/'+id});
function load({status=404,backoff=false}={}) {
  const calls=[];
  const fetchImpl=async url=>{
    const u=new URL(url);
    calls.push(u.pathname);
    if(u.pathname.endsWith('/delta'))return Response.json({value:u.search==='?next'?[]:[file('bad'),file('good')],'@odata.deltaLink':delta});
    if(u.pathname.endsWith('/items/bad'))return Response.json(file('bad'));
    if(u.pathname==='/bad' && status!==200)return new Response(null,{status,headers:backoff?{'Retry-After':'3600'}:{}});
    return new Response('An example document with a few sentences to test the complete file reading process.');
  };
  return {calls,run:(now,cursor)=>syncMicrosoftGraph({now:()=>now,cursor,accessToken:'fixture',fetchImpl,mailFolderIds:[],
    includePersonalDrive:false,includeCalendar:false,driveIds:['d']})};
}
test('OneDrive continues beyond one broken file and retries it in a later quiet delta',async()=>{
  const a=load();
  const first=await a.run(start);
  assert.ok(a.calls.includes('/bad') && a.calls.includes('/good'));
  assert.deepEqual(first.documents.map(x=>x.source_id),['drive:item:d:good']);
  assert.equal(first.coverage_incomplete,true);
  assert.equal(first.provider_check_complete,false);
  assert.equal(first.cursor_can_advance,true);
  const c=first.proposed_cursor;
  assert.equal(c.drives.d,delta);
  assert.ok(!JSON.stringify(c).includes('sharepoint'));
  const retry=c.drive_retries[0];
  assert.equal(retry.reason,'unreadable_file');
  assert.ok(retry.retry_at>start);
  const b=load(),wait=await b.run(start+1,c);
  assert.equal(b.calls.length,1);
  assert.deepEqual(wait.proposed_cursor.drive_retries,[retry]);
  const again=await b.run(retry.retry_at,wait.proposed_cursor);
  assert.ok(again.proposed_cursor.drive_retries[0].retry_at-retry.retry_at>retry.retry_at-start);
  const done=await load({status:200}).run(again.proposed_cursor.drive_retries[0].retry_at,again.proposed_cursor);
  assert.deepEqual(done.documents.map(x=>x.source_id),['drive:item:d:bad']);
  assert.equal(done.proposed_cursor.drive_retries,undefined);
  assert.equal(done.provider_check_complete,true);
});
test('OneDrive keeps provider-wide holds separate',async()=>{
  for(const status of [401,403,429,503]){
    const f=load({status,backoff:true});
    await assert.rejects(f.run(start));
    assert.equal(f.calls.filter(x=>x==='/bad').length,1);
    assert.ok(!f.calls.includes('/good'));
  }
});
test('file retries accept the same fixed dates and numeric clocks as calendar reads',async()=>{
  for(const now of [start,new Date(start),()=>new Date(start)]) {
    let reads=0;
    const result=await syncMicrosoftGraph({now,accessToken:'fixture',mailFolderIds:[],includePersonalDrive:false,
      includeCalendar:false,driveIds:['d'],fetchImpl:async url=>{
        reads++;
        return new URL(url).pathname.endsWith('/delta')?Response.json({value:[file('bad')],'@odata.deltaLink':delta}):new Response(null,{status:404});
      }});
    assert.ok(reads>=2);
    assert.equal(result.proposed_cursor.drive_retries[0].retry_at,start+900000);
  }
});

test('200 unread files survive a restart, leave room for a fresh file and drain in bounded turns', async () => {
  const failed = Array.from({ length: 200 }, (_, i) => 'missing-' + i);
  let round = 0, reads = 0;
  const fetchImpl = async url => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/delta')) return Response.json({
      value: round === 0 ? [...failed.map(file), file('last')] : round === 2 ? [file('next')] : [],
      '@odata.deltaLink': delta,
    });
    if (pathname.includes('/items/')) return Response.json(file(pathname.split('/').at(-1)));
    if (pathname.startsWith('/missing-')) {
      reads++;
      if (round === 0) return new Response(null, { status: 404 });
    }
    return new Response('A synthetic document with enough text to verify the saved file.');
  };
  let cursor;
  const recovered = new Set();
  for (; round <= 21; round++) {
    const before = reads;
    const result = await syncMicrosoftGraph({ now: round === 1 ? start - 3600000 : start + round * 900000,
      cursor, accessToken: 'fixture', fetchImpl, mailFolderIds: [], includePersonalDrive: false, includeCalendar: false, driveIds: ['d'] });
    cursor = JSON.parse(JSON.stringify(result.proposed_cursor));
    assert.equal(reads - before, round === 0 ? 200 : round === 1 ? 0 : 10);
    assert.equal(result.provider_check_complete, round === 21);
    assert.equal(result.coverage_incomplete, round !== 21);
    assert.equal(cursor.drive_retries?.length ?? 0, 200 - Math.max(0, round - 1) * 10);
    if (round === 0 || round === 2) assert.equal(result.documents[0].source_id, 'drive:item:d:' + (round ? 'next' : 'last'));
    for (const doc of result.documents) {
      assert.ok(!recovered.has(doc.source_id));
      recovered.add(doc.source_id);
    }
  }
  assert.equal(recovered.size, 202);
});
