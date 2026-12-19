'use strict';
// Offline regression: the shipped product path, real receipts and real UI reducer.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const contacts = [];
const forbidden = kind => () => { contacts.push(kind); throw Error('OFFLINE_GUARD_' + kind); };
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync'])
  require('node:child_process')[key] = forbidden('child');
require('node:net').Socket.prototype.connect = forbidden('socket');
for (const module of ['node:http', 'node:https']) {
  require(module).request = forbidden('http'); require(module).get = forbidden('http');
}
global.fetch = forbidden('fetch');
require('node:module').syncBuiltinESMExports();
after(() => assert.deepEqual(contacts, [], 'no hidden endpoint, browser or credential process was reached'));
const laneProduct = path.resolve(__dirname, '../../../product');
const productRoot = process.env.FINISH_PRODUCT_ROOT || (fs.existsSync(laneProduct) ? laneProduct :
  path.resolve(__dirname, '../../../../product-cli'));
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');
const app = require('../ui/app.js');
const run = '1'.repeat(32), operation = '2'.repeat(32);
const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
const boot = { type: 'boot', run, build: 'fixture-build', catalog: 'c'.repeat(64),
  catalogue: { promptKeys: ['answer.check'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const pendingFinish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'verified', answerReceipt: null, google: 'pending' };
const loadProduct = () => import(pathToFileURL(path.join(productRoot, 'operations/installer-production-journey.mjs')));
const daily = async () => ({ state: 'absent' });

async function fixture(options = {}) {
  const product = await loadProduct();
  const { installerDigest } = await import(pathToFileURL(path.join(productRoot, 'operations/installer-session.mjs')));
  const directory = fs.mkdtempSync(path.join(__dirname, 'finish-fixture-'));
  const manifest = path.join(directory, 'fixture.json');
  const folder = options.folder ? path.join(directory, 'records') : '';
  const input = { identity: { accountId: 'f'.repeat(32), manifestIdentity: identity.manifestIdentity },
    selectedFolder: folder, revision: 1, showPendingLinks: true, scopeDigest: 'd'.repeat(64), costRevision: 'e'.repeat(64) };
  if (folder) {
    fs.mkdirSync(folder);
    const saved = { schema: 2, build: 'fixture-build', revision: 1,
      identity: input.identity, arguments: ['setup', manifest, '--cloudflare-callback', '--cloudflare-account', 'create', '--path', folder],
      folderIdentity: '9'.repeat(64), choices: { revision: 1, folderSelection: { mode: 'selected' } } };
    saved.choicesDigest = installerDigest({ schema: 2, build: saved.build, revision: 1, choices: saved.choices, folderIdentity: saved.folderIdentity });
    fs.writeFileSync(path.join(directory, 'CREATE-STARTED.json'), JSON.stringify(saved));
  }
  const frames = [], calls = { health: 0, answer: 0, review: 0, source: 0, ingest: 0, drain: 0, connection: 0, google: 0, assertions: 0 };
  let now = 0, seq = 1, state = forms.reduce(forms.initial(), boot);
  const lease = '8'.repeat(32);
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, lease, nextSeq: seq, build: boot.build, catalog: boot.catalog });
  const session = {
    run,
    sendPresentation(frame) {
      if (!frames.length) state = forms.reduce(state, { type: 'operations', run,
        allowedOperations: [{ operation: frame.operation, view: 'finish', provider: 'brain', mode: 'browser' }] });
      frames.push(frame);
      state = forms.reduce(state, frame);
      assert.equal(state.fault, null, 'real UI accepted the product projection');
    },
    async askSetup(key, context, pin, preview) {
      if (key === 'source.review') { calls.source++; return { action: 'approve', value: true }; }
      assert.equal(key, 'answer.check');
      calls.review++;
      const prompt = { v: 2, type: 'prompt', run, lease, seq, request: '7'.repeat(32), key,
        revision: pin.revision, binding: pin.digest, context };
      state = forms.reduce(state, prompt);
      state = forms.reduce(state, preview);
      assert.equal(forms.viewKey(state), 'answer.check', 'owner review is actually reached after Finish');
      assert.match(forms.render(state, flow.solo), /Answer and dates|Records used/);
      const action = options.reviewAction || 'matched';
      state = forms.reduce(state, forms.actionMessage(state, action));
      assert.equal(state.sent, true, 'the real owner review action was accepted');
      state = forms.reduce(state, { v: 2, type: 'consumed', run, lease, seq, request: prompt.request,
        outcome: action === 'matched' ? 'accepted' : 'paused' });
      if (action !== 'matched') throw Error('INSTALLER_PAUSED');
      seq++;
      state = forms.reduce(state, { v: 2, type: 'lease-ready', run, lease, nextSeq: seq });
      return { action, value: true };
    },
  };
  const health = async () => {
    calls.health++;
    if (options.offline && now > 0) throw Error('FIXTURE_OFFLINE');
    return { reachable: true, projectionReady: (!options.failIndex || calls.drain > options.failIndex) && now >= (options.readyAt ?? 20_000),
      firstFilesStored: !!folder && now >= (options.readyAt ?? 20_000) };
  };
  const answer = async () => { calls.answer++; options.onAnswer?.(); return { cited: options.cited !== false }; };
  const assertSameBrain = () => { calls.assertions++; if (options.changed && now > 0) throw Error('INSTALLER_RECORD_CHANGED'); };
  if (options.note !== false) await product.recordInstallerPublicNote({ manifest, identity, assertSameBrain,
    smoke: async () => ({ document_status: 'created', source_status: 'ready', vector_remaining: null,
      contains_customer_data: false, stored_identifiers: false, checked_via: 'deployed_authenticated_ingest' }) });
  const drain = async () => {
    if (++calls.drain <= (options.failIndex || 0)) throw Error('fixture index timeout');
  };
  const result = await product.runProductionInstallerJourney({ manifest, identity, hostname: pendingFinish.hostname, input, session,
    health, answer, assertSameBrain, daily,
    connection: async () => { calls.connection++; return { configured: !options.deferred, ready: !options.deferred }; },
    google: async () => { calls.google++; return { status: 'pending' }; },
    ingest: async () => { if (++calls.ingest <= (options.failRead || 0)) throw Error('fixture read timeout');
      return { created: 2, updated: 0, unchanged: 0, skipped: 0, docs_refused: 0,
      installerFilesRemaining: options.remaining ? 4 : 0 }; },
    drain, retrySleep: async () => {},
  });
  assert.equal(frames.length, 1, 'initial Finish was published before follow-up checking');
  const before = { ...calls };
  return { product, directory, manifest, result, calls, frames, before, input, get state() { return state; }, get now() { return now; },
    args: { manifest, identity, hostname: pendingFinish.hostname, input: { ...input, finishCheck: result.finishCheck }, session,
       health, answer, assertSameBrain, daily, drain, clock: () => now,
      sleep: async ms => { now += ms; options.onSleep?.(now); } },
    cleanup() { fs.rmSync(directory, { recursive: true }); } };
}

