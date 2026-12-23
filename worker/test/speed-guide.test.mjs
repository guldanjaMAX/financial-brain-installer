import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { moneyGuideFor, moneyInstructionsFor } from '../src/lib/money-query-contract.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';

const local=await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
const url=new URL('https://fixture.invalid/mcp');
const guide=section=>({name:'brain_money_guide',arguments:section?{section}:{}});
async function call(method,params={}) {
  const message={jsonrpc:'2.0',id:1,method,params};
  const reply=await handleMcp({BRAIN_TIMEZONE:'America/Phoenix'},new Request(url,{method:'POST',body:JSON.stringify(message)}),url,
    {grant:{profile:'librarian'}});
  const wire=await reply.text();
  return {value:JSON.parse(wire).result,bytes:Buffer.byteLength(wire)};
}

test('the initialized client can recover every byte of basics with a smaller query guide',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-01-01T02:00:00Z'));
  const init=(await call('initialize')).value.instructions;
  const full=await call('tools/call',guide());
  const short=await call('tools/call',guide('sql'));
  assert.ok(!short.value.isError,'sql section available');
  const content=short.value.content[0].text;
  assert.equal(short.value.structuredContent.guide,content);
  // Basics substitutes one pointer for the worked totals. Verify every
  // omitted query is both in the short guide and in the promised examples.
  const totals=content.slice(content.indexOf('\nTotals: ')+1,content.indexOf('\nOwn transfers:'));
  const queries=totals.split('\n').filter(line=>line.startsWith('SELECT '));
  assert.equal(queries.length,7);
  const examples=(await call('tools/call',guide('examples'))).value.structuredContent.guide;
  assert.ok(examples.includes(totals));
  const compact=content.replace(totals,totals.split('\n').filter(line=>!line.startsWith('SELECT ')).join('\n')+
    '\nSee section "examples" for the SQL for these totals.');
  assert.ok(full.value.structuredContent.guide.endsWith(compact));
  const rules=full.value.structuredContent.guide.slice(0,-compact.length-1);
  assert.ok(rules.includes('ANSWER CONTRACT:')&&rules.includes('Tax prep playbook.'));
  // The payment lookup instructions now separate these two complete blocks.
  const split=rules.indexOf(' Tax prep playbook.');
  const contract=rules.slice(0,split), playbook=rules.slice(split+1);
  assert.ok(split>0 && init.includes(contract) && init.includes(playbook));
  assert.ok(init.indexOf(playbook)>init.indexOf(contract));
  assert.match(init,/section "sql"/);
  assert.match(content,/Today is 2025-12-31 in America\/Phoenix/);
  assert.ok(short.bytes < full.bytes*0.6);
  assert.equal((await call('tools/call',guide('basics'))).bytes,full.bytes);
  assert.equal((await call('tools/call',guide('unknown'))).value.isError,true);
  assert.equal(moneyGuideFor({section:'__proto__'}),null);
  assert.doesNotMatch(moneyInstructionsFor(false),/section "sql"/);
});
test('installed client retains fallback guidance and a fresh calendar',async()=>{
  let wire;
  const {result}=local({PROFILE:'owner-assistant',localAsOf:()=>({time_zone:'UTC'}),
    process:{stdout:{write:line=>{wire=line;}}}},'({handle})');
  await result.handle({jsonrpc:'2.0',id:2,method:'tools/call',params:guide('sql')});
  const reply=JSON.parse(wire).result;
  assert.ok(!reply.isError);
  const text=JSON.parse(reply.content[0].text);
  assert.match(text,/Today is .* in UTC/);
  assert.match(text,/MCP_CREDENTIAL_UNAVAILABLE/);
  assert.match(text,/amount_minor is never negative/);
});
