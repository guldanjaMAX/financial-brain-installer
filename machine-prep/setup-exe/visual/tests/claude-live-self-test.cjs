'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const forms = require('../ui/setup-forms.js');
const { solo } = require('../ui/flow.json');
const { validateMessage } = require('../contracts/reference.cjs');

const run = '1'.repeat(32), lease = '2'.repeat(32), operation = '3'.repeat(32);
const request = '4'.repeat(32), actionId = '5'.repeat(32), binding = 'a'.repeat(64);
const wire = { v: 2, run, lease };
const open = { ...wire, type: 'operation-open', operation, request, binding, seq: 1, provider: 'claude', mode: 'browser' };
const render = state => forms.render(state, solo);

function launch() {
  let state = { ...forms.initial(), boot: { run }, lease, nextSeq: 1, view: 'working' };
  state = forms.reduce(state, { type: 'operations', run, allowedOperations: [{ view: 'claude', operation, provider: 'claude', mode: 'browser' }] });
  state = forms.reduce(state, { type: 'view', run, key: 'claude-open', workTick: 1 });
  assert.equal((render(state).match(/data-action="provider"/g) ?? []).length, 1);
  assert.match(render(state), /Connect Claude/);
  const click = { type: 'provider-open', operation };
  state = forms.reduce(state, click);
  assert.deepEqual(state.outbox, click);
  return forms.reduce(state, open);
}

const phase = (state, step, id = actionId) => forms.reduce(state, { type: 'claude-attempt', run, operation, actionId: id, step });

test('browser close and timeout use attempt-bound actions in Setup', () => {
  let state = phase(launch(), 'browser');
  assert.match(render(state), /I closed the browser/);
  const closed = forms.actionMessage(state, 'claude-closed');
  assert.deepEqual(closed, { type: 'claude-action', operation, actionId, action: 'closed' });
  assert.deepEqual(forms.reduce(state, closed).outbox, closed);
  state = phase(state, 'closed', request);
  assert.match(render(state), /Connect Claude/);
  assert.equal(forms.reduce(state, closed).outbox, null);
  state = phase(state, 'timeout');
  assert.match(render(state), /took too long/);
  const retry = forms.actionMessage(state, 'claude-retry');
  assert.deepEqual(retry, { type: 'claude-action', operation, actionId, action: 'retry' });
  assert.deepEqual(forms.reduce(state, retry).outbox, retry);
});

test('failure and malformed output never produce a sign-in tick', () => {
  const state = phase(launch(), 'failed');
  assert.match(render(state), /Claude not connected yet/);
  assert.match(render(state), /Connect Claude/);
  assert.match(render(state), /Continue without it/);
  assert.doesNotMatch(render(state), /Claude is signed in/);
  assert.equal(forms.reduce(state, { type: 'claude-attempt', run, operation, actionId, step: 'failed', output: 'provider' }).fault, 'protocol');
});

test('verified sign-in stays visible during the check and the checkup has its own result', () => {
  let state = forms.reduce(launch(), { ...wire, type: 'operation-result', operation, request, binding, result: 'verified', reason: 'none' });
  assert.match(render(state), /Claude is signed in/);
  const status = (operation, state, workTick) => ({ ...wire, type: 'status', operation, state, reason: 'none', workTick });
  state = forms.reduce(state, status('doctor', 'running', 2));
  assert.match(render(state), /Checking Claude/);
  assert.match(render(state), /Claude is signed in/);
  state = forms.reduce(state, status('doctor', 'verified', 3));
  assert.match(render(state), /Claude checkup passed/);
  assert.equal(forms.reduce(state, status('doctor', 'running', 2)).view, state.view);
});

test('an already signed-in client skips the button, and a failed checkup offers help', () => {
  let state = { ...forms.initial(), boot: { run }, lease, nextSeq: 1, view: 'working' };
  const status = (operation, state, workTick) => ({ ...wire, type: 'status', operation, state, reason: state === 'failed' ? 'failed' : 'none', workTick });
  state = forms.reduce(state, status('claude', 'verified', 1));
  assert.match(render(state), /Claude is signed in/);
  assert.doesNotMatch(render(state), /data-action="provider"/);
  state = forms.reduce(state, status('doctor', 'verified', 2));
  assert.doesNotMatch(render(state), /Claude checkup passed/);
  state = forms.reduce(state, status('doctor', 'running', 3));
  state = forms.reduce(state, status('doctor', 'failed', 4));
  assert.match(render(state), /Claude checkup could not finish/);
  assert.match(render(state), /Get help/);
});

test('browser retry belongs to trusted page traffic and accepts only fixed actions', () => {
  const request = { type: 'claude-action', operation, actionId, action: 'retry' };
  assert.equal(validateMessage(request, { channel: 'page', pageVerified: true }).ok, true);
  assert.equal(validateMessage(request, { channel: 'control' }).ok, false);
  assert.equal(validateMessage({ ...request, action: 'approve' }, { channel: 'page', pageVerified: true }).ok, false);
});

test('the native operation is visible before browser authorization and can be deferred without opening it', () => {
  let state = { ...forms.initial(), boot: { run }, lease, nextSeq: 1, view: 'working' };
  state = forms.reduce(state, { type: 'operations', run, allowedOperations: [{ view: 'claude', operation, provider: 'claude', mode: 'browser' }] });
  state = forms.reduce(state, { type: 'view', run, key: 'claude-open', workTick: 1 });
  state = forms.reduce(state, open);
  assert.equal(forms.viewKey(state), 'claude-open');
  assert.match(render(state), /data-action="claude-defer"/);
  const command = forms.actionMessage(state, 'claude-defer');
  assert.deepEqual(command, { type: 'provider-control', operation, request, binding, action: 'cancel' });
  assert.deepEqual(forms.reduce(state, command).outbox, command);
  const choice = forms.reduce(state, { type: 'provider-open', operation });
  assert.equal(forms.viewKey(choice), 'claude-wait');
  assert.equal(choice.outbox.type, 'provider-open');
  state = forms.reduce(state, { ...wire, type: 'operation-result', operation, request, binding, result: 'cancelled', reason: 'cancelled' });
  state = forms.reduce(state, { ...wire, type: 'lease-ready', nextSeq: 2 });
  assert.equal(state.nextSeq, 2);
  assert.equal(state.view, 'working');
  assert.equal(state.claudeSignedIn, false);
});
