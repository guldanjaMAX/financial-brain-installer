'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = process.env.JOURNEYFIX_SOURCE || path.resolve(__dirname, '../source/setup-exe');
const load = name => {
  const module = {exports: {}};
  new Function('module', fs.readFileSync(path.join(source, name), 'utf8'))(module);
  return module.exports;
};
const outcomes = ['invalid', 'invalid-keys', 'unavailable', 'provider-conflict', 'environment-conflict',
  'deploy-failed', 'deploy-uncertain', 'save-failed', 'interrupted'];

// Exercise the supplied TEST driver and continuation, with no browser, CLI, timers or network.
// Unlike the older continuation fixture, absent buttons/inputs really are absent.
function fixture() {
  const frames = [], clicks = [], receivers = [], queried = [];
  const buttons = new Set(['matched']);
  const fields = ['figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck'];
  const preview = {type: 'answer-preview', run: 'r', binding: 'b', answerReceipt: 'a', sourceReceipt: 's',
    ...Object.fromEntries(fields.map(key => [key, key + ' synthetic evidence']))};
  const inputs = Object.fromEntries(['bankEnvironment', 'bankClientId', 'bankSecret', 'bankRegistered'].map(id =>
    [id, {type: id === 'bankRegistered' ? 'checkbox' : 'text', value: '', dispatchEvent() {}}]));
  const api = {SetupTestJourney: load('setup-test-journey.js'), Date: {now: () => 1}, Event: class {},
    setInterval() {return 1;}, clearInterval() {}, chrome: {webview: {
      addEventListener(_, fn) {receivers.push(fn);}, postMessage(message) {frames.push(message);}}},
    document: {addEventListener() {}, querySelectorAll() {return [];}, querySelector(selector) {
      queried.push(selector);
      if (selector === '#screen') return {innerText: fields.map(key => preview[key]).join('\n')};
      const button = selector.match(/^button\[data-action="([^"]+)"\]$/)?.[1];
      if (button) return buttons.has(button) ? {disabled: false, closest() {return null;},
        click() {clicks.push(button);}} : null;
      return selector.startsWith('#') ? inputs[selector.slice(1)] ?? null : null;
    }}};
  const driver = load('setup-test-driver.js').start({accountId: 'f'.repeat(32), slug: 'synthetic', continuation: true}, api);
  const emit = message => receivers.forEach(fn => fn({data: message}));
  const show = (...actions) => {buttons.clear(); actions.forEach(action => buttons.add(action));};
  function matched() {
    emit({type: 'event', event: {step: 'sources'}});
    emit({type: 'prompt', key: 'answer.check', request: 'q', run: 'r', binding: 'b',
      context: {answerReceipt: 'a', sourceReceipt: 's'}});
    emit(preview); driver.tick(); driver.tick();
    assert.deepEqual(clicks, ['matched'], 'actual bound five-part card decision reached');
    emit({type: 'consumed', request: 'q'});
    show('finish-open-bank');
    emit({type: 'installation-finish', operation: 'finish', connection: 'verified', files: 'indexed',
      answerReceipt: 'a', checks: 'done'});
    driver.tick();
    assert.equal(clicks.at(-1), 'finish-open-bank', 'actual post-card bank action reached');
  }
  function entry() {
    show('bank-keys-save');
    emit({type: 'bank-keys-ready', operation: 'finish', environment: 'sandbox', environmentLocked: false, registered: false});
    driver.tick();
    assert.deepEqual(frames.at(-1), {type: 'setup-test-bank-values', operation: 'finish'}, 'value request reached');
  }
  function values(operation = 'finish') {
    const message = {type: 'setup-test-bank-values', operation, clientId: 'synthetic-client', secret: 'synthetic-value'};
    emit(message); return message;
  }
  return {frames, clicks, inputs, queried, driver, emit, show, matched, entry, values};
}

test('reached locked production environment preserves its failure without requesting or saving values', () => {
  const f = fixture(); f.matched();
  f.emit({type: 'bank-keys-ready', operation: 'finish', environment: 'production', environmentLocked: true});
  f.driver.tick();
  assert.deepEqual(f.frames, [{type: 'setup-test-journey-stop', reason: 'bank-environment-locked'}]);
  assert.equal(f.clicks.includes('bank-keys-save'), false);
});

