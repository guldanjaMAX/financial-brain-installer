import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { GOOGLE_PAGE_JS } from '../src/lib/google-cloud-page.js';
import { MICROSOFT_PAGE_JS } from '../src/lib/microsoft-cloud-page.js';

for (const [provider, script, first, second, label] of [
  ['Google',GOOGLE_PAGE_JS,'gmail','drive','Gmail'],
  ['Microsoft',MICROSOFT_PAGE_JS,'outlook','outlook-calendar','Outlook'],
]) test(provider+' refresh needs an unchanged list and an explicit click', async () => {
  const nodes = Object.fromEntries(['status','connect','enable','check','disconnect'].map(id =>
    [id,{ addEventListener(event, fn) { this[event] = fn; } }]));
  const document = {getElementById:id => nodes[id]};
  const sessionStorage = {getItem:() => '1', removeItem() {}};
  const calls = [];
  let kinds = [first];
  const fetch = async (path, options) => {
    calls.push(options.method);
    return Response.json({connected:true,enrollment:{state:'prepared', enrolled:false,
      sources:kinds.map(kind=>({kind,enrolled:false}))}});
  };
  const ui = runInNewContext(script,{document,fetch,sessionStorage,window:{sessionStorage},URL});
  await ui.ready;
  assert.deepEqual(calls,['GET']);
  assert.ok(nodes.status.textContent.includes(label));
  assert.equal(nodes.enable.hidden,false);
  kinds = [first,second];
  await nodes.enable.click();
  assert.deepEqual(calls,['GET','GET']);
  await nodes.enable.click();
  assert.deepEqual(calls,['GET','GET','GET','POST','GET']);
  for (const invalid of [[],[first,first],['unrecognized']]) {
    kinds = invalid;
    await nodes.check.click();
    assert.equal(calls.at(-1),'GET');
    assert.equal(nodes.enable.hidden,true);
  }
  assert.equal(calls.length,8);
});
