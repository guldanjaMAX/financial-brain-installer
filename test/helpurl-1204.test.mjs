import { CURRENT_VERSION } from './helpers/package-version.mjs';
import { helpWireVersion } from '../worker/src/lib/version.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildHelpEvidence, collectLocalHelpEvidence, validHelpEvidence } from '../help-evidence.mjs';
import { recordHelpCheckup, runReadOnlyHelpCheckup, runSupportSend } from '../support-send.mjs';
import { cliTestEnvironment } from './helpers/cli-test-environment.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const checkup = () => ({ productVersion: CURRENT_VERSION, completed: true, checks: [{name:'Node',status:'ok'}],
  sources: [{name:'private-source',kind:'gmail',documents:12,state:'broken',reason_code:'AUTH_EXPIRED',
    last_good_run_at:'2026-12-03T12:00:00Z'}], diagnostics:{brain_host:'fixture.invalid'} });
function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'helpurl-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  return {temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'win32',write:()=>{},readJournal:()=>'',
    fetch:()=>assert.fail('preparation must not send')};
}
const prepare=deps=>runSupportSend({prepare:true,reply_to:'owner@example.invalid'},deps);

test('help note retains public base URL, source records, last good run, saved category and daily membership',()=>{
  const c=collectLocalHelpEvidence({manifest:{brain:{domain:'fixture.invalid'}},checkup:checkup(),now:NOW,
    daily:{enabled:true,runnable:true,sourceNames:['private-source'],next_run_at:'2026-12-05T12:00:00Z'}});
  const text=buildHelpEvidence(c,NOW);
  assert.match(text,/Source 1 gmail: broken \(AUTH_EXPIRED\); last good run: 2026-12-03T12:00:00Z; held: 12/);
  assert.match(text,/Brain base URL: https:\/\/fixture.invalid/);
  assert.match(text,/Daily schedule: on; next run: 2026-12-05T12:00:00Z/);
  assert.match(text,/Daily sources: source 1 gmail/);
  assert.equal(validHelpEvidence(text),true);
  assert.doesNotMatch(text,/private-source/);
});

test('resolved workers.dev address survives local collection when manifest has no domain',()=>{
  const c=collectLocalHelpEvidence({checkup:{...checkup(),diagnostics:{brain_host:'fixture.example.workers.dev'}},now:NOW});
  const text=buildHelpEvidence(c,NOW);
  assert.match(text,/Brain base URL: https:\/\/fixture.example.workers.dev/);
  assert.equal(validHelpEvidence(text),true);
});

test('preparation runs one checkup before freezing a missing receipt; approval never reruns it',async t=>{
  const deps=fixture(t);let checks=0;
  deps.runCheckup=async()=>{checks++;recordHelpCheckup(checkup(),deps);};
  const note=await prepare(deps);
  assert.equal(checks,1,'missing-receipt decision reached checkup');
  assert.equal(note.status,'prepared');
  assert.match(note.review,/Source 1 gmail: broken \(AUTH_EXPIRED\)/);
  assert.doesNotMatch(note.review,/checkup result is unavailable/);
  deps.runCheckup=()=>assert.fail('approved bytes must not recollect');
  deps.fetch=async(_url,init)=>{assert.equal(init.body,JSON.stringify(note.payload));return Response.json({ok:true,reference_id:note.payload.reference_id});};
  assert.equal((await runSupportSend({approvedPreview:note.path,expectSha:note.sha256},deps)).status,'sent');
});

for(const mode of ['expired','invalid','missing'])test(`a ${mode} receipt triggers a new read-only checkup`,async t=>{
  const deps=fixture(t);let reads=0,checks=0;
  deps.readCheckup=()=>{reads++;if(reads===1){if(mode==='missing')return;throw Object.assign(new Error('private content'),{code:mode==='expired'?'CHECKUP_EXPIRED':'INVALID_DATA'});}
    return {summary:'The checkup passed. Help is still requested.',diagnostics:buildHelpEvidence(checkup(),NOW)};};
  deps.runCheckup=async()=>{checks++;};
  const note=await prepare(deps);
  assert.equal(checks,1);assert.equal(reads,2);assert.equal(note.status,'prepared');
  assert.match(note.review,/Brain base URL: https:\/\/fixture.invalid/);
  assert.doesNotMatch(note.review,/private content|checkup result is unavailable/);
});