for (const failures of [1, 3]) test('a failed search load is retried after Finish, ' + failures + ' failures', async () => {
  const f = await fixture({ folder: true, failRead: 1, failIndex: failures });
  try {
    assert.equal(f.before.drain, 1, 'the first search attempt ran before Finish');
    assert.equal(f.frames[0].checks, 'checking');
    assert.doesNotMatch(forms.render(f.state, flow.solo), /reopen setup/i);
    await f.product.checkProductionInstallerFinish(f.args);
    assert.equal(f.calls.source, 1);
    assert.equal(f.calls.ingest, 2, 'the approved read recovered');
    assert.equal(f.calls.drain, failures === 1 ? 2 : 3);
    const timings = fs.readFileSync(path.join(f.directory, 'SETUP-TIMINGS.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(timings.filter(row => row.step === 'first-index' && row.status === 'running').length, f.calls.drain);
    assert.equal(f.frames.at(-1).checks, failures === 1 ? 'done' : 'timeout');
    assert.equal(f.calls.review, failures === 1 ? 1 : 0);
    const html = forms.render(f.state, flow.solo);
    assert.doesNotMatch(html, /reopen setup/i);
    if (failures === 1) assert.match(html, /Your test answer included sources\./);
    else {
      assert.equal(f.now, 600_000);
      assert.match(html, /could not confirm.*searchable/i);
      assert.match(html, /Get help/);
    }
  } finally { f.cleanup(); }
});

test('bank entry keeps its window while search recovers and releases the answer review on return', async () => {
  const f = await fixture({ folder: true, failIndex: 1 });
  const previous = process.env.BRAIN_SETUP_SESSION;
  const marker = path.join(f.directory, 'finish-bank-entry.txt');
  try {
    process.env.BRAIN_SETUP_SESSION = f.directory;
    fs.writeFileSync(marker, f.result.finishCheck.operation);
    await f.product.checkProductionInstallerFinish({ ...f.args, sleep: async ms => {
      await f.args.sleep(ms);
      if (f.now === 580_000) {
        assert.equal(f.calls.drain, 2, 'search recovered in the background');
        assert.equal(f.calls.answer, 0, 'bank entry still owns the window');
        fs.unlinkSync(marker);
      }
    } });
    assert.equal(f.now, 580_000);
    assert.equal(f.calls.review, 1);
    assert.equal(f.frames.at(-1).checks, 'done');
  } finally {
    if (previous === undefined) delete process.env.BRAIN_SETUP_SESSION;
    else process.env.BRAIN_SETUP_SESSION = previous;
    f.cleanup();
  }
});

test('a late receipt refresh changes the real Finish screen and gives an honest deadline', () => {
  let state = forms.reduce(forms.reduce(forms.initial(), boot), pendingFinish);
  assert.equal(forms.viewKey(state), 'finish', 'accepted the production finish decision');
  state = forms.reduce(state, { ...pendingFinish, files: 'indexed', fileCount: 2, checks: 'timeout' });
  assert.equal(forms.viewKey(state), 'finish', 'refresh preserves the accepted finish capability');
  const html = forms.render(state, flow.solo);
  assert.match(html, /First files loaded: 2/);
  assert.match(html, /could not confirm the first answer/i);
  assert.match(html, /you can close Setup/i);
  assert.doesNotMatch(html, /still loading|Your first answer is checked|Your test answer included sources/);
});

test('the real journey supplies a follow-up checker after publishing its pending finish', async () => {
  const product = await loadProduct();
  const directory = fs.mkdtempSync(path.join(__dirname, 'finish-fixture-'));
  const presentations = [];
  try {
    const result = await product.runProductionInstallerJourney({ manifest: path.join(directory, 'fixture.json'), identity,
      hostname: 'brain.example.invalid', input: { selectedFolder: '', revision: 1, showPendingLinks: true },
      session: { run, sendPresentation: frame => presentations.push(frame) },
      health: async () => ({ reachable: true, projectionReady: false, firstFilesStored: false }),
      connection: async () => ({ configured: true, ready: true }), google: async () => ({ status: 'pending' }),
      assertSameBrain() {}, daily, answer: async () => { throw Error('ANSWER_NOT_READY'); } });
    assert.equal(presentations.length, 1, 'reached the real pending finish producer');
    assert.equal(presentations[0].answerReceipt, null);
    assert.equal(result.finishCheck.operation, presentations[0].operation, 'checker binds to the visible finish');
    assert.equal(typeof product.checkProductionInstallerFinish, 'function');
  } finally { fs.rmSync(directory, { recursive: true }); }
});

test('late indexing and MCP proof update the actual Finish only after the owner checks the answer', async () => {
  const f = await fixture({ folder: true, remaining: true });
  try {
    const result = await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false });
    assert.equal(f.now, 20_000);
    assert.ok(f.calls.health > f.before.health, 'reached later authenticated status checks');
    assert.equal(f.calls.review, 1);
    assert.equal(f.calls.answer, 1);
    assert.equal(f.calls.ingest, 1, 'polling did not ingest again');
    assert.equal(f.calls.source, 1, 'polling did not re-request source approval');
    assert.equal(f.calls.drain, f.before.drain);
    assert.equal(f.calls.connection, 1, 'deferred connections are never launched by the checker');
    assert.equal(f.calls.google, 1);
    assert.deepEqual(result.pendingItems, ['first-files', 'google'], 'first batch success does not claim the remaining load or Google');
    assert.ok(f.frames.every(frame => frame.operation === f.result.finishCheck.operation));
    assert.equal(forms.viewKey(f.state), 'finish');
    const html = forms.render(f.state, flow.solo);
    assert.match(html, /data-finish-item="files"[\s\S]*?Verified: [\s\S]*?First files loaded: 2/);
    assert.match(html, /data-finish-item="brain">(?:(?!<\/li>)[\s\S])*?Verified: (?:(?!<\/li>)[\s\S])*?Your test answer included sources\./);
    assert.doesNotMatch(html, /still loading|confidence|\d+%/i);
  } finally { f.cleanup(); }
});