test('reached missing input preserves its failure and clears transient values', () => {
  const f = fixture(); f.matched(); f.entry(); delete f.inputs.bankSecret;
  const message = f.values(); f.driver.tick();
  assert.ok(f.queried.includes('#bankSecret'), 'missing input decision reached');
  assert.equal(f.frames.at(-1).reason, 'bank-inputs-missing');
  assert.equal(message.clientId, null); assert.equal(message.secret, null);
  assert.equal(f.inputs.bankClientId.value, ''); assert.equal(f.clicks.includes('bank-keys-save'), false);
});

for (const outcome of [...outcomes, 'synthetic private detail']) test('reached bank result is diagnosed safely: ' +
  (outcomes.includes(outcome) ? outcome : 'unknown'), () => {
  const f = fixture(); f.matched(); f.entry(); f.values(); f.driver.tick();
  assert.equal(f.clicks.at(-1), 'bank-keys-save', 'real TEST save action reached');
  f.emit({type: 'bank-keys-result', operation: 'finish', outcome}); f.driver.tick();
  assert.deepEqual(f.frames.at(-1), {type: 'setup-test-journey-stop',
    reason: 'bank-result:' + (outcomes.includes(outcome) ? outcome : 'unlisted')});
  assert.equal(f.frames.some(message => message.type === 'setup-test-journey-probe'), false);
  assert.doesNotMatch(JSON.stringify(f.frames), /synthetic private detail|synthetic-value/);
});

test('successful post-card continuation still saves, returns, starts and probes once', () => {
  const f = fixture(); f.matched(); f.entry(); const message = f.values();
  f.driver.tick(); f.driver.tick(); assert.equal(message.secret, null);
  f.emit({type: 'bank-keys-result', operation: 'finish', outcome: 'saved'});
  f.show('bank-keys-later'); f.driver.tick(); f.show('finish-start');
  f.driver.tick(); f.driver.tick(); f.driver.tick();
  assert.deepEqual(f.clicks, ['matched', 'finish-open-bank', 'bank-keys-save', 'bank-keys-later', 'finish-start']);
  assert.deepEqual(f.frames.at(-1), {type: 'setup-test-journey-probe', operation: 'finish'});
  assert.equal(f.frames.filter(message => message.type === 'setup-test-journey-probe').length, 1);
  assert.equal(f.frames.some(message => message.type === 'setup-test-journey-stop'), false);
});

test('stale value operation cannot save after the real current-operation request', () => {
  const f = fixture(); f.matched(); f.entry(); f.values('stale'); f.driver.tick();
  assert.equal(f.frames.at(-1).type, 'setup-test-bank-values');
  assert.equal(f.clicks.includes('bank-keys-save'), false);
});

test('sources is an engine step; folder review is allowed, other source review has a different stop', () => {
  for (const sourceId of ['folder', 'gmail']) {
    const f = fixture(); f.show('approve');
    f.emit({type: 'event', event: {step: 'sources'}});
    f.emit({type: 'prompt', key: 'source.review', request: 'review', context: {sourceId}});
    f.driver.tick(); f.driver.tick();
    if (sourceId === 'folder') {
      assert.deepEqual(f.clicks, ['approve']); assert.deepEqual(f.frames, []);
    } else {
      assert.equal(f.frames[0].reason, 'prompt:source.review:at:sources'); assert.deepEqual(f.clicks, []);
    }
  }
});

test('native TEST stop handler preserves only the closed bank reason vocabulary', () => {
  const host = fs.readFileSync(path.join(source, 'VisualHost.cs'), 'utf8');
  const branch = host.slice(host.indexOf('if(type=="setup-test-journey-stop")'),
    host.indexOf('if(type=="setup-test-journey-probe")'));
  assert.ok(branch.includes('ControlJson.Fields(message,"type","reason")'), 'actual native stop handler found');
  assert.match(branch, /ControlJson\.Enum\(reason,/);
  for (const code of ['bank-environment-locked', 'bank-inputs-missing', ...outcomes.map(outcome => 'bank-result:' + outcome), 'bank-result:unlisted'])
    assert.ok(branch.includes('"' + code + '"'), code);
  assert.match(branch, /reason="journey-ui-failed"/);
  assert.match(branch, /Complete\(false,"",reason\)/);
});