test('a recent receipt is reused without another checkup',async t=>{
  const deps=fixture(t);recordHelpCheckup(checkup(),deps);
  let reads=0;
  deps.runCheckup=()=>assert.fail('recent checkup must be reused');
  deps.readJournal=()=>{reads++;return '';};
  const note=await prepare(deps);
  assert.equal(reads,1);assert.equal(note.status,'prepared');
  assert.match(note.review,/Brain base URL: https:\/\/fixture.invalid/);
});

for(const [code,why] of [['CHECKUP_TIMEOUT','exceeded 60 seconds'],['CHECKUP_MANIFEST_MISSING','no installed manifest was found'],['CHECKUP_FAILED','could not start or finish'],['CHECKUP_NO_RESULT','did not save a usable result']])
 test(`failed fallback explains ${code} without exposing raw errors`,async t=>{
  const deps=fixture(t);let checks=0;
  deps.runCheckup=async()=>{checks++;throw Object.assign(new Error('private contents and secret'),{code});};
  const note=await prepare(deps);
  assert.equal(checks,1);assert.equal(note.status,'prepared');
  assert.ok(note.review.includes(why));assert.ok(note.review.includes(code));
  assert.doesNotMatch(note.review,/private contents and secret/);
 });

test('read-only doctor deadline kills the entire process tree', async t => {
  const { temp } = fixture(t);
  const script = join(temp, 'doctor-child.mjs');
  const pidFile = join(temp, 'pids.json');
  writeFileSync(script, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  `);
  const command = [process.execPath, script, pidFile];
  await assert.rejects(runReadOnlyHelpCheckup('fixture.json', {
    command, timeoutMs: 500,
  }), { code: 'CHECKUP_TIMEOUT' });
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'));
  assert.equal(pids.length, 2);
  const deadline = Date.now() + 2000;
  try {
    for (const pid of pids) {
      assert.ok(Number.isInteger(pid) && pid > 0);
      while (Date.now() < deadline) {
        try { process.kill(pid, 0); }
        catch (error) {
          if (error.code !== 'ESRCH') throw error;
          break;
        }
        await delay(20);
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `PID ${pid} survived the checkup deadline`);
    }
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('read-only doctor runner uses an allowlisted environment',async()=>{
  let calls=0;
  const run=(node,args,options)=>{
    calls++;assert.equal(node,process.execPath);assert.deepEqual(args.slice(1),['doctor','/synthetic/manifest.json']);
    assert.equal(options.stdio,'ignore');assert.equal(options.shell,false);assert.equal(options.windowsHide,true);
    assert.equal(options.detached,process.platform!=='win32');
    assert.equal(options.env.BRAIN_NO_WRANGLER_LOGIN,'1');assert.equal(options.env.HOME,'/synthetic');
    for(const key of ['ADMIN_KEY','CLOUDFLARE_API_TOKEN','NODE_OPTIONS','PRIVATE_VALUE'])assert.equal(options.env[key],undefined);
    const child=new EventEmitter();
    queueMicrotask(()=>child.emit('exit',1,null)); // Failed checks still produce useful doctor receipts.
    return child;
  };
  await runReadOnlyHelpCheckup('/synthetic/manifest.json',{run,environment:{HOME:'/synthetic',ADMIN_KEY:'private',CLOUDFLARE_API_TOKEN:'private',NODE_OPTIONS:'private',PRIVATE_VALUE:'private'}});
  assert.equal(calls,1,'actual child-run decision reached');
});

for(const domain of ['fixture.invalid','fixture.example.workers.dev'])test(`URL boundary accepts public host ${domain} and rejects credentials or paths`,()=>{
  const text=buildHelpEvidence({diagnostics:{brain_host:domain}},NOW);
  assert.equal(validHelpEvidence(text),true);
  assert.ok(text.includes(`Brain base URL: https://${domain}`));
  for(const unsafe of [`https://${domain}/private`, `https://user:secret@${domain}`, `https://${domain}?token=private`, `https://${domain}#private`, `https://${domain}:8443`, 'file:///private']){
    assert.equal(validHelpEvidence(text+`\nBrain base URL: ${unsafe}`),false,unsafe);
  }
});

test('daily off, unknown and exact membership stay distinct without revealing source labels',()=>{
  for(const [daily,expected] of [[{enabled:false},'none'],[undefined,'unknown'],[{enabled:true,sourceNames:[' private-source ']},'unknown'],[{enabled:true,sourceNames:[]},'none']]){
    const c=collectLocalHelpEvidence({checkup:checkup(),daily,now:NOW});
    const text=buildHelpEvidence(c,NOW);
    assert.match(text,/Source 1 gmail: broken/,'source projection reached');
    assert.ok(text.includes(`Daily sources: ${expected}`));assert.equal(validHelpEvidence(text),true);
    assert.doesNotMatch(text,/private-source/);
  }
});

test('a timed-out checkup preserves partial rows and explains the deadline',async t=>{
  const deps=fixture(t);let checks=0;
  deps.runCheckup=async()=>{checks++;recordHelpCheckup({...checkup(),completed:false},deps);throw Object.assign(new Error('private details'),{code:'CHECKUP_TIMEOUT'});};
  const note=await prepare(deps);
  assert.equal(checks,1);assert.equal(note.status,'prepared');
  assert.match(note.review,/Checkup completion: interrupted/);
  assert.match(note.review,/Source 1 gmail: broken \(AUTH_EXPIRED\)/);
  assert.match(note.review,/exceeded 60 seconds/);assert.doesNotMatch(note.review,/private details/);
});

test('a failed refresh cannot turn an interrupted diagnosis into a pass', async t => {
  const deps = fixture(t);
  const legacy = {
    summary: 'The checkup passed. Help is still requested.',
    diagnostics: buildHelpEvidence(checkup(), NOW).split('\n')
      .filter(line => !line.startsWith('Brain base URL: ') && !line.startsWith('Daily sources: ')).join('\n'),
  };
  let reads = 0;
  deps.readCheckup = () => { reads++; return legacy; };
  deps.runCheckup = async () => { throw Object.assign(new Error('Synthetic deadline'), { code: 'CHECKUP_TIMEOUT' }); };
  const note = await runSupportSend({ prepare: true, diagnosisFailed: true, reply_to: 'owner@example.invalid' }, deps);
  assert.equal(reads, 2);
  assert.equal(note.status, 'prepared');
  assert.equal(note.payload.summary.split('\n')[0], 'The check did not finish. Help is still needed.');
  assert.match(note.review, /Checkup completion: interrupted/);
  assert.match(note.review, /CHECKUP_TIMEOUT/);
});

test('support rejects a leading-dash manifest before launching doctor', t => {
  const { temp } = fixture(t);
  const run = spawnSync(process.execPath, [
    '--import', new URL('./fixtures/cli-side-effect-tripwire.mjs', import.meta.url).href,
    '--import', new URL('./fixtures/support-journal-acl-preload.mjs', import.meta.url).href,
    fileURLToPath(new URL('../brain.mjs', import.meta.url)),
    'support', '--send', '--prepare', '--manifest', '-fixture.json',
  ], { env: cliTestEnvironment(temp), cwd: temp, input: JSON.stringify({ reply_to: 'owner@example.invalid' }),
    encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout + run.stderr, /Invalid help review options/);
});

test('support prepare reads a real doctor child receipt for a domainless manifest', async t => {
  const { temp } = fixture(t);
  const cli = join(temp, 'brain.mjs');
  const product = new URL('../', import.meta.url);
  const preload = new URL('./fixtures/helpurl-checkup-preload.mjs', import.meta.url).href;
  copyFileSync(new URL('brain.mjs', product), join(temp, 'brain-main.mjs'));
  writeFileSync(cli, `
    import { fileURLToPath } from 'node:url';
    process.argv[1] = fileURLToPath(new URL('./brain-main.mjs', import.meta.url));
    await import(${JSON.stringify(preload)});
    await import('./brain-main.mjs');
  `);
  for (const name of ['support-send.mjs', 'package.json']) copyFileSync(new URL(name, product), join(temp, name));

  for (const readable of [false, true]) await t.test(readable ? 'source rows and daily membership' : 'resolved address with missing owner access', () => {
    const home = join(temp, readable ? 'accessible' : 'inaccessible');
    const env = cliTestEnvironment(home, { TZ: 'UTC' });
    const manifest = join(home, readable ? 'readable.json' : 'unreachable.json');
    writeFileSync(manifest, JSON.stringify({ client: { slug: 'help-fixture' }, brain: { worker_name: 'help-fixture' },
      infrastructure: { cloudflare: { account_id: 'a'.repeat(32), d1_database_id: 'b'.repeat(32), vectorize_index: 'help-fixture' } },
      corpora: { local_folder: { enabled: true, path: home, source: 'synthetic-folder' } },
      operations: { daily_refresh: { enabled: true } },
    }));
    const run = spawnSync(process.execPath, [cli, 'support', '--send', '--prepare', '--manifest', manifest], {
      env, cwd: home, input: JSON.stringify({ reply_to: 'owner@example.invalid' }), encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const note = JSON.parse(run.stdout);
    assert.equal(note.status, 'prepared');
    assert.equal(note.payload.product_version, helpWireVersion(CURRENT_VERSION));
    assert.match(note.review, /Check Node: pass \(CHECK_OK\)/);
    assert.match(note.review, /Checkup completion: completed/);
    assert.doesNotMatch(note.review, /CHECKUP_NO_RESULT|checkup result is unavailable|synthetic-folder/);
    assert.equal(note.review.match(/^Brain base URL: (.+)$/mu)?.[1], 'https://help-fixture.synthetic-help.workers.dev');
    if (readable) {
      assert.match(note.review, /Source 1 folder: broken \(AUTH_EXPIRED\)/);
      if (['win32', 'darwin'].includes(process.platform)) {
        assert.match(note.review, /^Daily sources: source 1 folder$/mu);
        assert.match(note.review, /^Collection daily: ok \(CHECK_OK\)$/mu);
      }
    } else {
      assert.match(note.review, /Collection sources: failed \(AUTH_REQUIRED\)/);
    }
  });
});

test('a wide daily inventory remains bounded and names omitted membership explicitly',async t=>{
  const deps=fixture(t),c=checkup();
  c.sources=Array.from({length:2000},(_,i)=>({...c.sources[0],name:`synthetic-${i}`,kind:'quickbooks'}));
  const collected=collectLocalHelpEvidence({checkup:c,now:NOW,daily:{enabled:true,sourceNames:c.sources.map(s=>s.name)}});
  recordHelpCheckup(collected,deps);
  const note=await prepare(deps);
  assert.equal(note.status,'prepared','wide real receipt reaches review');
  assert.match(note.review,/Daily sources: source 1 quickbooks/);
  assert.match(note.review,/; omitted: 1900/);
  assert.ok(Buffer.byteLength(note.review)<24000);assert.equal(validHelpEvidence(note.payload.diagnostics),true);
});

test('a known resolved URL survives unavailable local access even when sources cannot be read',async()=>{
  const {readOwnerCheckupEvidence}=await import('../brain.mjs');
  let keys=0,requests=0;
  const failure=await readOwnerCheckupEvidence('synthetic','https://fixture.example.workers.dev',{
    resolveKey:()=>{keys++;return null;},request:()=>{requests++;assert.fail('missing access must not request source data');},
  }).then(()=>assert.fail('missing local access must be explicit'),error=>error);
  assert.equal(keys,1,'local-access decision reached');assert.equal(requests,0);
  const collected=collectLocalHelpEvidence({checkup:{diagnostics:failure.helpDiagnostics},now:NOW});
  assert.match(buildHelpEvidence(collected,NOW),/Brain base URL: https:\/\/fixture.example.workers.dev/);
});

for (const duration of [61_000, 11 * 60_000, Infinity]) {
  test(`fallback doctor: ${duration === Infinity ? 'never exits' : duration / 1000 + ' seconds'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const deps = fixture(t);
    const events = [], posts = [];
    let runs = 0, reads = 0, receipt;
    deps.write = text => events.push(text);
    deps.readCheckup = () => { reads++; return receipt; };
    deps.runCheckup = options => runReadOnlyHelpCheckup('fixture.json', {
      ...options, run() {
        runs++;
        const child = new EventEmitter();
        if (duration !== Infinity) setTimeout(() => {
          receipt = { summary: 'The checkup passed. Help is still requested.', diagnostics: buildHelpEvidence(checkup(), NOW) };
          child.emit('exit', 0, null);
        }, duration);
        return child;
      },
    });
    deps.ask = async () => { events.push('decision'); return duration === Infinity ? 'no' : 'yes'; };
    deps.fetch = async (_url, init) => {
      posts.push(JSON.parse(init.body));
      return Response.json({ ok: true, reference_id: posts[0].reference_id });
    };
    const pending = runSupportSend({ reply_to: 'owner@example.invalid' }, deps);
    assert.equal(runs, 1);
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, 'still waiting after one minute');
    assert.equal(posts.length, 0);
    assert.ok(events.some(line => /still running/i.test(line)), 'progress while waiting');
    t.mock.timers.tick(Math.min(duration, 15 * 60_000) - 60_000);
    const result = await pending;
    assert.equal(reads, 2);
    const review = events.find(line => line.startsWith('Help with my Brain'));
    assert.ok(review && events.indexOf(review) < events.indexOf('decision'));
    if (duration === Infinity) {
      assert.match(review, /checkup did not finish.*short.*decline/i);
      assert.match(review, /CHECKUP_TIMEOUT/);
      assert.doesNotMatch(review, /60 seconds/);
      assert.equal(result.status, 'local');
      assert.equal(posts.length, 0);
    } else {
      assert.equal(result.status, 'sent');
      assert.equal(posts.length, 1);
      assert.match(posts[0].diagnostics, /Source 1 gmail: broken \(AUTH_EXPIRED\)/);
      assert.ok(review.includes(posts[0].diagnostics));
      assert.doesNotMatch(review, /checkup did not finish|CHECKUP_TIMEOUT/i);
    }
    const count = events.length;
    t.mock.timers.tick(16 * 60_000);
    assert.equal(events.length, count, 'progress stopped');
  });
}

test('a failed refresh retains partial evidence and warns before an explicit yes', async t => {
  const deps = fixture(t);
  let reads = 0, attempts = 0, posts = 0;
  const events = [];
  deps.write = text => events.push(text);
  deps.runCheckup = async () => { attempts++; };
  deps.readCheckup = () => ++reads === 1 ? undefined : {
    summary: 'The check did not finish. Help is still needed.',
    diagnostics: buildHelpEvidence({ ...checkup(), completed: false }, NOW),
  };
  deps.ask = async () => { events.push('decision'); return 'yes'; };
  deps.fetch = async (_url, init) => {
    events.push('post');
    posts++;
    const payload = JSON.parse(init.body);
    assert.match(payload.diagnostics, /Source 1 gmail: broken/);
    return Response.json({ ok: true, reference_id: payload.reference_id });
  };
  const result = await runSupportSend({ reply_to: 'owner@example.invalid' }, deps);
  assert.deepEqual([attempts, reads, posts], [1, 2, 1]);
  const warning = events.findIndex(line => /checkup did not finish.*short.*decline/i.test(line));
  assert.ok(warning >= 0 && warning < events.indexOf('decision') && events.indexOf('decision') < events.indexOf('post'));
  assert.equal(result.status, 'sent');
  assert.match(events.at(-1), /^Sent\. Reference .*The note went out without a full checkup\./);
});

test('a fresh checkup goes directly to the same review without progress or a short-note warning', async t => {
  const deps = fixture(t);
  const output = [];
  let runs = 0, reads = 0, decisions = 0;
  deps.write = text => output.push(text);
  deps.readCheckup = () => {
    reads++;
    return { summary: 'The checkup passed. Help is still requested.', diagnostics: buildHelpEvidence(checkup(), NOW) };
  };
  deps.runCheckup = () => { runs++; };
  deps.ask = async () => { decisions++; return 'no'; };
  const result = await runSupportSend({ reply_to: 'owner@example.invalid' }, deps);
  assert.deepEqual([reads, runs, decisions], [1, 0, 1]);
  assert.equal(result.status, 'local');
  assert.match(output[0], /^Help with my Brain\nOnly the note shown/);
  assert.match(output[0], /Source 1 gmail: broken/);
  assert.doesNotMatch(output.join('\n'), /checkup did not finish|still running|short note/i);
});

test('a reused receipt of a stopped checkup warns before an explicit yes and on confirmation', async t => {
  const deps = fixture(t);
  const events = [];
  let posts = 0;
  // What doctor saves at its start. A stop before its end leaves only this, and every fact in it is unknown.
  recordHelpCheckup({ productVersion: CURRENT_VERSION, completed: false, checks: [], sources: null }, deps);
  deps.write = text => events.push(text);
  deps.runCheckup = () => assert.fail('a receipt this recent is reused');
  deps.ask = async () => { events.push('decision'); return 'yes'; };
  deps.fetch = async (_url, init) => {
    posts++;
    return Response.json({ ok: true, reference_id: JSON.parse(init.body).reference_id });
  };
  const result = await runSupportSend({ reply_to: 'owner@example.invalid' }, deps);
  assert.equal(result.status, 'sent');
  assert.equal(posts, 1);
  const warning = events.findIndex(line => /checkup did not finish.*short.*decline/i.test(line));
  assert.ok(warning >= 0 && warning < events.indexOf('decision'));
  assert.match(events[warning], /^Brain base URL: unknown$/mu);
  assert.match(events.at(-1), /^Sent\. Reference .*The note went out without a full checkup\./);
});
