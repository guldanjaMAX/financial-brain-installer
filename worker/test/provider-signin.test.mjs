import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { freshnessReport } from '../src/lib/store-d1.js';
import { enrollRefreshSource, runRefreshSource } from '../src/lib/refresh-runner.js';
import { GOOGLE_PAGE_JS } from '../src/lib/google-cloud-page.js';
import { Script } from 'node:vm';
import { buildHelpEvidence, validHelpEvidence } from '../../help-evidence.mjs';

globalThis.fetch = () => assert.fail('unexpected network');
const START = Date.parse('2026-12-05T12:00:00.000Z');

for (const [kind, provider, code] of [['gmail', 'google', 'invalid_grant'], ['microsoft', 'microsoft', 'AADSTS65001']]) {
  test(`${provider}: two real receipt attempts raise a closed sign-in state and a success clears it`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: START });
    const f = await createProductFixture(); t.after(() => f.close());
    const send = async (id, status = 'error', authCode = code) => {
      const response = await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/source-receipt', {
        method: 'POST', headers: { 'X-Admin-Key': f.env.ADMIN_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'fixture', kind, status, run_id: id, lane: 'incremental',
          started_at: new Date(START).toISOString(), completed_at: new Date().toISOString(),
          walk_complete: status === 'ready', provider_check_complete: status === 'ready',
          files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
          ...(status === 'error' ? { issue_code: 'AUTH_EXPIRED', provider_auth_code: authCode } : {}) }),
      }), f.env, {});
      assert.equal(response.status, 200, await response.text());
    };
    const source = async () => (await freshnessReport(f.env, { now: Date.now() })).sources.find(s => s.name === 'fixture');
    await send('first');
    assert.equal(f.sqlite.prepare('SELECT count(*) n FROM sync_runs').get().n, 1, 'the real decision path recorded an attempt');
    assert.notEqual((await source()).state, 'needs_you');
    t.mock.timers.tick(1000); await send('second');
    const lapse = await source();
    assert.equal(lapse.state, 'needs_you');
    assert.match(lapse.reason, new RegExp(`Needs you: sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again`));
    assert.deepEqual(lapse.sign_in, { provider, code, category: 'sign_in_required',
      last_attempt_at: new Date().toISOString(), last_success_at: null });
    assert.equal(lapse.reconnect_url, provider === 'google' ? '/app?view=access&google=manage' : '/app?view=access&provider=microsoft');
    const owner = await f.ownerHeaders();
    const page = await f.worker.fetch(new Request('https://brain.invalid/app?view=sources', { headers: { Cookie:owner.Cookie } }),f.env,{});
    const html = await page.text();
    assert.match(html,/Needs you: sign in to/);
    assert.equal((html.match(new RegExp(`>Sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again<`,'g')) || []).length,1);
    const anonymous = await f.worker.fetch(new Request('https://brain.invalid/app?view=sources'),f.env,{});
    assert.doesNotMatch(await anonymous.text(),/Needs you: sign in/);
    const recovery = await f.worker.fetch(new Request('https://brain.invalid'+lapse.reconnect_url,{ headers:{ Cookie:owner.Cookie } }),f.env,{});
    assert.equal(recovery.status,200,'the single owner link resolves to a recovery page');
    const help = buildHelpEvidence({sources:[lapse]},Date.now());
    assert.ok(validHelpEvidence(help));
    assert.ok(help.includes(`provider: ${provider}; code: ${code}; category: sign_in_required; last_attempt_at:`));
    assert.doesNotMatch(help,/fixture/,'help contains no source identifier');
    await send('second');
    assert.equal(f.sqlite.prepare('SELECT count(*) n FROM sync_runs').get().n, 2, 'receipt replay is the same attempt');
    const health = await (await f.worker.fetch(new Request('https://brain.invalid/health'), f.env, {})).json();
    assert.ok(health.provider_sign_ins.some(s => s.provider === provider && s.code === code));
    assert.ok(health.provider_sign_ins.every(s => Object.keys(s).sort().join(',') === 'category,code,last_attempt_at,last_success_at,provider'));
    t.mock.timers.tick(1000); await send('success', 'ready');
    assert.notEqual((await source()).state, 'needs_you');
    assert.equal((await source()).sign_in.last_success_at, new Date().toISOString());
  });
}

