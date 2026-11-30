'use strict';
// Offline probes of the production reducers, renderer and OAuth callback. No process or socket is opened.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { syncBuiltinESMExports } = require('node:module');
const root = process.env.PRACTICAL_ROOT || path.resolve(__dirname, '..');
const repo = path.resolve(root, '../../..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const contacts = [];
const forbidden = kind => () => { contacts.push(kind); throw Error('OFFLINE_GUARD_' + kind); };
require('node:net').Socket.prototype.connect = forbidden('socket');
for (const module of ['node:http', 'node:https']) {
  require(module).request = forbidden('http'); require(module).get = forbidden('http');
}
require('node:child_process').spawn = forbidden('child');
require('node:child_process').spawnSync = forbidden('child');
global.fetch = forbidden('fetch');
syncBuiltinESMExports();
const id = n => n.toString(16).padStart(32, '0');
const digest = n => n.toString(16).padStart(64, '0');
const run = id(1), lease = id(2), scope = digest(1), cost = digest(2);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: digest(3),
  catalogue: { promptKeys: ['setup.welcome', 'cloudflare.account', 'cloudflare.paid', 'passkey.choice'],
    disclosures: [{ digest: scope, text: 'Approved setup scope' }, { digest: cost, text: 'Approved usage costs' }],
    doctorStates: [], reasons: [{ id: 'failed', text: 'This step did not finish.' }] },
  allowedOperations: ['google', 'cloudflare', 'plan'].map((view, n) => ({ operation: id(10 + n), view,
    provider: view === 'plan' ? 'cloudflare' : view, mode: 'browser' })),
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null, helpNoteVersion: 1,
    certificateNoteVersion: null, welcomeCosts: ['Reviewed account costs'] } };
const wire = (type, rest) => ({ v: 2, type, run, lease, ...rest });
function driver() {
  let state = forms.reduce(forms.initial(), boot), seq = 1, decisions = 0;
  const send = message => { decisions++; state = forms.reduce(state, message); return state; };
  send(wire('hello-ack', { build: boot.build, catalog: boot.catalog, nextSeq: seq }));
  return { send, get state() { return state; }, get decisions() { return decisions; },
    ask(key, context) { send(wire('prompt', { seq, request: id(100 + seq), key, revision: 1, binding: digest(4), context }));
      assert.equal(state.pending?.key, key); },
    act(action, value) { send({ type: 'submit', ...forms.submission(state.pending, action, value), type: 'submit' }); },
    accept() { send(wire('consumed', { seq, request: state.pending.request, outcome: 'accepted' }));
      seq++; send(wire('lease-ready', { nextSeq: seq })); },
    open(view) { const op = boot.allowedOperations.find(item => item.view === view);
      send(wire('operation-open', { seq, request: id(100 + seq), operation: op.operation, provider: op.provider,
        mode: op.mode, binding: digest(5) })); assert.equal(state.operation?.view, view); },
    html() { return forms.render(state, flow.solo); }
  };
}

test('R1 specific first-files stop survives the outer generic stop; healthy work can still advance', () => {
  const d = driver();
  d.send({ type: 'view', run, key: 'first-files-stop', workTick: 1 });
  assert.equal(forms.viewKey(d.state), 'first-files-stop');
  const before = d.decisions;
  d.send({ type: 'view', run, key: 'paused', workTick: 2 });
  assert.equal(d.decisions, before + 1);
  assert.equal(forms.viewKey(d.state), 'first-files-stop');
  assert.match(d.html(), /first-files check paused/);
  const green = driver();
  green.send({ type: 'view', run, key: 'first-files', workTick: 1 });
  green.send({ type: 'view', run, key: 'check', workTick: 2 });
  assert.equal(forms.viewKey(green.state), 'check');
});

