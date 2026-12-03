'use strict';
// Offline: real installer journey, health parser, UI and unattended driver.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const contacts = [];
const deny = kind => () => { contacts.push(kind); throw Error('OFFLINE_GUARD_' + kind); };
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync'])
  require('node:child_process')[key] = deny('child');
require('node:net').Socket.prototype.connect = deny('socket');
for (const name of ['node:http', 'node:https']) {
  require(name).request = deny('http'); require(name).get = deny('http');
}
global.fetch = deny('fetch');
require('node:module').syncBuiltinESMExports();
after(() => assert.deepEqual(contacts, [], 'no endpoint, credential helper or browser reached'));
const laneProduct = path.resolve(__dirname, '../../../product');
const productRoot = process.env.FINISH_PRODUCT_ROOT || (fs.existsSync(laneProduct) ? laneProduct :
  path.resolve(__dirname, '../../../../product-cli'));
const load = file => import(pathToFileURL(path.join(productRoot, file)));
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');
const { start } = (() => {
  const m = { exports: {} };
  new Function('module', fs.readFileSync(path.join(__dirname, '../source/setup-exe/setup-test-driver.js'), 'utf8'))(m);
  return m.exports;
})();
const run = '1'.repeat(32), identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };

function robot() {
  const messages = []; let receive, now = 0, text = '', card = false;
  const api = { Date: { now: () => now }, clearInterval() {}, setInterval() {},
    chrome: { webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { messages.push(m); } } },
    document: { addEventListener() {}, querySelectorAll() { return []; }, querySelector(selector) {
      if (selector === '#screen') return { innerText: text };
      if (selector === 'button[data-action="matched"]') return card ? { disabled: false } : null;
      return null;
    } } };
  const driver = start({ accountId: 'f'.repeat(32), slug: 'fixture' }, api);
  return { driver, messages, emit: m => receive({ data: m }), setTime: ms => { now = ms; driver.tick(); },
    showCard(preview) { text = ['figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck'].map(k => preview[k]).join('\n'); card = true; driver.tick(); } };
}

async function fixture(options = {}) {
  const product = await load('operations/installer-production-journey.mjs');
  const directory = fs.mkdtempSync(path.join(__dirname, 'finishto-fixture-'));
  const manifest = path.join(directory, 'fixture.json');
  const frames = [], calls = { health: 0, answer: 0, review: 0, assertions: 0, drain: 0 };
  let now = 0;
  const driver = robot();
  driver.emit({ type: 'event', event: { step: 'sources' } });
  const session = { run, sendPresentation(frame) { frames.push(frame); driver.emit(frame); },
    async askSetup(key, context, pin, preview) {
      assert.equal(key, 'answer.check'); calls.review++;
      driver.emit({ type: 'prompt', key, run, binding: pin.digest, context });
      driver.emit(preview); driver.showCard(preview);
      return { action: 'matched', value: true };
    } };
  const assertSameBrain = () => { calls.assertions++; if (options.changed && now >= 610_000) throw Error('INSTALLER_RECORD_CHANGED'); };
  const health = async () => {
    calls.health++;
    if (options.offline && now >= 610_000) throw Error('FIXTURE_OFFLINE');
    if (options.staleNote && now >= 610_000) {
      const file = path.join(directory, 'SETUP-NOTE-PROOF.json');
      const receipt = JSON.parse(fs.readFileSync(file));
      receipt.brainIdentity = '0'.repeat(64);
      fs.writeFileSync(file, JSON.stringify(receipt));
    }
    const ready = now >= (options.readyAt ?? 660_000);
    return { reachable: true, projectionReady: ready, firstFilesStored: false,
      projectionPending: !ready && options.pending !== false };
  };
  if (options.note !== false) await product.recordInstallerPublicNote({ manifest, identity, assertSameBrain,
    smoke: async () => ({ document_status: 'created', source_status: 'ready', vector_remaining: null,
      contains_customer_data: false, stored_identifiers: false, checked_via: 'deployed_authenticated_ingest' }) });
  const input = { selectedFolder: '', revision: 1, showPendingLinks: true };
  const answer = async () => { calls.answer++; return { cited: options.cited !== false }; };
  const result = await product.runProductionInstallerJourney({ manifest, identity, hostname: 'brain.example.invalid', input,
    session, health, answer, assertSameBrain, connection: async () => ({ configured: true, ready: true }),
    google: async () => ({ status: 'pending' }), drain: async () => { calls.drain++; } });
  assert.equal(frames[0].checks, 'checking', 'reached the production pending finish');
  const before = calls.health;
  return { calls, frames, driver, before, get now() { return now; },
    check: extra => product.checkProductionInstallerFinish({ manifest, identity, hostname: 'brain.example.invalid',
      input: { ...input, finishCheck: result.finishCheck }, session, health, answer, assertSameBrain,
      clock: () => now, sleep: async ms => { now += ms; driver.setTime(now); }, cancelled: () => false, ...extra }),
    cleanup() { fs.rmSync(directory, { recursive: true, force: true }); } };
}

