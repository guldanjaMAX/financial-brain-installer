import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installerPasskeyPage } from '../src/lib/installer-passkey-page.js';

for (const withTitle of [true, false]) test('one verified message after the last sign-out ' +
  (withTitle ? 'with the Setup heading and estimate' : 'on the plain page'), async () => {
  const html = await installerPasskeyPage().text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1];
  const node = (textContent = '') => ({ textContent, dataset:{}, hidden:false, addEventListener(_, fn) { this.click = fn; } });
  const button = node('Create my passkey'), status = node(), help = node('Device approval');
  const elements = { address:node(), status, continue:button, help };
  if (withTitle) Object.assign(elements, { 'page-title':node('Sign-in verified'), estimate:node('About 1 minute') });
  const bytes = new Uint8Array([1, 2]).buffer;
  let signouts = 0;
  vm.runInNewContext(script, {
    Uint8Array, URLSearchParams, atob, btoa, setTimeout, clearTimeout, AbortController, AbortSignal,
    document:{ getElementById:id => elements[id], querySelectorAll:() => Object.values(elements) },
    location:{ hash:'#attempt=' + 'a'.repeat(24) + '&enroll=installer_' + 'b'.repeat(32),
      pathname:'/installer/passkey', hostname:'test.invalid' },
    history:{ replaceState() {} }, window:{ isSecureContext:true, PublicKeyCredential() {} }, addEventListener() {},
    navigator:{ credentials:{
      create:async () => ({ response:{ clientDataJSON:bytes, attestationObject:bytes } }),
      get:async () => ({ id:'test', response:{ clientDataJSON:bytes, authenticatorData:bytes, signature:bytes } }),
    } },
    fetch:async route => {
      if (route === '/api/app/signout') { signouts++; return Response.json({ signed_out:true }); }
      if (route.endsWith('/options')) return Response.json({ challenge:'AQI', rp_id:'test.invalid' });
      return Response.json(route.includes('register') ? { enrolled:true, credential_id:'AQI' } : { signed_in:true });
    },
  });
  await button.click();
  assert.equal(button.textContent, 'Test sign-in');
  if (withTitle) assert.equal(elements.estimate.hidden, false);
  await button.click();
  assert.equal(signouts, 3);
  assert.equal(button.hidden, true);
  const visible = Object.values(elements).filter(el => !el.hidden).map(el => el.textContent).join(' ');
  assert.equal(visible.match(/Sign-in verified/g)?.length, 1);
  assert.match(status.textContent, /Return to Setup to continue\.$/);
  assert.doesNotMatch(visible, /About 1 minute/);
  assert.equal(help.hidden, false);
});