for (const options of [{ offline: true }, { cited: false }, { note: false }]) {
  test('unproven facts reach a bounded honest final state: ' + JSON.stringify(options), async () => {
    const f = await fixture({ folder: true, ...options });
    try {
      await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false });
      assert.equal(f.now, 600_000, 'ten-minute fake-clock limit');
      assert.ok(f.calls.health > f.before.health && f.calls.health - f.before.health <= 60, 'reached the bounded checking decision');
      assert.equal(f.calls.review, 0);
      assert.equal(f.frames.at(-1).answerReceipt, null);
      assert.equal(f.frames.at(-1).checks, 'timeout');
      const html = forms.render(f.state, flow.solo);
      assert.match(html, options.note === false ? /could not confirm that the public test note was saved/ :
        /could not confirm the first answer/);
      assert.match(html, /you can close Setup/);
      assert.doesNotMatch(html, /still loading|First answer checked|Your first answer is checked|Your test answer included sources/);
      if (options.offline) assert.doesNotMatch(html, /First files loaded/);
      else assert.match(html, /First files loaded: 2/);
    } finally { f.cleanup(); }
  });
}

test('deferred Claude and Google remain explicit, and files can finish independently', async () => {
  const f = await fixture({ folder: true, deferred: true });
  try {
    await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false });
    assert.equal(f.now, 20_000);
    assert.equal(f.calls.answer, 0);
    assert.equal(f.calls.review, 0);
    assert.ok(f.calls.health > f.before.health, 'file polling reached');
    const html = forms.render(f.state, flow.solo);
    assert.match(html, /First files loaded: 2/);
    assert.match(html, /waiting for Claude/);
    assert.match(html, /Connect Claude/);
    assert.match(html, /Connect Google/);
  } finally { f.cleanup(); }
});