test('R1 stopped copy agrees with the real fifteen-minute deadline', () => {
  const engine = readFileSync(path.join(repo, 'steps.ps1'), 'utf8');
  assert.match(engine, /deadline = .* \+ 900/);
  assert.match(flow.solo['first-files-stop'].time, /15/);
  assert.doesNotMatch(flow.solo['first-files-stop'].time, /10/);
});
test('R1 production page receiver preserves the specific stop across real stage events', () => {
  const nodes = new Map(); let receive, events = 0;
  const get = name => {
    if (!nodes.has(name)) nodes.set(name, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(name);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} },
    webview: { addEventListener(_, callback) { receive = callback; }, postMessage() {} }, forms,
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  function send(step, seq, completed) {
    const s = flow.screens[step]; events++;
    receive({ data: { type: 'event', event: { protocol: 1, seq, id: 'fixture-' + seq, phase: s.phase,
      step, minutes: s.minutes, state: s.state, message: s.message, completed, actions: s.actions } } });
  }
  const completed = flow.screens['first-check-stop'].previewCompleted;
  send('first-check-stop', 1, completed);
  assert.match(get('screen').innerHTML, /first-files check paused/);
  send('stop', 2, completed);
  assert.equal(events, 2); assert.match(get('screen').innerHTML, /first-files check paused/);
});

for (const view of ['google', 'cloudflare']) test(`R2 ${view} browser wait gives a recovery cue without offering another launch`, () => {
  const d = driver(); d.open(view);
  assert.match(d.html(), /Alt\+Tab/);
  assert.match(d.html(), /return to Financial Brain Setup/);
  const before = d.decisions;
  d.send({ type: 'provider-open', operation: d.state.operation.operation });
  assert.equal(d.decisions, before + 1);
  assert.equal(d.state.outbox, null);
  assert.doesNotMatch(d.html(), /data-action="provider"/);
  const good = driver();
  good.send({ type: 'view', run, key: view + '-open', workTick: 1 });
  assert.match(good.html(), /data-action="provider"/);
});

test('R3 missing PIN has an early explanation and a later choice without recording passkey proof', () => {
  const d = driver(); d.ask('setup.welcome', { scopeDigest: scope });
  assert.match(d.html(), /Windows Hello PIN/);
  assert.match(d.html(), /phone or security key/);
  assert.match(d.html(), /passkey later/);
  assert.equal(d.state.passkeyDeferred, false);
  assert.equal(d.state.proof, null);
  const later = driver(); later.ask('passkey.choice', { hostname: 'brain.example.invalid' });
  later.act('later', null); assert.equal(later.state.outbox.action, 'later'); later.accept();
  assert.equal(later.state.passkeyDeferred, true);
  assert.equal(later.state.proof, null);
  const now = driver(); now.ask('passkey.choice', { hostname: 'brain.example.invalid' });
  now.act('open', null); assert.equal(now.state.outbox.action, 'open');
});

function account(d) {
  d.ask('cloudflare.account', { authAttempt: id(20), page: 1, totalPages: 1,
    choices: [{ id: id(21), label: 'Approved account', accountId: id(22) }] });
  d.act('submit', id(21)); d.accept();
  assert.equal(d.state.account.label, 'Approved account');
}
test('R4 selected account remains visible beside the browser plan check', () => {
  const d = driver(); account(d); d.open('plan');
  assert.match(d.html(), /Approved account/);
  assert.match(d.html(), /same account/);
  assert.equal(d.state.paid, null);
});
test('R4 a plan approval from another account still cannot reach Paid', () => {
  const d = driver(); account(d); d.open('plan');
  const op = d.state.operation;
  d.send(wire('operation-result', { request: op.request, operation: op.operation, binding: op.binding, result: 'verified', reason: 'failed' }));
  assert.equal(d.state.planViewed, id(22));
  d.send(wire('lease-ready', { nextSeq: 3 }));
  const before = d.decisions;
  d.send(wire('prompt', { seq: 3, request: id(104), key: 'cloudflare.paid', revision: 1, binding: digest(4),
    context: { authAttempt: id(20), accountId: id(23), label: 'Other account', costRevision: cost } }));
  assert.equal(d.decisions, before + 1); assert.equal(d.state.fault, 'protocol'); assert.equal(d.state.paid, null);
});