test('cloud refresh retains the same closed auth cause across two claimed attempts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const f = await createProductFixture({ env: { CLOUD_GOOGLE_ENABLED: '1' } }); t.after(() => f.close());
  f.sqlite.function('unixepoch', { varargs: true }, () => Date.now() / 1000);
  f.sqlite.prepare("INSERT INTO sources(name,kind,status,created_at) VALUES('fixture','gmail','pending',?)").run(new Date().toISOString());
  await enrollRefreshSource(f.env, { source: 'fixture', kind: 'gmail', binding: 'synthetic', cursorFormat: 'synthetic',
    bridgeVersion: 'synthetic', cursor: '0', mode: 'cloud' });
  let calls = 0;
  const adapter = { binding: 'synthetic', cursorFormat: 'synthetic', bridgeVersion: 'synthetic',
    async next() { calls++; throw Object.assign(new Error('synthetic'), { providerAuthCode: 'invalid_grant' }); } };
  for (let n = 0; n < 2; n++) {
    await runRefreshSource(f.env, 'fixture', 'cloud', adapter, { now: () => 0 });
    t.mock.timers.tick(10_000);
  }
  assert.equal(calls, 2, 'both source leases reached the adapter');
  assert.equal((await freshnessReport(f.env)).sources[0].state, 'needs_you');
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM sync_runs").get().n, 0, 'auth evidence cannot invent coverage receipts');
});

test('receipt retries, ordinary HTTP errors, transient interruptions and late completions cannot manufacture two failures',async t=>{
  t.mock.timers.enable({apis:['Date'],now:START});
  const f=await createProductFixture();t.after(()=>f.close());
  let completed=0;
  const send=async(id,{code,status='error',offset=completed*1000,source='fixture'}={})=>{
    const response=await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/source-receipt',{
      method:'POST',headers:{'X-Admin-Key':f.env.ADMIN_KEY,'Content-Type':'application/json'},body:JSON.stringify({
        source,kind:'gmail',status,run_id:id,lane:'incremental',started_at:new Date(START+offset).toISOString(),
        completed_at:new Date(START+offset).toISOString(),issue_code:'AUTH_EXPIRED',
        ...(code===undefined?{}:{provider_auth_code:code})})}),f.env,{});
    completed++;return response;
  };
  const row=async()=> (await freshnessReport(f.env,{now:START+100000})).sources.find(s=>s.name==='fixture');
  assert.equal((await send('first',{code:'invalid_grant'})).status,200);
  assert.equal((await send('first',{code:'invalid_grant'})).status,200);
  assert.equal(f.sqlite.prepare('SELECT count(*) n FROM provider_signin_attempts').get().n,1,'idempotent decision point reached');
  assert.notEqual((await row()).state,'needs_you');
  assert.equal((await send('network')).status,200);
  assert.equal((await send('auth_after_network',{code:'invalid_grant'})).status,200);
  assert.notEqual((await row()).state,'needs_you','a non-auth attempt breaks the consecutive streak');
  assert.equal((await send('auth_second',{code:'invalid_grant'})).status,200);
  assert.equal((await row()).state,'needs_you');
  assert.equal((await send('new_success',{status:'ready',offset:50000})).status,200);
  assert.equal((await send('late_failure',{code:'invalid_grant',offset:10000})).status,200);
  assert.notEqual((await row()).state,'needs_you','a late older run cannot replace the successful reconnect');
  const before=f.sqlite.prepare('SELECT count(*) n FROM provider_signin_attempts').get().n;
  for(const code of ['http_401','http_403','private@example.invalid','AADSTS65001']) {
    assert.equal((await send('invalid_'+completed,{code})).status,400);
  }
  assert.equal(f.sqlite.prepare('SELECT count(*) n FROM provider_signin_attempts').get().n,before,'invalid codes reached admission and wrote no evidence');
});

test('a stalled cloud page request is bounded below ten seconds and releases its controls',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const nodes=Object.fromEntries(['status','connect','enable','check','disconnect','signin-link'].map(id=>[id,{hidden:true,textContent:'',addEventListener(){}}]));
  let calls=0;
  const ui=new Script(GOOGLE_PAGE_JS).runInNewContext({URL,document:{getElementById:id=>nodes[id]},
    window:{setTimeout,clearTimeout,AbortController,sessionStorage:{getItem:()=>null}},fetch:()=>{calls++;return new Promise(()=>{});}});
  assert.equal(calls,1,'the real request was reached');
  t.mock.timers.tick(8000);await ui.ready;
  assert.equal(nodes.connect.disabled,false);
  assert.match(nodes.status.textContent,/Try again/);
});

test('the real Google page leaves a usable link when automatic navigation fails', async () => {
  const nodes = Object.fromEntries(['status','connect','enable','check','disconnect','signin-link'].map(id =>
    [id, { textContent: '', hidden: true, addEventListener() {} }]));
  const href = 'https://accounts.google.com/o/oauth2/v2/auth?state=synthetic';
  let starts = 0;
  const ui = new Script(GOOGLE_PAGE_JS).runInNewContext({ URL, document: { getElementById: id => nodes[id] },
    window: { sessionStorage: { getItem: () => null, setItem() {} }, location: { assign() { throw Error('synthetic'); } } },
    fetch: async path => { if (path.endsWith('/start')) starts++;
      return Response.json(path.endsWith('/start') ? { authorization_url: href } : { connected: false }); } });
  await ui.ready; await ui.start();
  assert.equal(starts, 1, 'the real consent start was reached');
  assert.equal(nodes['signin-link'].hidden, false);
  assert.equal(nodes['signin-link'].href, href);
});