test('a stop during the sleep releases the checker without another request or invented proof', async () => {
  const f = await fixture({ folder: true });
  try {
    await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => f.now >= 250 });
    assert.equal(f.now, 250);
    assert.equal(f.calls.health, f.before.health, 'sleep cancellation reached before the next health request');
    assert.equal(f.frames.length, 2, 'initial and final projections both reached');
    assert.equal(f.frames.at(-1).checks, 'timeout');
    assert.equal(f.frames.at(-1).answerReceipt, null);
  } finally { f.cleanup(); }
});

test('the default native stop signal is bound to the current finish operation', async () => {
  const f = await fixture({ folder: true });
  const prior = process.env.BRAIN_SETUP_SESSION;
  try {
    process.env.BRAIN_SETUP_SESSION = f.directory;
    fs.writeFileSync(path.join(f.directory, 'finish-checks-stop.txt'), '0'.repeat(32));
    await f.product.checkProductionInstallerFinish({ ...f.args, sleep: async ms => {
      await f.args.sleep(ms);
      fs.writeFileSync(path.join(f.directory, 'finish-checks-stop.txt'), f.result.finishCheck.operation);
    } });
    assert.equal(f.now, 250, 'a stale stop did not cancel before the actual sleep');
    assert.equal(f.calls.health, f.before.health);
    assert.equal(f.frames.at(-1).answerReceipt, null);
  } finally {
    if (prior === undefined) delete process.env.BRAIN_SETUP_SESSION; else process.env.BRAIN_SETUP_SESSION = prior;
    f.cleanup();
  }
});