test('R4 native browser overlay carries the selected account label from the accepted choice (source probe)', () => {
  const broker = readFileSync(path.join(root, 'source/setup-exe/SetupBroker.cs'), 'utf8');
  const capability = readFileSync(path.join(root, 'source/setup-exe/ProviderSurface.cs'), 'utf8');
  const host = readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  assert.match(broker, /cloudflarePlanLabel = \(string\)selected\["label"\]/);
  assert.match(broker, /proof\.Task, view, accountLabel/);
  assert.match(capability, /AccountLabel = accountLabel/);
  assert.match(host, /capability\.AccountLabel/);
});
test('R2 native browser guidance wraps to the available window width (source probe)', () => {
  const host = readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const browser = host.slice(host.indexOf('internal sealed class WebViewProviderWindow'));
  assert.match(browser, /title\.MaximumSize = new Size\(Math\.Max\(160, surface\.ClientSize\.Width - 32\), 0\)/);
  assert.match(browser, /surface\.SizeChanged \+=/);
});

test('R1 native recovery keeps a local specific explanation without changing the help-service reason contract (source probe)', () => {
  const host = readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const recovery = readFileSync(path.join(root, 'source/setup-exe/NativeRecovery.cs'), 'utf8');
  assert.match(host, /NativeRecovery\.AttachTo\(this, reason, help, build, ownership\.Active, specificStopReason\)/);
  assert.match(recovery, /Instruction\(detail \?\? reason\)/);
  assert.match(recovery, /new NativeHelpAction\(sender, build, "launcher", reason, "unknown"\)/);
});

test('R5 blocked Workspace access has an immediate in-product next step', () => {
  const d = driver(); d.open('google');
  assert.match(d.html(), /administrator/);
  assert.match(d.html(), /Cancel and return to Setup/);
  assert.doesNotMatch(d.html(), /disable.*security|bypass|use a personal account/i);
});

const auth = () => import(pathToFileURL(path.join(repo, 'product-cli/connectors/google-auth.mjs')));
function callbackFixture(error) {
  const calls = { listen: 0, callback: 0, exchange: 0, pages: [] };
  const createServerImpl = callback => ({
    on() {}, close() {}, listen(port, host, ready) {
      calls.listen++; assert.equal(host, '127.0.0.1'); ready();
      queueMicrotask(() => { calls.callback++;
        callback({ url: '/?error=' + encodeURIComponent(error) }, {
          writeHead() { return this; }, end(page) { calls.pages.push(page); }
        });
      });
    }
  });
  return { calls, createServerImpl };
}
test('R5 provider admin block is explained without leaking provider text or retrying consent', async () => {
  const { authorize } = await auth(); const f = callbackFixture('admin_policy_enforced');
  await assert.rejects(authorize({ clientId: 'fixture-client', scopes: ['fixture-scope'], open: false,
    createServerImpl: f.createServerImpl, fetchImpl: async () => { f.calls.exchange++; throw Error('unexpected exchange'); } }),
    error => error.code === 'google_admin_approval_required' && /administrator/.test(error.message));
  assert.equal(f.calls.listen, 1); assert.equal(f.calls.callback, 1); assert.equal(f.calls.exchange, 0);
  assert.match(f.calls.pages[0], /administrator/);
  assert.doesNotMatch(f.calls.pages[0], /Go back to Claude|unsafe|Advanced/);
});
test('R5 an unknown provider failure remains fixed safe copy', async () => {
  const { authorize } = await auth(); const marker = '<provider-detail>'; const f = callbackFixture(marker);
  await assert.rejects(authorize({ clientId: 'fixture-client', scopes: ['fixture-scope'], open: false,
    createServerImpl: f.createServerImpl, fetchImpl: async () => { f.calls.exchange++; } }));
  assert.equal(f.calls.callback, 1); assert.equal(f.calls.exchange, 0);
  assert.doesNotMatch(f.calls.pages[0], /provider-detail/);
});
test('R5 a stalled token exchange has a deadline, a safe retry message, and no automatic replay', async () => {
  const { exchangeCode } = await auth(); let calls = 0, deadlines = 0;
  await assert.rejects(exchangeCode({ clientId: 'fixture-client', code: 'fixture-code', verifier: 'fixture-verifier',
    timeoutSignal(ms) { deadlines++; assert.equal(ms, 30000); return AbortSignal.abort(); },
    fetchImpl: async (_, init) => { calls++; assert.ok(init.signal); assert.equal(init.signal.aborted, true);
      throw Object.assign(new Error('<private transport detail>'), { name: 'AbortError' }); } }),
    error => error.code === 'google_exchange_timeout' && /return to Setup/.test(error.message) && !/private transport/.test(error.message));
  assert.equal(calls, 1); assert.equal(deadlines, 1);
});
test('R5 the healthy token exchange still returns the granted scopes', async () => {
  const { exchangeCode } = await auth(); let calls = 0;
  const result = await exchangeCode({ clientId: 'fixture-client', code: 'fixture-code', verifier: 'fixture-verifier',
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({
      refresh_token: ['fixture', 'refresh'].join('-'), access_token: ['fixture', 'access'].join('-'), scope: 'fixture-scope', expires_in: 3600
    }) }; } });
  assert.equal(calls, 1); assert.equal(result.scope, 'fixture-scope');
});

