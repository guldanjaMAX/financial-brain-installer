import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { handlePasskeyRecovery } from '../src/lib/passkey-recovery.js';

test('the replacement passkey page identifies the Brain and its actual address', async () => {
  const get = path => {
    const url = new URL(path,'https://brain.invalid');
    return handlePasskeyRecovery({BRAIN_NAME:'<unit>'},new Request(url),url,url.pathname);
  };
  const page = await get('/auth/recovery');
  const html = await page.text();
  assert.match(html,/Create replacement passkey/);
  assert.match(html,/&lt;unit&gt;/);
  assert.doesNotMatch(html,/<unit>/);
  const nonce = html.match(/<style nonce="([\w-]+)">/)?.[1];
  assert.ok(nonce && page.headers.get('Content-Security-Policy').includes("style-src 'nonce-"+nonce+"'"));
  assert.ok(html.includes('id="address">brain.invalid<'));
  const nodes = {status:{},recover:{addEventListener(_,fn){this.click=fn;}}};
  const history = [];
  runInNewContext(await (await get('/auth/recovery/client.js')).text(),{
    URLSearchParams, document:{getElementById:id=>nodes[id]},
    location:{hash:'#ceremony=unit',pathname:'/auth/recovery'},
    history:{replaceState:(_,title,path)=>history.push(path)},
  });
  assert.equal(typeof nodes.recover.click,'function');
  assert.deepEqual(history,['/auth/recovery']);
});
