import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const [pipe, scenario] = process.argv.slice(2);
for await (const _ of process.stdin) {} // Wait for the broker to register this child.
for (const name of ['FB_TEST_MODE', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'])
  assert.ok(process.env[name] === undefined);
const accountId = 'a'.repeat(32);
const pin = '554606bdffe1e5d590ad6b21269a34449ca172e2db38c4797a90a4ed5f45bcd6';
// Substitute the fixture digest in the test loader only. The shipped module
// has no pin override and must reject the same fixture in the runtime-pin case.
const hooks = registerHooks({load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/operations/installer-session.mjs')) return loaded;
  const source = String(loaded.source);
  assert.equal(source.split(pin).length, 2);
  return scenario === 'runtime-pin' ? loaded : {...loaded,
    source: source.replace(pin, createHash('sha256').update(accountId).digest('hex'))};
}});
const runtime = name => pathToFileURL(join(process.env.OWNER_SESSION_PACKAGE, name));
const product = await import(runtime('brain.mjs'));
const {installerDigest} = await import(runtime('operations/installer-session.mjs'));
hooks.deregister();
const control = {pipe, providerPipe: 'unused', run: '1'.repeat(32), build: 'owner-fixture', catalog: '2'.repeat(64)};
const session = product.createNumberedInstallerSession(control);
const choices = {revision: 1, schema: 2, slug: 'fixture', displayName: 'Fixture', folderSelection: {mode:'skip'}, ocr:false};
const choicesDigest = installerDigest({schema:2,build:control.build,revision:1,choices,folderIdentity:null});
const kit = {control, choices, choicesDigest, folderIdentity:null, arguments:[], costRevision:'3'.repeat(64), scopeDigest:'4'.repeat(64)};
const flags = {'cloudflare-callback':true,'cloudflare-account':'create','no-connect':true,name:'Fixture',slug:'fixture'};
const folder = mkdtempSync(join(tmpdir(), 'owner-session-'));
const manifest = join(folder, 'fixture.json');
const record = join(folder, 'CREATE-STARTED.json');
const path = '/client/v4/accounts/' + accountId;
let calls = 0, actions = 0, oauth = 0;
globalThis.fetch = async (url, init) => {
  calls++;
  assert.equal(url.origin, 'https://api.cloudflare.com');
  assert.ok(calls === 1 ? url.pathname === path : url.pathname.startsWith(path));
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.headers.Authorization === 'Bearer ' + '!'.repeat(20));
  if (scenario === 'provider-error') throw Error(init.headers.Authorization);
  const id = scenario === 'wrong-read' ? 'b'.repeat(32) : accountId;
  const result = url.pathname === path ? {id,name:'Fixture'} :
    url.pathname.endsWith('/workers/subdomain') ? {subdomain:'example'} : [];
  return Response.json({success:true,errors:[],result});
};
try {
  await session.ready();
  const run = () => product.runNumberedKitSetup({manifest,session,kit,flags}, {
    setupInteractive: (target, options) => product.cmdSetupInteractive(target, {
      ...options, localPreflight: async ({tokenPath}) => { assert.equal(tokenPath,true); return []; },
      withOAuthSession: async () => { oauth++; throw Error('browser'); },
      cmdSetup: async (_, setup) => {
        actions++;
        assert.equal(product.cloudflareTokenAvailable(), true);
        assert.equal(product.cloudflareAccessUsesBrowserProfile(), false);
        assert.equal(setup.cloudflareAuthProfile, null);
        assert.equal((await setup.listCloudflareAccounts())[0].id, accountId);
        assert.equal(JSON.parse(readFileSync(record)).identity.accountId, accountId);
        assert.ok(!readFileSync(record,'utf8').includes('!'.repeat(20)));
        for (const outside of ['/accounts', '/accounts/' + 'b'.repeat(32) + '/workers/scripts',
          '/accounts/' + accountId + '/../other/workers/scripts']) {
          await assert.rejects(product.cloudflareApiRequest(outside), {code:'INSTALLER_ACCOUNT_MISMATCH'});
        }
        return 'created';
      },
    }),
  });
  if (scenario === 'allow') {
    assert.equal(await run(), 'created');
    assert.equal(actions, 1);
    assert.ok(calls >= 6);
  } else {
    await assert.rejects(run(), {message:'INSTALLER_UNSCOPED_APPROVAL'});
    assert.equal(calls, scenario === 'runtime-pin' ? 0 : 1);
    assert.equal(actions, 0);
    assert.equal(existsSync(record), false);
  }
  assert.equal(oauth, 0);
  assert.equal(product.cloudflareTokenAvailable(), false);
  await session.returnToKit();
} finally {
  session.close();
  rmSync(folder, {recursive:true,force:true});
}
