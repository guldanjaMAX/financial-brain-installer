// Synthetic values live in memory only. All transport is local.
import assert from 'node:assert/strict';
import {format} from 'node:util';
import {randomToken} from '../src/lib/auth-store.js';
export const now=Date.UTC(2026,11,15,12), origin='https://fixture.invalid';
export function capture(t){
  const lines=[], markers=[];
  const marker=()=>{const s=randomToken();markers.push(s);return s};
  const fault=()=>{const e=new Error(marker());e.stack=marker();throw e};
  t.mock.method(Date,'now',()=>now);
  const network=t.mock.method(globalThis,'fetch',fault);
  for(const name of ['log','warn','info','debug','error','trace','dir','assert','table'])
    t.mock.method(console,name,(...args)=>lines.push(format(...args)));
  const safe=value=>{
    assert.ok(!markers.some(x=>value.includes(x)), 'sensitive marker escaped');
    assert.ok(!/\bat .+\(.+:\d+:\d+\)|\b(?:DOMException|OperationError|DataError|TypeError|Error):|\b(?:stack|privateKey|access_token)\b/i.test(value),'diagnostic detail escaped');
  };
  t.after(()=>{
    safe(lines.join('\n'));
    for(const line of lines){
      if(line.startsWith('crypto_boundary_failure ')){
        assert.ok(/^crypto_boundary_failure \{"boundary":"(registration|sign_in|recovery|support_registration|support_sign_in|installer|router)","reason":"(verification_failed|rsa_key_too_small|counter_regressed|storage_failed|unexpected_failure)"\}$/.test(line),'unreviewed verification log');
      }else if(line.startsWith('worker_secret_access ')){
        assert.ok(/^worker_secret_access \{"version":1,"service":"brain-worker","binding":"[A-Z0-9_]{1,45}","operation":"[a-z_]{1,25}","at":"[0-9TZ:.\-]{24}"\}$/.test(line),'unreviewed access log');
      }else{
        assert.ok(['zoom delivery maintenance: unavailable','vector outbox: scheduled drain failed',
          'public auth state: scheduled TTL cleanup failed','source-family index: scheduled backfill failed',
          'quickbooks oauth intents: scheduled TTL cleanup failed','source-family index: schema unavailable',
          'cloud refresh: unavailable','simplefin maintenance: scheduled pull failed',
          'custom API: scheduled pull failed (INTERNAL_ERROR)'
        ].includes(line),'unexpected console output');
      }
    }
    assert.equal(network.mock.callCount(),0);
  });
  const read=async r=>{
    const body=await r.text();
    safe(body+JSON.stringify([...r.headers]));
    return {status:r.status,body};
  };
  return {lines,markers,marker,fault,safe,read};
}
export function same(actual,expected){
  assert.equal(actual.status,expected.status);
  assert.ok(actual.body===expected.body,'generic body must match byte for byte');
}