test('R2 the real joined Google callback returns to Setup and verifies exactly once', async () => {
  const { EventEmitter } = require('node:events');
  const { createInstallerSession } = await import(pathToFileURL(path.join(repo, 'product-cli/operations/installer-session.mjs')));
  const { authorize } = await auth();
  const stream = new EventEmitter(), frames = [], pages = [];
  let handler, navigations = 0, exchanges = 0;
  stream.destroy = () => {};
  const emit = frame => {
    const body = Buffer.from(JSON.stringify(frame)), header = Buffer.alloc(4); header.writeUInt32LE(body.length);
    queueMicrotask(() => stream.emit('data', Buffer.concat([header, body])));
  };
  stream.write = bytes => {
    const frame = JSON.parse(bytes.subarray(4)); frames.push(frame);
    if (frame.type === 'hello') emit(wire('hello-ack', { build: boot.build, catalog: boot.catalog, nextSeq: 1 }));
    if (frame.type === 'consumed') emit(wire('lease-ready', { nextSeq: frame.seq + 1 }));
    return true;
  };
  const pipe = { connect: async () => stream, navigate: async frame => {
    navigations++;
    const url = new URL(frame.uri), params = new URLSearchParams({ state: url.searchParams.get('state'), code: 'fixture-code' });
    queueMicrotask(() => handler({ url: '/?' + params }, { writeHead() { return this; }, end(page) { pages.push(page); } }));
    return { v: 2, type: 'opened', run, operation: frame.operation };
  } };
  const session = createInstallerSession({ pipe, run, build: boot.build, catalog: boot.catalog });
  try {
    const result = await authorize({ clientId: 'fixture-client', scopes: ['fixture-scope'], installerSession: session,
      installerBinding: { revision: 1, digest: digest(4) },
      createServerImpl: callback => { handler = callback; return { on() {}, close() {}, listen(_, host, ready) { assert.equal(host, '127.0.0.1'); ready(); } }; },
      fetchImpl: async () => { exchanges++; return { ok: true, json: async () => ({ refresh_token: ['fixture', 'refresh'].join('-'),
        access_token: ['fixture', 'access'].join('-'), scope: 'fixture-scope' }) }; }
    });
    assert.equal(navigations, 1); assert.equal(exchanges, 1); assert.equal(result.scope, 'fixture-scope');
    assert.equal(frames.filter(frame => frame.type === 'operation-result' && frame.result === 'verified').length, 1);
    assert.match(pages[0], /return to Financial Brain Setup/);
    assert.doesNotMatch(pages[0], /go back to Claude/);
    assert.equal(frames.some(frame => Object.hasOwn(frame, 'uri')), false);
  } finally { session.close(); }
});

