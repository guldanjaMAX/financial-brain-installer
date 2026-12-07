import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';

test('default connector preserves release protocol and origin handling before pilot activation', async t => {
  const now=Date.parse('2026-11-29T18:00:00Z');
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',()=>assert.fail('network forbidden'));
  const f=await createProductFixture();t.after(()=>f.close());
  const token=randomBytes(32).toString('base64url');
  f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
    VALUES (?,'fixture-release-client','librarian',1,?,?)`,createHash('sha256').update(token).digest('hex'),now,now+60000);
  const send=async(headers={})=>{
    const start=f.seen.sql.length;
    const response=await f.post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'brain_money_guide',arguments:{}}},
      {Authorization:'Bearer '+token,...headers});
    const body=await response.json();
    return {response,body,reads:f.seen.sql.slice(start)};
  };
  const control=await send();
  assert.equal(control.response.status,200);
  assert.ok(control.body.result.content[0].text.length>0,'real guide returned as a positive control');
  assert.ok(control.reads.some(sql=>/oauth_tokens/.test(sql)),'real authorization decision reached');
  for(const headers of [{'MCP-Protocol-Version':'2024-11-05'}, {Origin:'https://fixture-client.invalid'}]) {
    const result=await send(headers);
    assert.equal(result.response.status,200,'existing default reader must remain available');
    assert.notEqual(result.body.result?.isError,true);
    assert.ok(result.body.result?.content?.[0]?.text.length>0);
    assert.ok(result.reads.some(sql=>/oauth_tokens/.test(sql)),'the default request reached authorization');
  }
});