test('healthy first indexing beyond ten minutes reaches the actual bound five-part card', async () => {
  const f = await fixture();
  try {
    await f.check();
    assert.equal(f.now, 660_000, 'the real checker must reach readiness at eleven minutes');
    assert.ok(f.calls.health - f.before >= 66, 'post-deadline health decision reached');
    assert.equal(f.calls.answer, 1); assert.equal(f.calls.review, 1);
    assert.equal(f.calls.drain, 1, 'follow-up did not restart loading');
    assert.equal(f.frames.at(-1).checks, 'done');
    assert.equal(f.driver.messages[0]?.pass, true, 'real driver only passes the visible card');
    assert.equal(f.frames[0].files, 'skipped', 'optional folder skip never skips the public note');
  } finally { f.cleanup(); }
});

for (const readyAt of [1_320_000, 1_790_000]) test('healthy indexing reaches the card near the extended limit: ' + readyAt, async () => {
  const f = await fixture({ readyAt });
  try {
    await f.check();
    assert.equal(f.now, readyAt, 'late authenticated readiness was reached');
    assert.ok(f.calls.health - f.before > 60);
    assert.equal(f.calls.review, 1); assert.equal(f.calls.answer, 1);
    assert.equal(f.frames.at(-1).checks, 'done');
    assert.equal(f.driver.messages[0]?.pass, true, 'unchanged answer contract passes beyond the old driver window');
  } finally { f.cleanup(); }
});

test('driver remains receptive after its old twelve-minute margin', () => {
  const f = robot();
  f.emit({ type: 'installation-finish', connection: 'verified', files: 'skipped', answerReceipt: null, checks: 'checking' });
  f.setTime(13 * 60_000);
  assert.equal(f.driver.done, false, 'reached old driver deadline without inventing a pass');
  assert.deepEqual(f.messages, []);
});

test('driver allows the final health request its full transport budget', () => {
  const f = robot();
  f.emit({ type: 'installation-finish', connection: 'verified', files: 'skipped', answerReceipt: null, checks: 'checking' });
  // /health: 20 s; authenticated documents: 60 s + 2 s retry wait + 60 s.
  f.setTime(30 * 60_000 + 142_000);
  assert.equal(f.driver.done, false, 'in-flight final readiness call is not cut off');
  assert.deepEqual(f.messages, []);
});

for (const options of [{ pending: false }, { note: false }, { note: false, pending: false }, { offline: true }, { staleNote: true }, { cited: false }]) {
  test('no false answer or hidden failure after reaching checker: ' + JSON.stringify(options), async () => {
    const f = await fixture(options);
    try {
      const result = await f.check();
      assert.ok(f.calls.health > f.before, 'authenticated checking decision reached');
      assert.equal(f.calls.review, 0);
      assert.equal(f.frames.at(-1).checks, 'timeout');
      assert.equal(f.frames.at(-1).answerReceipt, null);
      assert.ok(result.pendingItems.includes('first-answer'));
      assert.equal(f.now, options.offline || options.staleNote ? 610_000 : options.cited === false ? 660_000 : 600_000);
      assert.equal(f.calls.answer, options.cited === false ? 1 : 0, 'only a ready bound note can be asked');
      assert.equal(f.driver.messages[0]?.pass, false, 'pending never passes the real driver');
    } finally { f.cleanup(); }
  });
}

test('a healthy but permanently queued load remains bounded and explicitly unconfirmed', async () => {
  const f = await fixture({ readyAt: 1_900_000 });
  try {
    await f.check();
    assert.equal(f.now, 1_800_000);
    assert.ok(f.calls.health - f.before > 60 && f.calls.health - f.before <= 180, 'extended polls really ran');
    assert.equal(f.frames.at(-1).checks, 'timeout');
    assert.equal(f.calls.answer, 0); assert.equal(f.calls.review, 0);
    assert.equal(f.driver.messages[0]?.pass, false);
  } finally { f.cleanup(); }
});

test('identity changes during the extended wait stop before any late proof', async () => {
  const f = await fixture({ changed: true });
  try {
    await assert.rejects(() => f.check(), /INSTALLER_RECORD_CHANGED/);
    assert.equal(f.now, 610_000, 'extended identity decision reached');
    assert.equal(f.calls.review, 0); assert.equal(f.calls.answer, 0);
    assert.ok(f.frames.every(frame => frame.answerReceipt === null));
  } finally { f.cleanup(); }
});

test('closing during the extended wait releases promptly without another request', async () => {
  const f = await fixture();
  try {
    await f.check({ cancelled: () => f.now >= 610_250 });
    assert.equal(f.now, 610_250, 'cancellation slice reached beyond the original deadline');
    assert.equal(f.calls.health - f.before, 61, 'no request after cancellation');
    assert.equal(f.calls.review, 0); assert.equal(f.frames.at(-1).checks, 'timeout');
  } finally { f.cleanup(); }
});