test('R6 the power lease surrounds the real engine lifetime and clears in finally (source probe; native execution required)', () => {
  const host = readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const recovery = readFileSync(path.join(root, 'source/setup-exe/NativeRecovery.cs'), 'utf8');
  const start = host.slice(host.indexOf('private async Task StartEngine()'), host.indexOf('private static long EnvironmentTick()'));
  assert.match(recovery, /internal sealed class SetupAwake : IDisposable/);
  assert.match(start, /SetupAwake\.ForCurrentThread\(\)/);
  assert.ok(start.indexOf('SetupAwake.ForCurrentThread()') < start.indexOf('EngineSession.Start'));
  assert.ok(start.indexOf('await engine.DisposeAfterDrain()') < start.indexOf('finally'));
  assert.match(start, /finally\s*\{\s*awake\.Dispose\(\);\s*\}/);
});
test('R6 foreground and background wait copy explains the lid and power boundary', () => {
  for (const key of ['first-files', 'background']) {
    const d = driver();
    if (key === 'background') d.send({ type: 'sources', run, states: [{ sourceId: 'folder', selected: true, phase: 'loading',
      accepted: 1, stored: 1, queryVisible: 0, remaining: 1, reasonCode: null, coverage: null }] });
    d.send({ type: 'view', run, key, workTick: 1 });
    assert.equal(forms.viewKey(d.state), key);
    assert.match(d.html(), /lid open/); assert.match(d.html(), /power/);
  }
});

