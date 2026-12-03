const assert = require('node:assert/strict');
const { test } = require('node:test');
const forms = require('../ui/setup-forms.js');
const app = require('../ui/app.js');
const flow = require('../ui/flow.json');
const { solo } = flow;

const run = '1'.repeat(32);
const operation = '2'.repeat(32);
const answerReceipt = '3'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed account costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', answerReceipt: null };

test('the Finish screen names each outstanding check and lets the owner open the Brain', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), finish);
  assert.equal(forms.viewKey(state), 'finish');
  const page = forms.render(state, solo);
  assert.match(page, /Your Brain is reachable/);
  assert.match(page, /First files are still loading\./);
  assert.match(page, /The first answer check is waiting for Claude\./);
  assert.match(page, /Pending: /);
  assert.match(page, /data-action="finish-connect-claude"[^>]*>Connect Claude</);
  assert.doesNotMatch(page, /\.(cmd|ps1)\b|data-action="finish-connect-google"/i);
  assert.doesNotMatch(page, /Your first answer is checked/);
  assert.match(page, /See your Brain in the browser/);
});

test('an installation finish cannot claim an answer receipt the owner has not checked', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), { ...finish, answerReceipt });
  assert.notEqual(forms.viewKey(state), 'finish');
});

test('Finish shows the active model without treating the Private built-in model as unfinished setup', () => {
  const initial = forms.reduce(forms.initial(), boot);
  const complete = { ...finish, connection: 'verified', google: 'verified' };
  const variants = [
    ['built-in', null, 'Private built-in model (you can switch to Claude in Settings)'],
    ['built-in', 'deferred', 'Private built-in model (you can switch to Claude in Settings)'],
    ['paid-requested', 'deferred', 'Private built-in model (you can switch to Claude in Settings)'],
    ['paid-requested', 'verified', 'Claude by Anthropic'],
  ];
  for (const [answerModel, modelState, label] of variants) {
    const state = forms.reduce({ ...initial, approvedChoices: { answerModel }, modelState }, complete);
    const page = forms.render(state, solo);
    assert.ok(page.includes(`Answers: ${label}</p>`));
    assert.doesNotMatch(page, /Still to do|Turn on Claude answers/);
  }
});

test('Finish reopens only the selected pending connection with the current Finish proof', () => {
  const initial = forms.reduce(forms.initial(), boot);
  const state = forms.reduce(initial, { ...finish, google: 'pending', claudeAction: 'sign-in' });
  assert.match(forms.render(state, solo), /data-action="finish-connect-google"[^>]*>Connect Google</);
  for (const provider of ['claude', 'google']) {
    const click = forms.actionMessage(state, `finish-connect-${provider}`);
    assert.deepEqual(click, { type: 'finish-reconnect', operation, provider });
    assert.equal(forms.reduce(state, { ...click, operation: answerReceipt }), state);
    const opening = forms.reduce(state, click);
    assert.deepEqual(opening.outbox, click);
    assert.equal(forms.reduce(opening, click).outbox, null);
    const retry = forms.reduce(opening, { ...click, type: 'finish-reconnect-unavailable' });
    assert.equal(retry.reconnect, null);
    assert.match(forms.render(retry, solo), new RegExp((provider === 'google' ? 'Google' : 'Claude') + ' did not finish connecting'));
    const started = forms.reduce(opening, { ...click, type: 'finish-reconnect-started' });
    // Both finish connections retain a retryable Finish proof and bypass preparation.
    assert.equal(forms.viewKey(started), provider === 'claude' ? 'connect-claude' : 'google-open');
    assert.equal(started.finishedConnection?.proof.operation ?? null, operation);
    assert.equal(started.proof, null);
    assert.equal(forms.actionMessage(started, `finish-connect-${provider}`), null);
  }
  const complete = forms.reduce(initial, { ...finish, connection: 'verified', google: 'verified' });
  assert.doesNotMatch(forms.render(complete, solo), /Still to do/);
  assert.equal(forms.actionMessage(complete, 'finish-connect-claude'), null);
});

test('live progress counts checked milestones, including the early Claude handoff', () => {
  const early = app.journey(flow, { completed: [] }, 'claude-wait', null);
  assert.deepEqual([early.phase, early.done], [0, 0]);
  const approvals = app.journey(flow, { completed: ['tools', 'kit'] }, 'cloudflare-wait', null);
  assert.deepEqual([approvals.phase, approvals.done], [1, 1]);
  const complete = flow.steps.map(step => step.id);
  assert.equal(app.journey(flow, { completed: complete }, 'await-answer', null).done, 2);
  const googlePending = { proof: { type: 'installation-finish', connection: 'verified', google: 'pending' } };
  assert.equal(app.journey(flow, { completed: complete }, 'finish', googlePending).done, 1);
  const checked = { verifiedAnswer: answerReceipt, proof: { kind: 'finish', answerReceipt } };
  assert.equal(app.journey(flow, { completed: complete }, 'finish', checked).done, 3);
});

test('wait screens keep browser recovery available and leave passive waits without a primary button', () => {
  const initial = forms.reduce(forms.initial(), boot);
  for (const view of ['opening', 'create', 'first-files', 'finish-wait', 'claude-checking']) {
    assert.doesNotMatch(forms.render({ ...initial, view }, solo), /class="primary"/);
  }
  const browser = { view: 'cloudflare', mode: 'browser', operation, request: run, binding: '4'.repeat(64) };
  const page = forms.render({ ...initial, operation: browser }, solo);
  // 18q item 8: while the owner is in the browser the reopen control is secondary (no primary while waiting).
  assert.match(page, /class="secondary" data-action="reopen"[^>]*>Open browser again</);
  assert.doesNotMatch(page, /data-action="help-panel"|\b8976\b/);
});


test('Finish adds one Google loading line only after Google is verified', () => {
  const initial = forms.reduce(forms.initial(), boot);
  const verified = forms.reduce(initial, { ...finish, google: 'verified' });
  const pending = forms.reduce(initial, { ...finish, google: 'pending', claudeAction: 'sign-in' });
  assert.equal(forms.viewKey(verified),'finish');
  assert.match(forms.render(verified,solo),/Your selected Google email, calendar and files are loading in the background\./);
  assert.doesNotMatch(forms.render(pending,solo),/Your selected Google email, calendar and files are loading/);
});