test('finish copy describes the longer bounded wait and background continuation', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), { type: 'boot', run, build: 'fixture', catalog: 'c'.repeat(64),
    catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
    allowedOperations: [{ operation: '2'.repeat(32), view: 'finish', provider: 'brain', mode: 'browser' }],
    readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null, helpNoteVersion: 1,
      certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } }),
  { type: 'installation-finish', run, operation: '2'.repeat(32), hostname: 'brain.example.invalid',
    connection: 'verified', files: 'loading', answerReceipt: null, checks: 'checking', fileCount: null });
  assert.equal(forms.viewKey(state), 'finish', 'real reducer accepted pending finish');
  const html = forms.render(state, flow.solo);
  assert.match(html, /30 minutes/); assert.match(html, /background/);
  assert.doesNotMatch(html, /First answer checked|\b(?:high|medium|low) confidence\b|\d+%/i);
});

async function healthFixture(mutate = () => {}) {
  const { cmdHealth } = await load('brain.mjs');
  const directory = fs.mkdtempSync(path.join(__dirname, 'finishto-health-'));
  const manifest = path.join(directory, 'fixture.json');
  fs.writeFileSync(manifest, JSON.stringify({ manifest_version: 1, client: { slug: 'fixture', display_name: 'Fixture' },
    brain: { version: '0.4.36', domain: 'brain.example.invalid' },
    infrastructure: { cloudflare: { account_id: 'f'.repeat(32), storage: 'd1' } } }));
  const inventory = { version: '0.4.36', vector_drain_mode: 'active', backend: 'd1', rows: [],
    vector_backlog: { pending: 1, upserts: 1, deletes: 0, submitted: 1, oldest_queued_at: 1000 },
    vector_readiness: { ready: false, reason: 'accepted_mutation_processing', expected_vectors: 1, actual_vectors: 0,
      pending: 1, submitted: 1, oldest_queued_at: 1000 } };
  mutate(inventory);
  const calls = [];
  try {
    const result = await cmdHealth(manifest, { durableAdminKeyOnly: true, installerReceipt: true,
      resolveKey: () => 'synthetic-fixture-key', request: async url => {
        calls.push(new URL(url).pathname);
        const body = calls.length === 1 ? { version: '0.4.36', vector_drain_mode: 'active', vector_writer_protocol: 'lease-v1',
          ok: true, status: 'ok', accepting_documents: true } : inventory;
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      } });
    return result;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(calls, ['/health', '/api/admin/brain/documents'], 'real health and authenticated parser reached');
  }
}

test('production health distinguishes recoverable vector work from an unrepairable deficit', async () => {
  const queued = await healthFixture();
  assert.equal(queued.reachable, true); assert.equal(queued.projectionReady, false);
  assert.equal(queued.projectionPending, true, 'coherent queued work grants only more waiting');
  const missing = await healthFixture(v => {
    v.vector_backlog = { pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null };
    Object.assign(v.vector_readiness, { pending: 0, submitted: 0, oldest_queued_at: null, reason: 'vector_count_mismatch' });
  });
  assert.equal(missing.projectionPending, false); assert.equal(missing.projectionReady, false);
});

for (const kind of ['bootstrap', 'excess', 'insufficient', 'malformed', 'unknown-reason', 'wrong-version']) {
  test('production health grants no extra waiting for ' + kind, async () => {
    const result = await healthFixture(v => {
      if (kind === 'bootstrap') v.vector_readiness.reason = 'projection_bootstrap_required';
      if (kind === 'excess') v.vector_readiness.actual_vectors = 2;
      if (kind === 'insufficient') v.vector_readiness.expected_vectors = 2;
      if (kind === 'malformed') delete v.vector_backlog.pending;
      if (kind === 'unknown-reason') v.vector_readiness.reason = 'not-a-receipt';
      if (kind === 'wrong-version') v.version = '0.4.35';
    }).catch(error => {
      // Mismatched Worker generations are rejected before the projection path.
      if (kind !== 'wrong-version') throw error;
      assert.match(error.message, /did not match/);
      return null;
    });
    if (kind === 'wrong-version') assert.equal(result, null);
    else {
      assert.equal(result.projectionPending, false, 'real authenticated parser rejected extra waiting');
      assert.notEqual(result.projectionReady, true);
    }
  });
}

test('an accepted provider mutation with no remaining outbox row may still finish in the background', async () => {
  const result = await healthFixture(v => {
    v.vector_backlog = { pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null };
    Object.assign(v.vector_readiness, { pending: 0, submitted: 0, oldest_queued_at: null });
  });
  assert.equal(result.projectionPending, true); assert.equal(result.projectionReady, false);
});