test('owner answer scoring and the five-part answer evaluator remain present', () => {
  const journey = readFileSync(path.join(repo, 'product-cli/operations/installer-journey.mjs'), 'utf8');
  assert.match(journey, /wrong-at-high/); assert.match(journey, /answer-refusal/);
  assert.match(journey, /answer-gap-explanation/); assert.match(journey, /model > computed.percent/);
  assert.match(journey, /'figure-period', 'coverage', 'gaps', 'estimates', 'how-to-check'/);
});
test('the UI integrity manifest matches all five packaged files', () => {
  const { createHash } = require('node:crypto');
  const manifest = JSON.parse(readFileSync(path.join(root, 'ui-manifest.json'), 'utf8'));
  assert.equal(Object.keys(manifest.files).length, 5);
  for (const [file, expected] of Object.entries(manifest.files)) {
    assert.equal(createHash('sha256').update(readFileSync(path.join(root, 'ui', file))).digest('hex'), expected, file);
  }
});
function answerFixture(change = () => {}) {
  const period = { from: '2026-11-01', through: '2026-11-28' };
  const identity = { manifestIdentity: 'fixture-manifest', brainIdentity: 'fixture-brain' };
  const truth = { independent: true, figureMinor: 12345, period, coverage: { accountLast4: ['1111'], ...period },
    dataConfidence: { computed: true, percent: 100, evidenceId: 'fixture-evidence' } };
  const citation = { usable: true, sourceId: 'folder', itemId: 'fixture-item', locator: 'fixture-record' };
  const item = { itemId: 'fixture-item', accepted: true, stored: true, queryVisible: true, truth, citation,
    question: 'What was the recorded total for November 1 through November 28?' };
  const answer = { answered: true, refusal: false, receiptId: 'fixture-answer', sourceReceipt: 'fixture-source',
    sourceId: 'folder', itemId: item.itemId, figureMinor: 12345, period,
    confidence: { dataPercent: 100, modelPercent: null, percent: 100 }, citation,
    parts: [{ kind: 'figure-period', figureMinor: 12345, period }, { kind: 'coverage', ...truth.coverage },
      { kind: 'gaps', entries: [] }, { kind: 'estimates', entries: [] }, { kind: 'how-to-check', text: 'Compare the cited total with the original.' }] };
  change(answer, truth);
  let queryCalls = 0;
  return { get queryCalls() { return queryCalls; }, options: {
    manifest: { ...identity, sources: [{ sourceId: 'folder', selected: true, scope: { rootId: 'fixture-root', ...period } }] },
    session: { run: 'fixture-run', askSetup: async () => true }, clock: { now: () => 1800000000000 },
    product: {
      previewSource: async request => ({ sourceId: 'folder', scope: request.scope, previewRevision: 1, count: 1, ...period, costRevision: 'fixture-cost' }),
      loadApprovedSource: async () => ({}),
      readSourceEvidence: async request => ({ ...identity, sourceId: 'folder', scopeDigest: request.scopeDigest, previewRevision: 1,
        receiptId: 'fixture-source', accepted: 1, stored: 1, queryVisible: 1, remaining: 0, coverage: period, items: [item] }),
      previewConnection: async () => ({ ...identity, previewDigest: digest(10), summary: [{ changeKind: 'add', targetLabel: 'This Brain' }] }),
      applyApprovedConnection: async () => ({ ...identity, verified: true }),
      queryAnswer: async () => { queryCalls++; return answer; },
      readOnlyCheckup: async () => ({ ...identity, verified: true, readOnly: true, writes: 0 }),
      reopenSameBrain: async () => ({ ...identity, verified: true })
    }
  } };
}
test('owner guard control: an independently correct answer passes all five parts', async () => {
  const { runInstallerJourney } = await import(pathToFileURL(path.join(repo, 'product-cli/operations/installer-journey.mjs')));
  const f = answerFixture(); const receipt = await runInstallerJourney(f.options);
  assert.equal(f.queryCalls, 1); assert.equal(receipt.metrics.truthChecks, 1);
  assert.equal(receipt.status, 'complete', receipt.reasonCodes.join(',')); assert.equal(receipt.answer.answered, true);
});
for (const mode of ['wrong-high', 'model-raised', 'missing-gap', 'refusal']) test('owner guard reaches the actual answer decision: ' + mode, async () => {
  const { runInstallerJourney } = await import(pathToFileURL(path.join(repo, 'product-cli/operations/installer-journey.mjs')));
  const codes = { 'wrong-high': 'wrong-at-high', 'model-raised': 'answer-confidence', 'missing-gap': 'answer-gap-explanation', refusal: 'answer-refusal' };
  const f = answerFixture((answer, truth) => {
    if (mode === 'wrong-high') answer.figureMinor++;
    if (mode === 'model-raised') { truth.dataConfidence.percent = 80; answer.confidence = { dataPercent: 80, modelPercent: 95, percent: 95 }; }
    if (mode === 'missing-gap') { truth.dataConfidence.percent = 80; answer.confidence = { dataPercent: 80, modelPercent: null, percent: 80 }; }
    if (mode === 'refusal') { answer.answered = false; answer.refusal = true; }
  });
  const receipt = await runInstallerJourney(f.options);
  assert.equal(f.queryCalls, 1); assert.equal(receipt.metrics.truthChecks, 1);
  assert.ok(receipt.reasonCodes.includes(codes[mode]), receipt.reasonCodes.join(',')); assert.equal(receipt.usefulAnswer, false);
  assert.equal(receipt.status, 'needs-help');
});
test('a supported lower-confidence answer with the exact gap still answers and completes', async () => {
  const { runInstallerJourney } = await import(pathToFileURL(path.join(repo, 'product-cli/operations/installer-journey.mjs')));
  const f = answerFixture((answer, truth) => {
    truth.dataConfidence.percent = 80;
    answer.confidence = { dataPercent: 80, modelPercent: 75, percent: 75 };
    const gap = { reason: 'An account is not connected.', missing: 'The missing account statement for the same period.', amountMinor: null };
    truth.gaps = [gap]; answer.parts[2].entries = [gap];
  });
  const receipt = await runInstallerJourney(f.options);
  assert.equal(f.queryCalls, 1); assert.equal(receipt.metrics.truthChecks, 1);
  assert.equal(receipt.answer.answered, true); assert.equal(receipt.answer.confidence.percent, 75);
  assert.equal(receipt.status, 'complete');
});
test('all probes completed with zero external contact or child launches', () => assert.deepEqual(contacts, []));
