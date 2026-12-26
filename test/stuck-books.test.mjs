import test from 'node:test';
import assert from 'node:assert/strict';
import { syncQuickBooksOnline } from '../connectors/quickbooks-online.mjs';
const options={realmId:'fixture',accessToken:'fixture',entities:['Invoice'],snapshotAt:'2026-01-01T00:00:00.000Z',now:()=>Date.UTC(2026,0,2)};
const rows={QueryResponse:{Invoice:[{}, {Id:'good',TxnDate:'2025-12-01'}]}};
test('an unidentified accounting record leaves individual records searchable and the snapshot incomplete',async()=>{
  let reads=0;
  const result=await syncQuickBooksOnline({...options,searchRecordsOnly:true,fetchImpl:async()=>{reads++;return Response.json(rows);}});
  assert.equal(reads,1);
  assert.deepEqual(result.documents.map(d=>d.source_id),['invoice:good']);
  assert.equal(result.walk_complete,false);
  assert.equal(result.coverage_incomplete,true);
  assert.equal(result.provider_check_complete,false);
  assert.equal(result.proposed_cursor,null);
  assert.equal(result.outcome.kind,'partial');
  assert.equal(result.warnings[0],"1 record could not be read yet. I'll check again on the next update. The total may change.");
});
test('strict accounting reads and malformed query pages still stop at the evidence boundary',async()=>{
  let reads=0;
  for(const [searchRecordsOnly,data,reason] of [[false,rows,/identity/],[true,{QueryResponse:{Invoice:{}}},/query page/]]) {
    await assert.rejects(syncQuickBooksOnline({...options,searchRecordsOnly,fetchImpl:async()=>{reads++;return Response.json(data);}}),reason);
  }
  assert.equal(reads,2);
});
