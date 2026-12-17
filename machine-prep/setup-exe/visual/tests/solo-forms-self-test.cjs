'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ui = process.env.SETUP_SOLO_BASELINE === '1' && process.env.SETUP_SOLO_BASELINE_UI ?
  path.resolve(process.env.SETUP_SOLO_BASELINE_UI) : path.join(__dirname, '../ui');
const progress = require(path.join(ui, 'app.js'));
const flow = require(path.join(ui, 'flow.json'));

function event(step, seq = 1) {
  const screen = flow.screens[step];
  return {
    protocol: 1, seq, id: 'progress', phase: screen.phase, step, minutes: screen.minutes,
    state: screen.state, message: screen.message, completed: screen.previewCompleted,
    actions: screen.actions
  };
}

if (process.env.SETUP_SOLO_BASELINE !== '1') {
  const forms = require('../ui/setup-forms.js');
  const mapping = require('./solo-screen-coverage.json');
  const id = index => index.toString(16).padStart(32, '0');
  const digest = index => index.toString(16).padStart(64, '0');
  const ids = { run: id(1), lease: id(2), account: id(3), alternate: id(4), auth: id(5), option: id(6),
    file: id(7), plan: id(8), google: id(9), finish: id(10), answer: id(11), source: id(12), help: id(13) };
  const { run, lease } = ids;
  const costRevision = digest(1);
  const scopeDigest = digest(2);
  const boot = {
    type: 'boot', run, build: 'fixture-build', catalog: digest(3),
    catalogue: {
      promptKeys: Object.keys(flow.solo).filter(key => key.includes('.')),
      disclosures: [{ digest: costRevision, text: 'Reviewed usage costs' }, { digest: scopeDigest, text: 'Reviewed scope including subfolders' }],
      doctorStates: [{ stateId: 'finish-check', toolVersion: 'fixture-version', instruction: 'Review the tool check.', action: 'Finish the tool check' }],
      reasons: [{ id: 'none', text: 'Setup checked the result.' }, { id: 'expired', text: 'This approval expired.' }]
    },
    allowedOperations: [{ operation: ids.plan, view: 'plan', provider: 'cloudflare', mode: 'browser' },
      { operation: ids.google, view: 'google', provider: 'google', mode: 'browser' },
      { operation: ids.finish, view: 'finish', provider: 'brain', mode: 'browser' }],
    readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
      helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed subscription and usage costs'] }
  };
  const wire = (type, props) => ({ v: 2, type, run, lease, ...props });
  const prompt = (key, context, options = {}) => wire('prompt', {
    seq: 1, request: id(20), key, revision: 1, binding: digest(8), context, ...options
  });
  const values = fields => new Map(Object.entries(fields ?? {}));
  const checkedAnswer = { type: 'answer-preview', run, binding: digest(8), answerReceipt: ids.answer,
    sourceReceipt: ids.source, question: 'What was revenue?', figurePeriod: 'Fixture amount in fixture period',
    coverage: 'Approved source and period', gaps: 'Check for missing records', estimates: 'No estimated amounts', sourceCheck: 'Compare the cited record' };
  const sourceState = { sourceId: 'folder', selected: true, phase: 'checked', accepted: 2, stored: 2,
    queryVisible: 2, coverage: { from: '2026-01-01', through: '2026-01-31' }, remaining: 0, reasonCode: null };

  function drive(bootMessage = boot) {
    let state = forms.initial();
    let decisions = 0;
    const output = [];
    function dispatch(message) {
      decisions++;
      state = forms.reduce(state, message);
      if (state.outbox) output.push(state.outbox);
      return state;
    }
    function act(action, fields, request = id(21)) {
      if (action==='collect') {
        for (let i=state.collection.step ?? 0;i<4;i++) act('decision-next',fields);
      }
      const message = forms.actionMessage(state, action, values(fields), request);
      assert.ok(message, `mapped ${action}`);
      return dispatch(message);
    }
    function consumed(outcome = 'accepted', patch = {}) {
      const { seq, request } = state.pending;
      dispatch(wire('consumed', { seq, request, outcome, ...patch }));
    }
    function next(key, context, overrides) {
      return dispatch(prompt(key, context, { seq: state.nextSeq, request: id(20 + state.nextSeq), ...overrides }));
    }
    function grant() { dispatch(wire('lease-ready', { nextSeq: state.lastSeq + 1 })); }
    function view(key) { dispatch({ type: 'view', run, key, workTick: 1 }); }
    function open(operation, provider, result = 'verified', patch = {}) {
      const active = wire('operation-open', { seq: state.nextSeq, request: id(60 + state.nextSeq), operation,
        provider, binding: digest(17), mode: 'browser' });
      dispatch(active);
      dispatch(wire('operation-result', { operation, request: active.request, binding: active.binding, result,
        reason: result === 'verified' ? 'none' : 'expired', ...patch }));
    }
    dispatch({ type: 'clock', now: 0 });
    dispatch(bootMessage);
    dispatch(wire('hello-ack', { build: boot.build, catalog: boot.catalog, nextSeq: 1 }));
    return { dispatch, act, consumed, next, grant, output, view, open, get state() { return state; },
      get decisions() { return decisions; }, render: () => forms.render(state, flow.solo) };
  }

  const localChoices = { displayName: 'Client Brain', slug: 'client-brain', ocr: 'false', folderMode: 'skip', answerModel: 'built-in' };
  function review(d, fields = localChoices) {
    d.next('setup.welcome', { scopeDigest });
    d.act('approve');
    d.consumed();
    d.grant();
    d.act('collect', fields);
    const submittedChoices = d.output.at(-1).choices;
    d.next('choices.review', { choices: submittedChoices, scopeDigest, costRevision });
    return submittedChoices;
  }
  function accounts(d, accountId = ids.account, authAttempt = ids.auth) {
    d.next('cloudflare.account', { authAttempt, page: 1, totalPages: 2,
      choices: [{ id: ids.option, label: 'Owner account', accountId }] });
    d.act('submit', { account: ids.option });
    d.consumed();
    d.grant();
  }
  const paidContext = { authAttempt: ids.auth, accountId: ids.account, label: 'Owner account', costRevision };

  test('the model radios default to Claude and review preserves the chosen model', () => {
    for (const [answerModel, label] of [['paid-requested', 'Claude by Anthropic'], ['built-in', 'Private built-in answers']]) {
      const d = drive();
      d.next('setup.welcome', { scopeDigest }); d.act('approve'); d.consumed(); d.grant();
      d.act('decision-next',localChoices); d.act('decision-next',localChoices);
      const choices = d.render();
      assert.match(choices, /<legend>Answers<\/legend>/);
      assert.match(choices, /type="radio" name="answerModel" value="paid-requested"[^>]* checked>/);
      assert.match(choices, /type="radio" name="answerModel" value="built-in"[^>]*>/);
      assert.doesNotMatch(choices, /value="built-in"[^>]* checked>/);
      d.act('collect', { ...localChoices, answerModel });
      const submitted = d.output.at(-1).choices;
      assert.equal(submitted.answerModel, answerModel);
      d.next('choices.review', { choices: submitted, scopeDigest, costRevision });
      assert.ok(d.render().includes(`<dt>Answers</dt><dd>${label}</dd>`));
      d.act('edit'); d.consumed(); d.grant();
      d.act('decision-back',localChoices); d.act('decision-back',localChoices);
      assert.match(d.render(), new RegExp(`value="${answerModel}"[^>]* checked>`));
    }
  });

  test('plan helper reaches the account-bound payment gate without consuming or approving it', () => {
    const d = drive();
    accounts(d);
    d.open(ids.plan, 'cloudflare');
    d.grant();
    d.next('cloudflare.paid', paidContext);
    assert.equal(d.state.pending.key, 'cloudflare.paid');
    const pending = d.state.pending;
    const scope = id(90), request = id(91);
    d.dispatch({ type: 'prework-offer', run, scope, stage: 'cloudflare.paid', hello: 'unknown', result: 'idle', request: null });
    const before = d.decisions;
    d.act('prework-workers-upgrade', {}, request);
    assert.equal(d.decisions, before + 1);
    assert.equal(d.output.at(-1).type, 'prework-action');
    d.dispatch({ type: 'prework-offer', run, scope, stage: 'cloudflare.paid', hello: 'unknown', result: 'opened', request });
    assert.equal(d.state.pending, pending);
    assert.equal(d.state.paid, null);
    assert.match(d.render(), /cannot verify billing/);
    d.act('paid');
    assert.equal(d.output.at(-1).type, 'reply');
    d.consumed();
    assert.equal(d.state.paid.accountId, ids.account, 'green control: original confirmation still works');
  });

  test('v1 control enforces the exact ten fields, fixed copy, sequence and monotonic completions', () => {
    const welcome = event('welcome');
    let checks = 0;
    const verify = value => { checks++; return progress.reduce(flow, null, value); };
    assert.equal(verify(welcome), welcome);
    assert.match(progress.render(flow, welcome), /Your turn/);
    for (const change of [{ extra: true }, { message: 'Untrusted input' }, { seq: 2 }, { actions: [] }]) {
      assert.equal(verify({ ...welcome, ...change }), null);
    }
    assert.equal(checks, 5);
    const kit = event('kit', 2);
    assert.equal(progress.reduce(flow, welcome, kit), kit);
    assert.equal(progress.reduce(flow, kit, { ...event('kit', 3), completed: [] }), kit);
    assert.ok(progress.stepsFor(flow).every(step => step.id !== 'bank'));
  });

  test('boot accepts pinned host metadata and pauses on wrong shape, build, catalogue, run or lease', () => {
    const correct = drive();
    assert.deepEqual(correct.output, [{ type: 'ui-ready', uiVersion: '2', catalog: boot.catalog }]);
    const malformed = drive({ ...boot, trace: 'unexpected' });
    assert.equal(malformed.output.length, 0);
    for (const change of [{ run: id(100) }, { lease: id(101) }, { key: 'raw.prompt' },
      { context: { scopeDigest, extra: 'untrusted marker' } }, { context: { scopeDigest: digest(99) } }, { revision: 0 }, { seq: 2 }]) {
      const d = drive();
      const before = d.decisions;
      d.dispatch(prompt('setup.welcome', { scopeDigest }, change));
      assert.equal(d.decisions, before + 1);
      assert.equal(d.state.fault, 'protocol');
      assert.doesNotMatch(d.render(), /untrusted marker|raw\.prompt/);
    }
    for (const change of [{ build: 'other-build' }, { catalog: digest(99) }]) {
      const started = forms.reduce(forms.initial(), boot);
      const paused = forms.reduce(started, wire('hello-ack', { build: boot.build, catalog: boot.catalog, nextSeq: 1, ...change }));
      assert.equal(paused.fault, 'protocol');
    }
    correct.next('setup.welcome', { scopeDigest });
    assert.equal(correct.state.pending.key, 'setup.welcome');
    assert.match(correct.render(), /Set up my first Brain/);
  });

  test('delegated form payloads preserve explicit false, typed skip and reviewed scope', () => {
    const d = drive();
    const choice = review(d);
    assert.equal(choice.ocr, false);
    assert.deepEqual(choice.folderSelection, { mode: 'skip' });
    assert.match(d.render(), /Add files later/);
    assert.match(d.render(), /public sample note/);
    assert.match(d.render(), /local Claude connection/);
    assert.match(d.render(), /Google or Microsoft/);
    d.act('approve');
    d.consumed();
    d.grant();
    d.next('setup.ocr', { costRevision });
    const before = d.decisions;
    const output = d.output.length;
    d.act('submit');
    assert.equal(d.decisions, before + 1);
    assert.equal(d.output.length, output);
    assert.equal(d.state.error, 'ocr');
    d.act('submit', { ocr: 'false' });
    assert.equal(d.output.at(-1).value, false);
    d.consumed();
    d.grant();
    d.next('folder.skip', {}, { revision: 2 });
    d.act('skip');
    assert.equal(d.output.at(-1).value, true);
    d.consumed();
    d.grant();
    d.next('model.choice', { costRevision });
    d.act('skip');
    assert.equal(d.output.at(-1).value, 'built-in');
  });

  test('native folder results correlate to a request and reveal only the current escaped label', () => {
    const d = drive();
    d.next('setup.welcome', { scopeDigest });
    d.act('approve'); d.consumed(); d.grant();
    for(let step=0;step<4;step++) d.act('decision-next',localChoices);
    d.act('pick-folder');
    assert.deepEqual(d.output.at(-1), { type: 'folder-select', request: id(21), revision: 1 });
    const result = { type: 'folder-result', run, request: id(21), revision: 1, selectionId: ids.file,
      label: '<Folder "name">', outcome: 'selected' };
    const before = d.decisions;
    d.dispatch({ ...result, revision: 2 });
    assert.equal(d.decisions, before + 1);
    assert.equal(d.state.selectedFolder, null);
    d.dispatch(result);
    assert.match(d.render(), /&lt;Folder &quot;name&quot;&gt;/);
    d.act('collect', { ...localChoices, folderMode: 'selected' });
    const current = d.output.at(-1).choices;
    assert.deepEqual(current.folderSelection, { mode: 'selected', selectionId: ids.file });
    d.next('choices.review', { choices: current, scopeDigest, costRevision });
    assert.match(d.render(), /and its subfolders/);
    assert.doesNotMatch(d.render(), /<Folder/);
  });

  function folderChoices(services) {
    const d = drive();
    d.dispatch({ type: 'folder-services', run, services });
    d.next('setup.welcome', { scopeDigest });
    d.act('approve'); d.consumed(); d.grant();
    for(let step=0;step<4;step++) d.act('decision-next',localChoices);
    return d;
  }

  test('each available sync service has a logo, a named card and a path-free picker request', () => {
    for (const [service, name] of [['google-drive', 'Google Drive'], ['dropbox', 'Dropbox'],
      ['onedrive', 'OneDrive'], ['box', 'Box']]) {
      const d = folderChoices([service]);
      assert.match(d.render(), /This PC/);
      assert.match(d.render(), new RegExp(`>${name}<`));
      assert.equal((d.render().match(/class="folder-logo"/g) ?? []).length, 2);
      d.act(`pick-folder-${service}`);
      assert.deepEqual(d.output.at(-1), { type: 'folder-select', request: id(21), revision: 1, service });
      const result = { type: 'folder-result', run, request: id(21), revision: 1,
        selectionId: null, label: null, outcome: 'cancelled' };
      d.dispatch(result);
      assert.equal(d.state.selectedFolder, null);
      d.act('pick-folder');
      assert.deepEqual(d.output.at(-1), { type: 'folder-select', request: id(21), revision: 1 });
    }
  });

  test('the page protocol accepts service IDs and rejects a root supplied by the page', () => {
    const oracle = require('../contracts/reference.cjs');
    const session = { channel: 'page', pageVerified: true };
    const local = { type: 'folder-select', request: id(21), revision: 1 };
    assert.equal(oracle.validateMessage(local, session).ok, true);
    assert.equal(oracle.validateMessage({ ...local, service: 'box' }, session).ok, true);
    assert.equal(oracle.validateMessage({ ...local, service: 'C:\\fixture' }, session).ok, false);
    assert.equal(oracle.validateMessage({ ...local, service: 'box', path: 'C:\\fixture' }, session).ok, false);
  });

  test('missing and signed-out sync providers leave the computer picker as the default', () => {
    const d = folderChoices([]);
    assert.match(d.render(), /This PC/);
    assert.doesNotMatch(d.render(), /pick-folder-(?:google-drive|box|dropbox|onedrive)|offline-note/);
    const count = d.output.length;
    d.dispatch({ type: 'pick-folder', request: id(21), revision: 1, service: 'box' });
    assert.equal(d.output.length, count);
  });

  test('Google Drive card follows detection and carries no offline reminder until selected', () => {
    assert.match(folderChoices(['google-drive', 'box']).render(), /pick-folder-google-drive/);
    assert.doesNotMatch(folderChoices(['box']).render(), /pick-folder-google-drive|offline-note/);
  });

  test('folder service announcements accept only distinct known service IDs', () => {
    for (const services of [['box', 'box'], ['C:\\fixture'], [{ service: 'box', path: 'C:\\fixture' }]]) {
      const d = drive();
      d.dispatch({ type: 'folder-services', run, services });
      assert.equal(d.state.fault, 'protocol');
    }
    const d = drive();
    d.dispatch({ type: 'folder-services', run: id(99), services: ['box'] });
    assert.equal(d.state.fault, 'protocol');
  });

  test('the folder prompt uses the same cards and binds a service request to its pending revision', () => {
    const d = drive();
    d.dispatch({ type: 'folder-services', run, services: ['onedrive'] });
    d.next('folder.select', { selectionId: null, label: null }, { revision: 3 });
    assert.match(d.render(), />OneDrive</);
    d.act('pick-folder-onedrive');
    assert.deepEqual(d.output.at(-1), { type: 'folder-select', request: d.state.pending.request, revision: 3, service: 'onedrive' });
  });

  test('review rejects changed values and edits produce a new unapproved revision', () => {
    const d = drive();
    const original = review(d);
    d.act('edit');
    assert.equal(d.output.at(-1).value, null);
    d.consumed(); d.grant();
    assert.equal(d.state.approvedChoices, null);
    assert.equal(d.state.collection.revision, 2);
    for(let step=4;step>1;step--) d.act('decision-back',localChoices);
    d.act('collect', { ...localChoices, slug: 'client-new' });
    const fresh = d.output.at(-1).choices;
    d.next('choices.review', { choices: fresh, scopeDigest, costRevision }, { revision: 2 });
    assert.match(d.render(), /client-new/);
    const before = d.decisions;
    d.dispatch(forms.submission({ ...d.state.pending, revision: original.revision }, 'approve', true));
    assert.equal(d.decisions, before + 1);
    assert.equal(d.state.error, 'stale');
    d.act('approve'); d.consumed();
    assert.equal(d.state.approvedChoices.revision, 2);
    const changed = drive();
    changed.next('setup.welcome', { scopeDigest }); changed.act('approve'); changed.consumed(); changed.grant();
    changed.act('collect', localChoices);
    changed.next('choices.review', { choices: { ...original, ocr: true }, scopeDigest, costRevision });
    assert.equal(changed.state.fault, 'protocol');
  });

  test('account paging, exact plan-page result, Free and changed account are separate decisions', () => {
    const d = drive();
    const choice = review(d);
    d.act('approve'); d.consumed(); d.grant();
    d.next('cloudflare.account', { authAttempt: ids.auth, page: 1, totalPages: 2,
      choices: [{ id: ids.option, accountId: ids.account, label: 'Owner account' }] });
    const before = d.decisions;
    d.act('submit', { account: ids.alternate });
    assert.equal(d.decisions, before + 1);
    assert.equal(d.state.error, 'account');
    d.act('next');
    assert.equal(d.output.at(-1).action, 'page');
    assert.equal(d.output.at(-1).value, 2);
    d.consumed(); d.grant();
    accounts(d);
    d.view('plan-open');
    d.act('provider', { operation: ids.plan });
    d.open(ids.plan, 'cloudflare'); d.grant();
    d.next('cloudflare.paid', paidContext);
    d.act('paid'); d.consumed(); d.grant();
    assert.equal(d.state.paid.accountId, ids.account);
    d.next('creation.approve', { accountId: ids.account, choicesDigest: digest(8), scopeDigest }, { revision: choice.revision });
    assert.match(d.render(), /Owner account/);
    d.act('decline'); d.consumed('declined'); d.grant();
    accounts(d, ids.alternate, id(70));
    assert.equal(d.state.paid, null);
    d.next('cloudflare.paid', paidContext);
    assert.equal(d.state.fault, 'protocol');
    const free = drive();
    accounts(free); free.open(ids.plan, 'cloudflare'); free.grant();
    free.next('cloudflare.paid', paidContext);
    free.act('free');
    assert.equal(free.output.at(-1).value, null);
    free.consumed('declined');
    assert.equal(free.state.view, 'plan-stop');
    assert.equal(free.state.paid, null);
  });

  test('stale and duplicate approvals and consumed events cannot release or replay a decision', () => {
    const d = drive();
    d.next('connection.preview', { manifestIdentity: digest(12), previewDigest: digest(13),
      summary: [{ changeKind: 'add', targetLabel: 'Expected Brain connection' }] });
    const pending = d.state.pending;
    assert.match(d.render(), /Expected Brain connection/);
    const before = d.decisions;
    for (const changed of [{ binding: digest(11) }, { key: 'connection.replace' }, { request: id(98) }, { run: id(97) },
      { lease: id(96) }, { seq: 2 }, { revision: 2 }]) {
      d.dispatch(forms.submission({ ...pending, ...changed }, 'approve', true));
      assert.equal(d.state.error, 'stale');
    }
    assert.equal(d.decisions, before + 7);
    assert.equal(d.output.length, 1);
    d.consumed();
    assert.equal(d.state.pending, pending);
    d.act('approve');
    assert.equal(d.state.sent, true);
    assert.match(d.render(), /<fieldset disabled>/);
    assert.deepEqual(d.output.at(-1), { ...forms.submission(pending, 'approve', true), type: 'reply' });
    d.act('approve');
    assert.equal(d.output.length, 2);
    d.consumed('accepted', { request: id(99) });
    assert.equal(d.state.pending, pending);
    d.consumed();
    assert.equal(d.state.pending, null);
    d.dispatch(wire('consumed', { seq: pending.seq, request: pending.request, outcome: 'accepted' }));
    assert.equal(d.output.length, 2);
    d.grant();
    d.next('connection.replace', { manifestIdentity: digest(12), previewDigest: digest(14),
      summary: [{ changeKind: 'replace', targetLabel: 'New preview' }] });
    d.dispatch(forms.submission(pending, 'approve', true));
    assert.equal(d.state.error, 'stale');
    d.act('approve');
    assert.equal(d.output.length, 3);
  });

  test('adversarial labels are escaped, rejected inputs and unknown doctor states remain fixed copy', () => {
    const malicious = '\"><img src=x onerror=alert(1)>&';
    const d = drive();
    d.next('cloudflare.account', { authAttempt: ids.auth, page: 1, totalPages: 1,
      choices: [{ id: ids.option, accountId: ids.account, label: malicious }] });
    assert.match(d.render(), /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;&amp;/);
    assert.doesNotMatch(d.render(), /<img/);
    d.act('submit', { account: ids.option }); d.consumed(); d.grant();
    d.next('setup.name', { initial: 'Client Brain' });
    const before = d.decisions;
    const sentinel = ['Bearer', 'a'.repeat(38)].join(' ');
    d.act('submit', { displayName: sentinel });
    assert.equal(d.decisions, before + 1);
    assert.equal(d.state.error, 'name');
    assert.doesNotMatch(JSON.stringify(d.state), new RegExp(sentinel));
    d.act('submit', { displayName: 'Client Brain' }); d.consumed(); d.grant();
    d.next('doctor.action', { toolVersion: 'fixture-version', stateId: 'finish-check' });
    assert.match(d.render(), /Finish the tool check/);
    const bad = drive();
    bad.next('doctor.action', { toolVersion: 'fixture-version', stateId: 'unknown' });
    assert.equal(bad.state.fault, 'protocol');
  });

  test('help requires explicit send, preserves typed questions and reflects verified outcomes', () => {
    const d = drive();
    d.next('setup.name', { initial: 'Client Brain' });
    const pending = d.state.pending;
    d.act('help-panel');
    assert.equal(d.output.length, 1);
    for (const expected of [/Where should we reply/, /Your email address/, /one business day/, /Send help note/, /Cancel/])
      assert.match(forms.renderHelp(d.state), expected);
    const before = d.decisions;
    d.act('send-help', { replyTo: 'invalid' }, ids.help);
    assert.equal(d.decisions, before + 1);
    assert.equal(d.output.length, 1);
    d.act('send-help', { replyTo: 'owner@example.invalid' }, ids.help);
    assert.deepEqual(d.output.at(-1), { type: 'help-send', requestId: ids.help, replyTo: 'owner@example.invalid', noteVersion: 1 });
    const result = { type: 'help-result', requestId: ids.help, receiptId: null };
    const note = 'Setup build 0.4.36.2. Windows note. <fixture>';
    for (const status of ['accepted', 'pending', 'offline', 'failed']) {
      d.dispatch({ ...result, state: status, note });
      const panel = forms.renderHelp(d.state);
      assert.doesNotMatch(panel, /Help note sent/);
      assert.match(panel, /help@financialbrain\.ai/);
      assert.match(panel, /&lt;fixture&gt;/);
      assert.match(panel, /data-action="copy-help"/);
    }
    d.act('copy-help');
    assert.deepEqual(d.output.at(-1), { type: 'help-copy', requestId: ids.help });
    d.dispatch({ type: 'help-copy-result', requestId: ids.help, copied: true });
    assert.match(forms.renderHelp(d.state), /Technical details copied/);
    d.act('send-help', { replyTo: 'owner@example.invalid' }, id(91));
    assert.equal(d.output.at(-1).requestId, ids.help);
    d.dispatch({ ...result, state: 'delivered', receiptId: id(92) });
    assert.match(forms.renderHelp(d.state), /Help note sent/);
    d.dispatch({ ...result, state: 'offline' });
    assert.match(forms.renderHelp(d.state), /Help note sent/);
    assert.equal(d.state.pending, pending);
    d.act('help-close');
    d.act('submit', { displayName: 'Owner Brain' });
    assert.equal(d.output.at(-1).type, 'reply');
  });

  test('publisher and certificate are gated and the certificate send needs its own click', () => {
    const unproved = drive();
    unproved.next('setup.welcome', { scopeDigest });
    assert.doesNotMatch(unproved.render(), /Request certificate|Microsoft-verified|insurance/);
    unproved.act('certificate');
    assert.equal(unproved.state.help, null);
    const released = drive({ ...boot, readiness: { ...boot.readiness, publisherVerified: true,
      insuranceVerified: true, certificateNoteVersion: 2 } });
    released.next('setup.welcome', { scopeDigest });
    assert.match(released.render(), /Request certificate/);
    released.act('certificate');
    assert.equal(released.output.length, 1);
    released.act('send-help', { replyTo: 'owner@example.invalid' }, ids.help);
    assert.equal(released.output.at(-1).noteVersion, 2);
    assert.equal(released.state.pending.key, 'setup.welcome');
  });

  test('distinct clock, work ticks and heartbeat ticks leave the current form and its actor intact', () => {
    const d = drive();
    d.next('setup.name', { initial: 'Client Brain' });
    const pending = d.state.pending;
    const beat = wire('heartbeat', { tick: 100000 });
    const work = wire('status', { operation: 'tools', state: 'running', reason: 'none', workTick: 50000 });
    d.dispatch(beat); d.dispatch(work);
    d.dispatch({ type: 'clock', now: 21000 });
    assert.equal(forms.timing(d.state).liveness, 'Setup status is out of date. Keep this window open.');
    d.dispatch(beat); d.dispatch(work);
    assert.equal(forms.timing(d.state).liveness, 'Setup status is out of date. Keep this window open.');
    d.dispatch({ ...beat, tick: 101000 });
    assert.equal(forms.timing(d.state).liveness, 'Setup is responding');
    assert.equal(forms.timing(d.state).work, 'Last work update 0 min 21 sec ago');
    d.dispatch({ ...work, workTick: 51000 });
    assert.equal(forms.timing(d.state).work, 'Last work update 0 min 0 sec ago');
    d.dispatch({ type: 'assisted', value: true });
    assert.equal(d.state.pending, pending);
    assert.match(d.render(), /Your turn/);
    d.dispatch({ type: 'assisted', value: false });
    assert.match(d.render(), /Your turn/);
    d.act('submit', { displayName: 'Owner Brain' });
    assert.equal(d.output.at(-1).value, 'Owner Brain');
  });

  test('passkey requires producer proof; old replies and third-party operation messages cannot finish a step', () => {
    const d = drive();
    d.next('passkey.start', { hostname: 'brain.example.invalid', attempt: id(40) });
    assert.match(d.render(), /brain\.example\.invalid/);
    d.act('open');
    assert.equal(d.output.at(-1).value, null);
    d.consumed(); d.grant();
    assert.notEqual(d.state.view, 'finish');
    const result = wire('operation-result', { request: id(85), operation: ids.google, binding: digest(17), result: 'verified', reason: 'none' });
    const before = d.decisions;
    d.dispatch(result);
    assert.equal(d.decisions, before + 1);
    assert.notEqual(d.state.view, 'foreground-return');
    d.open(ids.google, 'google', 'expired');
    assert.equal(d.state.view, 'provider-paused');
    assert.match(d.render(), /This approval expired/);
    d.grant();
    d.open(ids.google, 'google');
    assert.equal(d.state.view, 'foreground-return');
  });

  test('an operation needs a released handle and an accepted prompt keeps an immutable snapshot', () => {
    const blocked = drive({ ...boot, allowedOperations: [] });
    const before = blocked.decisions;
    blocked.view('google-open');
    assert.equal(blocked.decisions, before + 1);
    assert.equal(blocked.state.fault, 'protocol');
    const allowed = drive({ ...boot, allowedOperations: [] });
    allowed.dispatch({ type: 'operations', run, allowedOperations: [boot.allowedOperations[1]] });
    allowed.view('google-open');
    assert.match(allowed.render(), /Connect Google<\/button>/);
    allowed.act('provider', { operation: ids.google });
    assert.deepEqual(allowed.output.at(-1), { type: 'provider-open', operation: ids.google });
    allowed.open(ids.google, 'google'); allowed.grant();
    const pending = prompt('setup.name', { initial: 'Original label' }, { seq: allowed.state.nextSeq });
    allowed.dispatch(pending);
    pending.context.initial = 'Changed label';
    pending.binding = digest(44);
    assert.match(allowed.render(), /Original label/);
    allowed.dispatch(forms.submission(pending, 'submit', 'Owner Brain'));
    assert.equal(allowed.state.error, 'stale');
    allowed.act('submit', { displayName: 'Owner Brain' });
    assert.equal(allowed.output.at(-1).binding, digest(8));
  });

  test('separate source states, actual preview and matched first answer gate finish', () => {
    const d = drive();
    const finish = { type: 'finish-ready', run, hostname: 'brain.example.invalid', answerReceipt: ids.answer,
      reopenReceipt: id(41), operation: ids.finish };
    d.dispatch({ type: 'sources', run, states: [sourceState, { ...sourceState, sourceId: 'calendar', phase: 'partial', remaining: 1 }] });
    d.dispatch(finish);
    assert.notEqual(d.state.view, 'finish');
    d.next('source.review', { sourceId: 'calendar', count: null, from: null, through: null, scopeDigest, previewRevision: 1, costRevision });
    assert.match(d.render(), /Google Calendar/);
    assert.match(d.render(), /Your connected Google Calendar content/);
    d.act('approve'); d.consumed(); d.grant();
    d.next('answer.check', { answerReceipt: ids.answer, sourceReceipt: ids.source });
    const before = d.decisions;
    d.dispatch({ ...checkedAnswer, binding: digest(99) });
    d.act('matched');
    assert.equal(d.decisions, before + 2);
    assert.equal(d.state.error, 'invalid');
    d.dispatch(checkedAnswer);
    assert.match(d.render(), /Answer and dates/);
    assert.match(d.render(), /Compare the cited record/);
    d.act('matched'); d.consumed(); d.grant();
    d.dispatch(finish);
    assert.match(d.render(), /See your Brain in the browser/);
    assert.match(d.render(), /Google Calendar/);
    assert.match(d.render(), /Some items are still loading/);
    d.act('provider', { operation: ids.finish });
    assert.deepEqual(d.output.at(-1), { type: 'provider-open', operation: ids.finish });
  });

  test('coverage tracks all 36 original IDs, 54 action surfaces and every supported solo screen', () => {
    assert.equal(mapping.original.length, 36);
    assert.equal(new Set(mapping.original.map(row => row.screen)).size, 36);
    const mapped = new Set(mapping.platformAndCompatibility.map(row => row.inventoryId));
    for (const row of [...mapping.original, ...mapping.newStates]) {
      for (const inventory of row.inventoryIds) mapped.add(inventory);
      assert.ok(row.actor && row.nextAction && row.timingBasis);
      if (row.key || row.replacementKey) assert.ok(row.requiredProof && row.producer && flow.solo[row.key ?? row.replacementKey]);
    }
    assert.deepEqual([...mapped].sort(), Array.from({ length: 54 }, (_, i) => `U${String(i + 1).padStart(2, '0')}`));
    assert.deepEqual(mapping.original.filter(row => row.excludedReason).map(row => row.screen), ['bank', 'bank-wait', 'history']);
    assert.deepEqual(Object.keys(flow.solo).sort(), mapping.newStates.map(row => row.key).sort());
    for (const row of mapping.original.filter(row => row.previousSupport === 'pending-product-hook')) assert.ok(!flow.engineEmits.includes(row.screen));
    const read = filename => readFileSync(path.join(ui, filename), 'utf8');
    assert.match(read('index.html'), /connect-src 'none'/);
    assert.match(read('app.css'), /\(forced-colors: active\)/);
  });

  test('exact review already covers a folder skip and the public note; a different scope needs a decision', () => {
    for (const [key, context] of [['folder.skip', {}], ['smoke.approve', { scopeDigest, costRevision }]]) {
      const duplicate = drive();
      review(duplicate);
      duplicate.act('approve'); duplicate.consumed(); duplicate.grant();
      const before = duplicate.decisions;
      duplicate.next(key, context);
      assert.equal(duplicate.decisions, before + 1);
      assert.equal(duplicate.state.fault, 'protocol');
      assert.equal(duplicate.state.pending, null);
    }
    const current = drive();
    review(current);
    current.act('approve'); current.consumed(); current.grant();
    current.next('smoke.approve', { scopeDigest: costRevision, costRevision }, { revision: 2 });
    assert.match(current.render(), /Use sample note/);
    current.act('approve');
    assert.equal(current.output.at(-1).key, 'smoke.approve');
  });

  test('collision only submits a replacement name and returns to one updated choices review', () => {
    const d = drive();
    review(d);
    d.act('approve'); d.consumed(); d.grant();
    d.next('slug.collision', { initial: 'client-brain-2', reasonCode: 'collision' });
    const before = d.decisions;
    d.act('submit', { slug: '-invalid' });
    assert.equal(d.decisions, before + 1);
    assert.equal(d.state.error, 'slug');
    d.act('submit', { slug: 'client-updated' }); d.consumed(); d.grant();
    assert.equal(d.state.approvedChoices, null);
    assert.equal(d.state.collection.revision, 2);
    const count = d.output.length;
    d.next('choices.review', { choices: { ...d.state.collection.submitted }, scopeDigest, costRevision }, { revision: 2 });
    assert.match(d.render(), /client-updated/);
    assert.equal(d.output.length, count);
    d.act('approve'); d.consumed();
    assert.equal(d.state.approvedChoices.slug, 'client-updated');
  });

  test('Windows, recovery and live disclosures require their current reviewed proof', () => {
    const windows = drive();
    windows.next('windows.ready', { tool: 'node', publisherVerified: false });
    const before = windows.decisions;
    windows.act('approve');
    assert.equal(windows.decisions, before + 1);
    assert.equal(windows.output.length, 1);
    assert.doesNotMatch(windows.render(), /Ready for Windows<\/button>/);
    windows.act('decline');
    assert.equal(windows.output.at(-1).value, null);
    const ready = drive();
    ready.next('windows.ready', { tool: 'git', publisherVerified: true });
    ready.act('approve'); ready.consumed(); ready.grant();
    ready.view('windows');
    assert.match(ready.render(), /Windows is asking for permission/);
    const context = { checkpointClass: 'partial', planDigest: digest(47) };
    const recovery = drive({ ...boot, readiness: { ...boot.readiness, technicalReview: digest(47) } });
    recovery.next('retry.proof', { ...context, planDigest: digest(48) });
    recovery.act('reviewed-continue');
    assert.equal(recovery.output.length, 1);
    assert.doesNotMatch(recovery.render(), /Continue reviewed setup<\/button>/);
    const reviewed = drive({ ...boot, readiness: { ...boot.readiness, technicalReview: digest(47) } });
    reviewed.next('retry.record', context);
    reviewed.act('reviewed-continue'); reviewed.consumed(); reviewed.grant();
    assert.equal(reviewed.output.at(-1).value, true);
    const nextScope = digest(49);
    const entries = [{ digest: nextScope, text: 'Reviewed Calendar scope' }];
    reviewed.dispatch({ type: 'disclosures', run, entries });
    reviewed.next('source.review', { sourceId: 'calendar', count: 3, from: null, through: null, scopeDigest: nextScope,
      previewRevision: 1, costRevision });
    assert.match(reviewed.render(), /Reviewed Calendar scope/);
    reviewed.dispatch({ type: 'disclosures', run, entries: [{ ...entries[0], text: 'Unreviewed change' }] });
    assert.equal(reviewed.state.fault, 'protocol');
    assert.doesNotMatch(reviewed.render(), /Unreviewed change/);
  });

  test('real page delegates form submit and retains its DOM and focus through v1, clock and heartbeat', () => {
    let html = '';
    let paints = 0;
    let clockCallback;
    let fromHost;
    let focus = null;
    const listeners = {};
    const outbound = [];
    const nodes = new Map();
    const fields = { disabled: false };
    function node(id) {
      if (!nodes.has(id)) nodes.set(id, { hidden: false, textContent: '', focus: () => { focus = id; }, addEventListener() {} });
      return nodes.get(id);
    }
    Object.assign(node('screen'), {
      querySelector(selector) { return selector === 'form[data-form] > fieldset' ? fields : null; },
      querySelectorAll() { return []; }
    });
    Object.defineProperty(node('screen'), 'innerHTML', { set(value) { html = value; paints++; } });
    const document = { getElementById: node, addEventListener: (kind, handler) => { listeners[kind] = handler; } };
    const webview = { addEventListener(_kind, handler) { fromHost = data => handler({ data }); }, postMessage(message) { outbound.push(message); } };
    const FormData = class { constructor(form) { this.form = form; } get(key) { return this.form?.[key]; } };
    progress.bindPage({ document, webview, forms, FormData, crypto: { getRandomValues: bytes => bytes },
      clock: () => 1000, interval: fn => { clockCallback = fn; } });
    assert.equal(outbound.length, 0);
    fromHost({ ...boot, flow });
    fromHost({ type: 'folder-services', run, services: ['box'] });
    fromHost(wire('hello-ack', { build: boot.build, catalog: boot.catalog, nextSeq: 1 }));
    fromHost(prompt('setup.name', { initial: 'Client Brain' }));
    assert.match(html, /name="displayName"/);
    assert.equal(focus, 'screen-title');
    focus = 'displayName';
    const before = paints;
    fromHost({ type: 'event', event: event('welcome') });
    fromHost(wire('heartbeat', { tick: 43 }));
    fromHost(wire('status', { operation: 'setup', state: 'waiting', reason: 'none', workTick: 50 }));
    clockCallback();
    assert.equal(paints, before);
    assert.equal(focus, 'displayName');
    assert.match(node('progress-summary').textContent, /checking the first stage/);
    let prevented = 0;
    const form = { displayName: 'Owner Brain', closest() { return this; } };
    const submit = { target: form, submitter: { dataset: { action: 'submit' } }, preventDefault() { prevented++; } };
    listeners.submit(submit);
    listeners.submit(submit);
    assert.equal(prevented, 2);
    assert.equal(outbound.length, 2);
    assert.equal(outbound[1].value, 'Owner Brain');
    assert.equal(fields.disabled, true);
    fromHost(wire('consumed', { seq: 1, request: id(999), outcome: 'accepted' }));
    assert.equal(paints, before);
    assert.equal(fields.disabled, true);
    fromHost(wire('consumed', { seq: 1, request: id(20), outcome: 'accepted' }));
    assert.equal(paints, before + 1);
    assert.equal(fields.disabled, false);
    fromHost(wire('lease-ready', { nextSeq: 2 }));
    fromHost(prompt('folder.select', { selectionId: null, label: null }, { seq: 2, request: id(22) }));
    assert.match(html, />Box</);
    listeners.click({ target: { closest: () => ({ type: 'button', dataset: { action: 'pick-folder-box' } }) } });
    assert.deepEqual(outbound.at(-1), { type: 'folder-select', request: id(22), revision: 1, service: 'box' });
  });

  if (process.env.SETUP_SOLO_ORACLE_DIR) {
    test('slice 01 vectors and released page-message oracle agree with real form output', () => {
      const contract = path.resolve(process.env.SETUP_SOLO_ORACLE_DIR);
      const oracle = require(path.join(contract, 'reference.cjs'));
      const corpus = require(path.join(contract, 'vectors.json'));
      const catalogue = require(path.join(contract, 'setup-catalog-v2.json'));
      assert.deepEqual([...boot.catalogue.promptKeys].sort(), Object.keys(catalogue.prompts).sort());
      const decoded = new Map();
      for (const fixture of corpus.frames) {
        const result = oracle.decodeFrame(Buffer.from(fixture.frameHex, 'hex'));
        assert.equal(result.ok, true, fixture.id);
        assert.deepEqual(result.message, fixture.message);
        decoded.set(fixture.id, result.message);
      }
      for (const fixture of corpus.rejectedFrames) assert.equal(oracle.decodeFrame(Buffer.from(fixture.frameHex, 'hex')).ok, false, fixture.id);
      const hello = decoded.get('hello');
      const ocr = decoded.get('prompt-ocr');
      const pinned = { ...boot, run: hello.run, build: hello.build, catalog: hello.catalog,
        catalogue: { ...boot.catalogue, disclosures: [...boot.catalogue.disclosures, { digest: ocr.context.costRevision, text: 'Reviewed scan usage' }] } };
      let state = forms.reduce(forms.initial(), pinned);
      const page = { channel: 'page', pageVerified: true, catalog: pinned.catalog, run: pinned.run, lease: ocr.lease };
      assert.equal(oracle.validateMessage(state.outbox, page).ok, true);
      const ack = { v: 2, type: 'hello-ack', run: pinned.run, build: pinned.build, catalog: pinned.catalog, lease: ocr.lease, nextSeq: 1 };
      state = forms.reduce(state, ack);
      state = forms.reduce(state, ocr);
      const good = forms.actionMessage(state, 'submit', values({ ocr: 'false' }));
      const stale = forms.reduce(state, { ...good, binding: digest(60) });
      assert.equal(stale.error, 'stale');
      assert.equal(stale.outbox, null);
      state = forms.reduce(state, good);
      assert.deepEqual(state.outbox, decoded.get('reply-false'));
      assert.equal(oracle.validateMessage(state.outbox, page, ocr).ok, true);
      state = forms.reduce(state, decoded.get('consumed'));
      assert.equal(state.pending, null);
      const named = forms.reduce(forms.reduce(forms.reduce(forms.initial(), pinned), ack), decoded.get('prompt-unicode'));
      assert.match(forms.render(named, flow.solo), /Owner 😀 Café/);
      const skip = decoded.get('page-skip');
      let collecting = forms.reduce(forms.reduce(forms.initial(), pinned), ack);
      const welcome = { ...ocr, key: 'setup.welcome', context: { scopeDigest } };
      collecting = forms.reduce(collecting, welcome);
      collecting = forms.reduce(collecting, forms.actionMessage(collecting, 'approve', values()));
      collecting = forms.reduce(collecting, decoded.get('consumed'));
      collecting = forms.reduce(collecting, forms.actionMessage(collecting, 'collect', values({ ...localChoices,
        displayName: skip.choices.displayName, slug: skip.choices.slug })));
      assert.deepEqual(collecting.outbox, skip);
      assert.equal(oracle.validateMessage(collecting.outbox, page).ok, true);
      collecting = forms.reduce(collecting, { type: 'show-help', certificate: false });
      collecting = forms.reduce(collecting, forms.actionMessage(collecting, 'send-help', values({ replyTo: 'owner@example.invalid' }), ids.help));
      assert.equal(oracle.validateMessage(collecting.outbox, page).ok, true);
    });
  }
}

if (process.env.SETUP_SOLO_BASELINE === '1') {
  let rendererCalls = 0;
  function render(step) {
    const update = event(step);
    assert.equal(progress.reduce(flow, null, update), update);
    rendererCalls++;
    return progress.render(flow, update);
  }
  test('copied v1 accepts and renders its welcome control', () => {
    assert.match(render('welcome'), /data-action="continue"/);
    assert.equal(rendererCalls, 1);
  });
  test('copied v1 reaches the decision and would need labelled account fields', () => {
    const html = render('account');
    assert.equal(rendererCalls, 2);
    assert.match(html, /<fieldset[\s>]/, 'copied account renderer has no typed decision');
  });
}
