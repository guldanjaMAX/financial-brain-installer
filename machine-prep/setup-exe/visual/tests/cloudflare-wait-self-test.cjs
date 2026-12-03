'use strict';
// Offline source/production-renderer regression. No browser, CLI, subprocess or network.
// The companion native test executes the actual WinForms path on MAIN's Windows host.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = JSON.parse(read('ui/flow.json'));

test('Wrangler start acknowledges the existing Cloudflare wait page before any native overlay', () => {
  const provider = read('source/setup-exe/ProviderSurface.cs');
  const host = read('source/setup-exe/VisualHost.cs');
  const broker = read('source/setup-exe/SetupBroker.cs');
  let reached = 0;
  assert.ok(broker.includes('await provider.StartAsync(current)'), 'broker actually reaches Wrangler start'); reached++;
  assert.ok(provider.includes('return ActivateAsync(operation, null, true);'), 'start actually passes no URL'); reached++;
  assert.ok(provider.includes('await window.OpenAsync(uri, lease.Capability, lease.Lifetime.Token)'), 'real provider window reached'); reached++;
  const start = host.indexOf('public Task OpenAsync(Uri uri, ProviderCapability capability, CancellationToken cancellation)');
  const overlay = host.indexOf('surface = new TableLayoutPanel', start);
  assert.ok(start > 0 && overlay > start, 'native overlay decision exists'); reached++;
  const beforeOverlay = host.slice(start, overlay);
  const keepPage = /if \(capability.Mode == "browser" && capability.View == "cloudflare" && uri == null\)\s*\{\s*(?:\/\/[^\n]*\n\s*)*done.TrySetResult\(true\);\s*return;\s*\}/.exec(beforeOverlay);
  assert.ok(keepPage, 'missing Cloudflare no-URL acknowledgement before the native overlay');
  assert.ok(beforeOverlay.indexOf('cancellation.ThrowIfCancellationRequested();') < keepPage.index);
  assert.ok(beforeOverlay.indexOf('foreground = SetupForeground.ForWindow(host);') < keepPage.index);
  assert.ok(keepPage.index < beforeOverlay.indexOf('host.Controls.Add(surface)'), 'no recovery overlay added first');
  assert.equal(reached, 4, 'all production handoff decisions were located');
});

const run = '1'.repeat(32), lease = '2'.repeat(32), operation = '3'.repeat(32);
const request = '4'.repeat(32), binding = 'a'.repeat(64);
function waiting() {
  let state = forms.initial();
  const receive = message => { state = forms.reduce(state, message); assert.equal(state.fault, null); };
  receive({ type: 'boot', run, build: 'fixture-build', catalog: binding,
    catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
  receive({ type: 'clock', now: 1000 });
  receive({ v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: binding, nextSeq: 1 });
  receive({ type: 'operations', run, allowedOperations: [{ operation, view: 'cloudflare', provider: 'cloudflare', mode: 'browser' }] });
  receive({ type: 'view', run, key: 'cloudflare-open', workTick: 1000 });
  receive({ v: 2, type: 'operation-open', run, lease, seq: 1, request, operation,
    provider: 'cloudflare', mode: 'browser', binding });
  assert.equal(state.operation.operation, operation, 'bound operation actually opened');
  assert.equal(forms.viewKey(state), 'cloudflare-wait');
  return state;
}

test('the real wait renderer retains its heading, live status and bound browser/cancel controls', () => {
  const state = waiting(), html = forms.render(state, flow.solo);
  assert.match(html, /Opening Cloudflare sign-in in your browser/);
  assert.match(html, /id="provider-live" role="status" aria-live="polite"/);
  assert.match(html, /data-action="reopen"[^>]*>Open browser again/);
  assert.match(html, /data-action="copy-link"[^>]*>Copy link/);
  assert.match(html, /data-action="cancel"[^>]*>Cancel this step/);
  let controls = 0;
  for (const action of ['reopen', 'copy-link', 'cancel']) {
    const message = forms.actionMessage(state, action, new Map(), '5'.repeat(32));
    assert.deepEqual(message, { type: 'provider-control', operation, request, binding, action });
    const next = forms.reduce(state, message);
    assert.deepEqual(next.outbox, message); controls++;
    assert.equal(next.operation.operation, operation);
    assert.equal(next.proof, null, 'a UI control never grants sign-in proof');
  }
  assert.equal(controls, 3);
});

test('only the bound result leaves the wait page; cancellation never reports verified', () => {
  const state = waiting();
  const result = { v: 2, type: 'operation-result', run, lease, request, operation, binding,
    result: 'verified', reason: 'none' };
  assert.equal(forms.reduce(state, { ...result, binding: 'b'.repeat(64) }).operation, state.operation,
    'wrong proof reaches the active operation and cannot finish it');
  const verified = forms.reduce(state, result);
  assert.equal(verified.operation, null);
  assert.equal(verified.view, 'foreground-return');
  const cancelled = forms.reduce(state, { ...result, result: 'cancelled', reason: 'cancelled' });
  assert.equal(cancelled.operation, null);
  assert.equal(cancelled.view, 'provider-paused');
  assert.equal(cancelled.cloudflareIssue, 'cancelled');
});
