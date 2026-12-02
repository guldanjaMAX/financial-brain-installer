import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { inspect } from 'node:util';
import { readKey, saveKey } from '../source/setup-exe/anthropic-key-runner.mjs';
const fake = 'sk-ant-TESTONLY-' + 'x'.repeat(40);
test('stdin is bounded, exact, validated and never normalized', async () => {
  assert.equal(await readKey(Readable.from([fake.slice(0, 15), fake.slice(15)])), fake);
  for (const input of [fake+'\n', fake+' ', 'wrong', 'sk-ant-', 'x'.repeat(2049)])
    await assert.rejects(readKey(Readable.from([input])));
});
test('real adapter gives the product one in-memory holder; argv and receipt stay clean', async () => {
  let reached = 0, holder;
  const product = { withManifestCloudflareControl: async (manifest, action, settings) => {
    assert.equal(manifest, '/fixture/manifest.json'); assert.equal(settings.interactive,false); return action();
  }, cmdConnectAnthropic: async (manifest, flags, settings) => {
    reached++; holder = settings;
    assert.equal(manifest, '/fixture/manifest.json'); assert.equal(flags.json,true); assert.equal(holder.anthropicKeyText, fake);
    assert.ok(!JSON.stringify(process.argv).includes(fake));
    assert.ok(!inspect(process.env).includes(fake));
    return {status:'configured', rolled_back:false, answer_model:'claude-opus-5-5', gate_model:'claude-sonnet-5-5',
      worker_check:{answer:{model:'claude-opus-5-5',status:'ok'},check:{model:'claude-sonnet-5-5',status:'ok'}},guide_refresh:{outcome:'verified'}};
  }};
  const receipt = await saveKey(product, '/fixture/manifest.json', fake);
  assert.equal(reached, 1); assert.equal(holder.anthropicKeyText, undefined);
  assert.equal(receipt.verified, true); assert.ok(!inspect(receipt).includes(fake));
});
test('every adapter failure is projected to a fixed reason, never provider text', async () => {
  for (const [code, reason] of [['anthropic_key_not_accepted','invalid'],['anthropic_account_needs_credit','unavailable'],['anthropic_check_failed','offline'],[fake,'unverified']]) {
    let reached = 0;
    const result = await saveKey({withManifestCloudflareControl: async (_manifest, action) => action(), cmdConnectAnthropic: async () => {
      reached++; throw Object.assign(Error(fake), {payload:{error_code:code},code:fake});
    }}, '/fixture/manifest.json', fake);
    assert.equal(reached,1); assert.equal(result.reason,reason); assert.ok(!inspect(result).includes(fake));
  }
});

test('actual stdin child suppresses import/provider stdout and stderr and emits only a fixed receipt', async () => {
  const {mkdtempSync, writeFileSync, rmSync} = await import('node:fs');
  const {dirname, join} = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const {spawnSync} = await import('node:child_process');
  const root = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)),'.masked-key-fixture-'));
  try {
    const product = join(root,'fake-product.mjs');
    writeFileSync(product, `
      import assert from 'node:assert/strict';
      const fake='sk-ant-TESTONLY-'+'x'.repeat(40);
      console.log(fake); process.stderr.write(fake);
      export async function withManifestCloudflareControl(manifest,action,settings) {
        assert.equal(manifest,'fixture-manifest'); assert.equal(settings.interactive,false); return action();
      }
      export async function cmdConnectAnthropic(manifest,flags,options) {
        assert.equal(options.anthropicKeyText,fake); assert.equal(flags.json,true);
        assert.ok(!JSON.stringify(process.argv).includes(fake)); assert.ok(!JSON.stringify(process.env).includes(fake));
        console.warn(fake); process.stdout.write(fake);
        return {status:'configured',rolled_back:false,answer_model:'claude-opus-5-5',gate_model:'claude-sonnet-5-5',
          worker_check:{answer:{model:'claude-opus-5-5',status:'ok'},check:{model:'claude-sonnet-5-5',status:'ok'}},guide_refresh:{outcome:'verified'}};
      }
    `);
    const result = spawnSync(process.execPath,[fileURLToPath(new URL('../source/setup-exe/anthropic-key-runner.mjs',import.meta.url)),product,'fixture-manifest'],{
      input:fake, encoding:'utf8', timeout:5000,
      env:{PATH:process.env.PATH,HOME:root,USERPROFILE:root,BRAIN_NO_WRANGLER_LOGIN:'1'},
    });
    assert.equal(result.status,0); assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),{status:'configured',verified:true,connectionRefreshRequired:true});
    assert.ok(![result.stdout,result.stderr].join('').includes(fake));
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('a stored key with a pending check returns only a cleanup signal and never claims verification', async () => {
  let reached = 0;
  const result = await saveKey({withManifestCloudflareControl:async (_m, action) => action(),cmdConnectAnthropic:async () => {
    reached++; return {rolled_back:false,key_written:true,answer_model:'claude-opus-5-5',gate_model:'claude-sonnet-5-5',
      worker_check:{answer:{model:'claude-opus-5-5',status:'busy'},check:{model:'claude-sonnet-5-5',status:'ok'}},guide_refresh:{outcome:'verified'}};
  }},'/fixture/manifest.json',fake);
  assert.equal(reached,1); assert.equal(result.verified,false); assert.equal(result.keyStored,true);
  assert.ok(!inspect(result).includes(fake));
});