test('an owner asking for help with a late answer cannot generate a checked finish', async () => {
  const f = await fixture({ reviewAction: 'needs-help' });
  try {
    await assert.rejects(() => f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false }), /INSTALLER_PAUSED/);
    assert.equal(f.calls.review, 1, 'the real review decision was reached');
    assert.ok(f.frames.every(frame => frame.answerReceipt === null));
  } finally { f.cleanup(); }
});

test('a late MCP result after the hard deadline cannot open an owner review or earn a tick', async () => {
  let f;
  f = await fixture({ onAnswer() {} });
  try {
    await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false,
      answer: async () => { f.calls.answer++; await f.args.sleep(1_800_000); return { cited: true }; } });
    assert.equal(f.calls.answer, 1, 'the real MCP request boundary was reached');
    assert.equal(f.calls.review, 0, 'expired proof does not open a new review');
    assert.equal(f.frames.at(-1).checks, 'timeout');
    assert.equal(f.frames.at(-1).answerReceipt, null);
  } finally { f.cleanup(); }
});

test('a public-note receipt from a different Brain cannot start the answer check', async () => {
  const f = await fixture({ folder: true });
  try {
    const file = path.join(f.directory, 'SETUP-NOTE-PROOF.json');
    const receipt = JSON.parse(fs.readFileSync(file));
    receipt.brainIdentity = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(receipt));
    await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false });
    assert.ok(f.calls.health > f.before.health, 'health and receipt decisions were reached');
    assert.equal(f.frames.at(-1).files, 'indexed', 'independent file proof was read');
    assert.equal(f.calls.answer, 0);
    assert.equal(f.calls.review, 0);
    assert.equal(f.frames.at(-1).answerReceipt, null);
  } finally { f.cleanup(); }
});

test('a changed Brain identity stops before a late success can be projected', async () => {
  const f = await fixture({ changed: true });
  try {
    await assert.rejects(() => f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false }), /INSTALLER_RECORD_CHANGED/);
    assert.equal(f.now, 10_000, 'reached the first real poll boundary');
    assert.equal(f.frames.length, 1);
    assert.equal(f.frames[0].answerReceipt, null);
  } finally { f.cleanup(); }
});

for (const mismatch of ['manifestIdentity', 'brainIdentity', 'scopeDigest']) {
  test('stale file proof cannot earn a tick: ' + mismatch, async () => {
    const f = await fixture({ folder: true });
    try {
      const file = path.join(f.directory, 'SETUP-FILES-PROOF.json');
      const receipt = JSON.parse(fs.readFileSync(file));
      if (mismatch === 'scopeDigest') receipt.proof.scopeDigest = '0'.repeat(64);
      else receipt[mismatch] = '0'.repeat(64);
      fs.writeFileSync(file, JSON.stringify(receipt));
      await f.product.checkProductionInstallerFinish({ ...f.args, cancelled: () => false });
      assert.ok(f.calls.health > f.before.health, 'reached health with a genuinely stale file receipt');
      assert.equal(f.calls.review, 1, 'the independent answer check still ran');
      assert.equal(f.frames.at(-1).files, 'loading');
      assert.equal(f.frames.at(-1).fileCount, null);
      assert.doesNotMatch(forms.render(f.state, flow.solo), /First files loaded/);
    } finally { f.cleanup(); }
  });
}

test('the actual page receiver repaints late receipts without restarting the page or replacing capabilities', () => {
  const nodes = new Map(), sent = []; let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  receive({ data: { ...pendingFinish, checks: 'checking', fileCount: null } });
  assert.match(get('screen').innerHTML, /First files: Still checking/, 'reached the original pending page');
  const before = sent.length;
  receive({ data: { ...pendingFinish, files: 'indexed', checks: 'timeout', fileCount: 2 } });
  assert.match(get('screen').innerHTML, /First files loaded: 2/);
  assert.match(get('screen').innerHTML, /you can close Setup/);
  assert.doesNotMatch(get('screen').innerHTML, /still loading/);
  assert.equal(sent.length, before, 'existing host-driven repaint needs no page reload or invented reply');
});

test('a refresh cannot forge owner approval or switch the visible finish operation', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), pendingFinish);
  assert.equal(forms.viewKey(state), 'finish', 'accepted real baseline finish');
  assert.equal(forms.reduce(state, { ...pendingFinish, files: 'indexed', checks: 'done', fileCount: 2,
    answerReceipt: '9'.repeat(32) }), state, 'unreviewed answer never grants a tick');
  assert.equal(forms.reduce(state, { ...pendingFinish, operation: '9'.repeat(32), checks: 'timeout', fileCount: null }), state);
});

test('the shipped kit checks after starting its remaining worker, and both finish entry points share that checker', () => {
  const laneKit = path.resolve(__dirname, '../../../kit');
  const kitRoot = process.env.FINISH_KIT_ROOT || (fs.existsSync(laneKit) ? laneKit : path.join(__dirname, 'fixtures/engine'));
  const source = fs.readFileSync(path.join(kitRoot, 'steps.ps1'), 'utf8');
  const numbered = source.slice(source.indexOf('function Invoke-NumberedFlow'), source.indexOf('function Invoke-NumberedStage'));
  const worker = numbered.indexOf('Start-RemainingFirstFiles');
  const checker = numbered.indexOf('Invoke-SetupFinishChecks');
  assert.ok(worker >= 0 && checker > worker, 'reached both real lifecycle calls in the required order');
  const finished = source.slice(source.indexOf('function Invoke-FinishedSetupFlow'), source.indexOf('function Invoke-NumberedFlow'));
  assert.match(finished, /Invoke-SetupFinishChecks \$receipt \$context.identity/);
  const brain = fs.readFileSync(path.join(productRoot, 'brain.mjs'), 'utf8');
  const operation = brain.slice(brain.indexOf('case "finish-checks":'), brain.indexOf('case "journey":', brain.indexOf('case "finish-checks":')));
  assert.match(operation, /checkProductionInstallerFinish/);
  assert.doesNotMatch(operation, /cmdIngest|cmdSetup|runPublicInstallSmoke|connect|login/);
});

test('the new visible copy inherits the 16px floor and phone wrapping without a fixed-width child', () => {
  const css = fs.readFileSync(path.join(__dirname, '../ui/app.css'), 'utf8');
  assert.match(css, /p, li, dt, dd, label, button, a\s*\{\s*overflow-wrap:\s*anywhere;/);
  assert.match(css, /main, \.screen-content\s*\{\s*min-inline-size:\s*0/);
  assert.match(css, /@media \(max-width: 36rem\)/);
  const state = forms.reduce(forms.reduce(forms.initial(), boot), { ...pendingFinish, checks: 'timeout', fileCount: null });
  const html = forms.render(state, flow.solo);
  assert.match(html, /could not confirm the first answer/i);
  assert.doesNotMatch(html, /reopen setup/i);
  assert.doesNotMatch(html, /style=|<table|<pre|nowrap/);
  assert.deepEqual(require('./check-font-sizes.cjs').check().findings, []);
});
