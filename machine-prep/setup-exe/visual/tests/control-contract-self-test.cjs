'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const id = digit => digit.repeat(32);
const hash = digit => digit.repeat(64);
const session = { run: id('1'), lease: id('2'), build: 'fixture-build', catalog: hash('3'),
  nextSeq: 1, revision: 1 };
const wire = { v: 2, run: session.run, lease: session.lease };
const choices = { schema: 2, revision: 1, displayName: 'Owner Workspace', slug: 'owner-workspace',
  ocr: false, folderSelection: { mode: 'skip' }, answerModel: 'built-in' };
const decisions = { accepted: 0, denied: 0 };
test.after(() => {
  console.log('Oracle helper decisions accepted=' + decisions.accepted + ' denied=' + decisions.denied);
});

function prompt(key = 'setup.ocr', context = { costRevision: hash('4') }) {
  return { ...wire, type: 'prompt', seq: 1, request: id('5'), key, revision: 1,
    binding: hash('6'), context };
}
function reply(p, action = 'submit', value = false) {
  const { context, ...fields } = p;
  return { ...fields, type: 'reply', action, value };
}
function consumed(p, outcome = 'accepted') {
  return { ...wire, type: 'consumed', seq: p.seq, request: p.request, outcome };
}
function frame(json) {
  const body = Buffer.from(json);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(body.length);
  return Buffer.concat([prefix, body]);
}
function check(label, run) {
  test(label, () => run(require('../contracts/reference.cjs')));
}
function succeeds(result) {
  assert.equal(result.ok, true, result.error);
  decisions.accepted += 1;
  return result;
}
function denies(result, error) {
  assert.ok(result.ok === false && result.error === error &&
    Reflect.ownKeys(result).length === 2, 'Expected fixed rejection ' + error);
  decisions.denied += 1;
}
function deniedStep(result, error, state) {
  assert.equal(result.ok, false);
  assert.equal(result.error, error);
  assert.equal(result.state, state);
  assert.equal(result.approved, false);
  decisions.denied += 1;
}

check('portable canonical bytes, SHA-256 and frame vectors', ref => {
  const vectors = require('../contracts/vectors.json');
  assert.ok(vectors.bindings.length >= 8 && vectors.frames.length >= 5);
  for (const { input, utf8Hex, sha256 } of vectors.bindings) {
    assert.deepEqual(ref.canonicalBinding(input), { ok: true, utf8Hex, sha256 });
  }
  for (const { raw, frameHex, message } of vectors.frames) {
    assert.equal(frame(raw).toString('hex'), frameHex);
    assert.deepEqual(ref.decodeFrame(Buffer.from(frameHex, 'hex')), { ok: true, message });
  }
  for (const { frameHex, error } of vectors.rejectedFrames) {
    denies(ref.decodeFrame(Buffer.from(frameHex, 'hex')), error);
  }
});

check('canonical types are exact and own properties cannot disappear', ref => {
  for (const invalid of [1.5, Infinity, undefined, Number.MAX_SAFE_INTEGER + 1, '\ud800',
    [, 1], { omitted: undefined }, { ['é']: 1 }, new Date(0)]) {
    denies(ref.canonicalBinding(invalid), 'BINDING_VALUE');
  }
  const cyclic = {};
  cyclic.self = cyclic;
  denies(ref.canonicalBinding(cyclic), 'BINDING_VALUE');
  succeeds(ref.canonicalBinding({ list: [0, false, null], name: 'Owner' }));
});

check('Route A accepts only checked progress and proof from the current producer', ref => {
  for (const vector of require('../contracts/vectors.json').routeA) {
    const lease = vector.staleLease ? id('9') : wire.lease;
    const message = vector.phase ? { ...wire, lease, type: 'setup-update-progress', phase: vector.phase,
      ...(vector.version ? { version: vector.version } : {}) } : { ...wire, lease, type: 'journey-presentation',
      payload: { type: 'setup-update-proof', run: wire.run, hostname: 'fixture.invalid',
        version: vector.proofVersion, status: 'verified', connection: 'verified', daily: 'on' } };
    assert.equal(ref.validateSetupUpdate(message, { ...session, routeA: true, role: vector.role,
      phase: vector.previous, resolvedVersion: vector.resolvedVersion }), vector.valid, vector.case);
  }
});

check('length cap, truncation, invalid byte sequences and split multibyte input', ref => {
  const good = frame(JSON.stringify({ label: 'Owner 😀' }));
  const split = good.indexOf(Buffer.from('😀')) + 1;
  denies(ref.decodeFrame(good.subarray(0, 3)), 'FRAME_INCOMPLETE');
  denies(ref.decodeFrame(good.subarray(0, split)), 'FRAME_INCOMPLETE');
  succeeds(ref.decodeFrame(Buffer.concat([good.subarray(0, split), good.subarray(split)])));
  denies(ref.decodeFrame(Buffer.concat([good, good])), 'FRAME_TRAILING');
  denies(ref.decodeFrame(Buffer.alloc(4)), 'FRAME_LENGTH');
  denies(ref.decodeFrame(frame(Buffer.alloc(16385))), 'FRAME_LENGTH');
  succeeds(ref.decodeFrame(frame('{}' + ' '.repeat(16382))));
  denies(ref.decodeFrame(frame(Buffer.from([0x7b, 0x22, 0xc3, 0x22, 0x7d]))), 'FRAME_UTF8');
  denies(ref.decodeFrame(frame(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]))),
    'JSON_SYNTAX');
});

check('strict JSON reaches nested duplicates, escaped aliases and numeric grammar', ref => {
  for (const raw of ['{"v":2,"v":2}', '{"context":{"a":1,"\\u0061":2}}',
    '{"a":1,"nested":[{"x":0,"x":1}]}']) {
    assert.doesNotThrow(() => JSON.parse(raw));
    denies(ref.decodeFrame(frame(raw)), 'JSON_DUPLICATE_KEY');
  }
  for (const raw of ['{"seq":1.0}', '{"seq":1e0}', '{"seq":9007199254740992}']) {
    denies(ref.decodeFrame(frame(raw)), 'JSON_INTEGER');
  }
  for (const raw of ['{"x":"\\ud800"}', '{"x":01}', '{"x":[1,]}', '[]']) {
    denies(ref.decodeFrame(frame(raw)), 'JSON_SYNTAX');
  }
  const special = succeeds(ref.decodeFrame(frame('{"__proto__":{"own":true},"x":1}'))).message;
  assert.equal(Object.hasOwn(special, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(special), Object.prototype);
  assert.deepEqual(succeeds(ref.decodeFrame(frame('{"seq":1,"context":{"a":1,"b":2}}'))).message,
    { seq: 1, context: { a: 1, b: 2 } });
});

check('control messages enforce exact members, types, limits and session IDs', ref => {
  const p = prompt();
  succeeds(ref.validateMessage(p, session));
  for (const change of [{ v: 1 }, { seq: 0 }, { seq: 2 ** 31 }, { seq: 1.5 },
    { run: 'A'.repeat(32) }, { request: id('5') + '\n' }, { revision: 0 },
    { binding: hash('6') + ' ' }, { key: '<script>' }, { extra: true }]) {
    denies(ref.validateMessage({ ...p, ...change }, session), 'MESSAGE_SHAPE');
  }
  denies(ref.validateMessage({ ...p, run: id('9') }, session), 'SESSION_RUN');
  denies(ref.validateMessage({ ...p, context: { ...p.context, command: 'Owner action' } }, session),
    'PROMPT_CONTEXT');
  const hello = { v: 2, type: 'hello', run: session.run, build: session.build,
    catalog: session.catalog, producer: 'kit' };
  succeeds(ref.validateMessage(hello, session));
  denies(ref.validateMessage({ ...hello, catalog: hash('0') }, session), 'SESSION_PIN');
  denies(ref.validateMessage({ ...hello, build: 'x'.repeat(81) }, session), 'MESSAGE_SHAPE');
});

check('false and folder skip survive review, which binds both revisions', ref => {
  const p = prompt('choices.review', { choices, scopeDigest: hash('a'), costRevision: hash('b') });
  succeeds(ref.validateMessage(p, session));
  succeeds(ref.validateReply(p, reply(p, 'approve', true)));
  denies(ref.validateMessage({ ...p, revision: 2 }, session), 'PROMPT_CONTEXT');
  const changed = value => ({ ...p, context: { ...p.context, choices: { ...choices, ...value } } });
  for (const value of [{ ocr: null }, { ocr: 'false' }, { folderSelection: { mode: 'skip',
    selectionId: id('9') } }, { folderSelection: { mode: 'selected' } }, { answerModel: '' }]) {
    denies(ref.validateMessage(changed(value), session), 'PROMPT_CONTEXT');
  }
  succeeds(ref.validateMessage(changed({
    folderSelection: { mode: 'selected', selectionId: id('9') },
  }), session));
  const ocr = prompt();
  succeeds(ref.validateReply(ocr, reply(ocr)));
  denies(ref.validateReply(ocr, reply(ocr, 'submit', 'false')), 'REPLY_VALUE');
});

check('ordinary text, explicit empty initial, absent and rejected privacy shapes', ref => {
  const p = prompt('setup.name', { initial: '' });
  succeeds(ref.validateMessage(p, session));
  succeeds(ref.validateReply(p, reply(p, 'submit', 'Owner Workspace')));
  succeeds(ref.validateReply(p, reply(p, 'submit', '😀'.repeat(128))));
  const { value, ...absent } = reply(p);
  denies(ref.validateReply(p, absent), 'MESSAGE_SHAPE');
  denies(ref.validateMessage({ ...p, context: {} }, session), 'PROMPT_CONTEXT');
  const sentinels = [['s','k','-','fixture', 'x'.repeat(26)].join(''),
    ['g','h','p','_','x'.repeat(36)].join(''),
    ['https', '://example.invalid/', '?', 'code=', 'fixture'].join('')];
  for (const text of ['', ' ', '😀'.repeat(129), 'Owner\nWorkspace', '<script>', ...sentinels]) {
    const result = ref.validateReply(p, reply(p, 'submit', text));
    denies(result, 'REPLY_VALUE');
    if (text) assert.equal(JSON.stringify(result).includes(text), false);
  }
  for (const extra of ['uri', 'command', 'rawOutput', 'accountLabel', 'passkey']) {
    denies(ref.validateMessage({ ...p, context: { initial: '', [extra]: sentinels[0] } }, session),
      'PROMPT_CONTEXT');
  }
});

check('exact product slug, folder selected identity and verified publisher', ref => {
  const slug = prompt('setup.slug', { initial: '', reasonCode: 'initial' });
  succeeds(ref.validateReply(slug, reply(slug, 'submit', 'owner-workspace')));
  denies(ref.validateReply(slug, reply(slug, 'submit', ' owner-workspace')), 'REPLY_VALUE');
  const none = prompt('folder.select', { selectionId: null, label: null });
  succeeds(ref.validateReply(none, reply(none, 'select', null)));
  denies(ref.validateReply(none, reply(none, 'include', id('7'))), 'REPLY_VALUE');
  const selected = { ...none, context: { selectionId: id('7'), label: 'Owner Files' } };
  succeeds(ref.validateReply(selected, reply(selected, 'include', id('7'))));
  denies(ref.validateReply(selected, reply(selected, 'include', id('8'))), 'REPLY_VALUE');
  const ready = prompt('windows.ready', { tool: 'node', publisherVerified: true });
  succeeds(ref.validateReply(ready, reply(ready, 'approve', true)));
  denies(ref.validateReply({ ...ready, context: { ...ready.context, publisherVerified: false } },
    reply(ready, 'approve', true)), 'REPLY_CAPABILITY');
});

check('opaque live choices and bounded pagination', ref => {
  const p = prompt('cloudflare.account', { authAttempt: id('a'), page: 1, totalPages: 2,
    choices: [{ id: id('b'), label: 'Owner Account', accountId: id('c') }] });
  succeeds(ref.validateReply(p, reply(p, 'submit', id('b'))));
  denies(ref.validateReply(p, reply(p, 'submit', id('c'))), 'REPLY_VALUE');
  succeeds(ref.validateReply(p, reply(p, 'page', 2)));
  denies(ref.validateReply(p, reply(p, 'page', 3)), 'REPLY_VALUE');
  for (const list of [Array(26).fill(p.context.choices[0]), Array(2).fill(p.context.choices[0])]) {
    denies(ref.validateMessage({ ...p, context: { ...p.context, choices: list } }, session),
      'PROMPT_CONTEXT');
  }
});

check('account-bound Paid preserves exact identity and rejects shifted binding', ref => {
  const authAttempt = id('a');
  const bind = accountId => succeeds(ref.canonicalBinding({ accountId, authAttempt })).sha256;
  const paid = accountId => ({ ...prompt('cloudflare.paid', { accountId, authAttempt,
    label: 'Owner Account', costRevision: hash('4') }), binding: bind(accountId) });
  const p = paid(id('b'));
  succeeds(ref.validateReply(p, reply(p, 'paid', true)));
  denies(ref.validateReply(p, reply(paid(id('c')), 'paid', true)), 'REPLY_CORRELATION');
  assert.notEqual(bind(id('b') + ' '), bind(id('b')));
  denies(ref.validateMessage(paid(id('b') + ' '), session), 'PROMPT_CONTEXT');
});

check('all reply correlation fields reach the validator and reducer', ref => {
  const p = prompt();
  const pending = succeeds(ref.reducePending(session, p)).state;
  for (const fields of [{ run: id('7') }, { lease: id('7') }, { seq: 2 }, { request: id('7') },
    { revision: 2 }, { key: 'setup.name' }, { binding: hash('7') }]) {
    denies(ref.validateReply(p, { ...reply(p), ...fields }), 'REPLY_CORRELATION');
    const denial = fields.run ? 'SESSION_RUN' : fields.lease ? 'SESSION_LEASE' : 'REPLY_CORRELATION';
    deniedStep(ref.reducePending(pending, { ...reply(p), ...fields }), denial, pending);
  }
  succeeds(ref.reducePending(pending, reply(p)));
});

check('same request cannot replace immutable key, context or binding', ref => {
  const p = prompt();
  const state = succeeds(ref.reducePending(session, p)).state;
  const raw = JSON.stringify(state.pending);
  p.context.costRevision = hash('9');
  assert.equal(JSON.stringify(state.pending), raw);
  assert.ok(Object.isFrozen(state.pending.context));
  const attempts = [p, { ...p, key: 'setup.name', context: { initial: '' } },
    { ...p, binding: hash('9') }];
  for (const other of attempts) {
    deniedStep(ref.reducePending(state, other), 'PENDING_BUSY', state);
  }
  succeeds(ref.reducePending(state, reply(state.pending)));
});

check('status and heartbeat cannot displace a form or stand in for consent', ref => {
  const p = prompt();
  const state = succeeds(ref.reducePending(session, p)).state;
  const status = { ...wire, type: 'status', operation: 'setup', state: 'waiting',
    reason: 'awaiting-input', workTick: 7 };
  const updated = succeeds(ref.reducePending(state, status));
  assert.equal(updated.approved, false);
  assert.equal(updated.state.pending, state.pending);
  const heartbeat = { ...wire, type: 'heartbeat', tick: 8 };
  const ticked = succeeds(ref.reducePending(updated.state, heartbeat));
  assert.equal(ticked.state.pending, state.pending);
  deniedStep(ref.reducePending(ticked.state, { ...heartbeat, tick: 7 }), 'TICK_ORDER', ticked.state);
  deniedStep(ref.reducePending(ticked.state, { ...status, workTick: 6 }), 'TICK_ORDER', ticked.state);
  denies(ref.validateMessage({ ...status, reason: 'Owner Account' }, session), 'MESSAGE_SHAPE');
  succeeds(ref.reducePending(ticked.state, reply(p)));
});

check('submit and consumed are one-shot and only host grants the exact next sequence', ref => {
  const p = prompt('setup.welcome', { scopeDigest: hash('a') });
  const pending = succeeds(ref.reducePending(session, p)).state;
  const r = reply(p, 'approve', true);
  const c = consumed(p);
  deniedStep(ref.reducePending(pending, c), 'CONSUMED_EARLY', pending);
  const submitted = succeeds(ref.reducePending(pending, r));
  assert.equal(submitted.approved, false);
  const revised = { ...submitted.state, revision: 2 };
  deniedStep(ref.reducePending(revised, c), 'SESSION_REVISION', revised);
  deniedStep(ref.reducePending(submitted.state, r), 'REPLY_DUPLICATE', submitted.state);
  deniedStep(ref.reducePending(submitted.state, { ...c, request: id('7') }),
    'CONSUMED_CORRELATION', submitted.state);
  const done = succeeds(ref.reducePending(submitted.state, c));
  assert.equal(done.approved, true);
  assert.equal(done.state.pending, null);
  deniedStep(ref.reducePending(done.state, c), 'NO_PENDING', done.state);
  deniedStep(ref.reducePending(done.state, r), 'NO_PENDING', done.state);
  const grant = { ...wire, type: 'lease-ready', nextSeq: 2 };
  const next = { ...p, seq: 2, request: id('9') };
  deniedStep(ref.reducePending(done.state, next), 'SEQ_NOT_GRANTED', done.state);
  deniedStep(ref.reducePending(done.state, { ...grant, nextSeq: 3 }), 'SEQ_NOT_GRANTED', done.state);
  const granted = succeeds(ref.reducePending(done.state, grant)).state;
  deniedStep(ref.reducePending(granted, p), 'SEQ_NOT_GRANTED', granted);
  deniedStep(ref.reducePending(granted, { ...p, seq: 2 }), 'REQUEST_REPLAY', granted);
  succeeds(ref.reducePending(granted, next));
});

check('decline, pause, host loss and EOF cannot approve, including after submit', ref => {
  const p = prompt('setup.welcome', { scopeDigest: hash('a') });
  const pending = succeeds(ref.reducePending(session, p)).state;
  const r = reply(p, 'approve', true);
  const yes = succeeds(ref.reducePending(pending, r)).state;
  assert.equal(succeeds(ref.reducePending(yes, consumed(p))).approved, true);
  for (const [action, outcome] of [['decline', 'declined'], ['pause', 'paused']]) {
    const state = succeeds(ref.reducePending(pending, reply(p, action, null))).state;
    deniedStep(ref.reducePending(state, consumed(p)), 'CONSUMED_OUTCOME', state);
    const result = succeeds(ref.reducePending(state, consumed(p, outcome)));
    assert.equal(result.approved, false);
    assert.equal(result.state.pending, null);
  }
  for (const event of ['host-loss', 'eof', 'transport-loss', 'oversize', 'timeout']) {
    const stopped = succeeds(ref.reducePending(yes, { event }));
    assert.equal(stopped.approved, false);
    assert.equal(stopped.state.lease, null);
    assert.equal(stopped.state.pending, null);
    deniedStep(ref.reducePending(stopped.state, consumed(p)), 'SESSION_LEASE', stopped.state);
  }
});

check('technical review requires trusted capability and local help cannot consume engine consent', ref => {
  const p = prompt('retry.proof', { checkpointClass: 'partial', planDigest: hash('a') });
  const r = reply(p, 'reviewed-continue', true);
  const state = succeeds(ref.reducePending(session, p)).state;
  deniedStep(ref.reducePending(state, r), 'REPLY_CAPABILITY', state);
  const reviewed = { ...session, technicalReview: hash('a') };
  const trusted = succeeds(ref.reducePending(reviewed, p)).state;
  succeeds(ref.reducePending(trusted, r));
  const help = prompt('help.send', { noteVersion: 1, reasonCode: 'setup-paused' });
  denies(ref.validateMessage(help, session), 'MESSAGE_CHANNEL');
  succeeds(ref.validateMessage(help, { ...session, channel: 'local' }));
});

check('provider operation requires registered mode, exact association and independent proof', ref => {
  const operation = { ...wire, type: 'operation-open', seq: 1, request: id('5'), operation: id('a'),
    provider: 'cloudflare', binding: hash('6'), mode: 'browser' };
  const receipt = { ...wire, type: 'operation-result', request: operation.request,
    operation: operation.operation, binding: operation.binding, result: 'verified', reason: 'none' };
  const approvedOperation = { operation: operation.operation, provider: operation.provider,
    binding: operation.binding, modes: ['browser'] };
  const approvedSession = { ...session, operations: [approvedOperation] };
  denies(ref.validateMessage({ ...operation, mode: 'embedded' }, approvedSession), 'OPERATION_CAPABILITY');
  const google = { ...operation, provider: 'google', mode: 'embedded' };
  denies(ref.validateMessage(google, { ...session,
    operations: [{ ...approvedOperation, provider: 'google', modes: ['embedded'] }] }),
  'OPERATION_CAPABILITY');
  const pending = succeeds(ref.reducePending(approvedSession, operation)).state;
  deniedStep(ref.reducePending(pending, { ...receipt, binding: hash('7') }),
    'OPERATION_CORRELATION', pending);
  deniedStep(ref.reducePending(pending, receipt), 'OPERATION_PROOF', pending);
  const trusted = { ...pending, operationProofs: [{
    operation: operation.operation, request: operation.request, binding: operation.binding,
  }] };
  const verified = succeeds(ref.reducePending(trusted, receipt));
  assert.equal(verified.approved, false);
  assert.equal(succeeds(ref.reducePending(verified.state, consumed(operation))).approved, false);
});

check('a new producer needs a host grant and retired leases cannot be replayed', ref => {
  const hello = { v: 2, type: 'hello', run: session.run, build: session.build,
    catalog: session.catalog, producer: 'cli' };
  const base = succeeds(ref.reducePending(session, prompt())).state;
  deniedStep(ref.reducePending(base, hello), 'PENDING_BUSY', base);
  const stopped = succeeds(ref.reducePending(base, { event: 'host-loss' })).state;
  const negotiated = succeeds(ref.reducePending(stopped, hello)).state;
  const ack = { v: 2, type: 'hello-ack', run: session.run, build: session.build,
    catalog: session.catalog, lease: id('b'), nextSeq: 2 };
  deniedStep(ref.reducePending(negotiated, { ...ack, lease: session.lease }), 'LEASE_REPLAY', negotiated);
  const active = succeeds(ref.reducePending(negotiated, ack)).state;
  deniedStep(ref.reducePending(active, prompt()), 'SESSION_LEASE', active);
  succeeds(ref.reducePending(active, { ...prompt(), lease: ack.lease, seq: ack.nextSeq, request: id('a') }));
});

check('trusted page and provider navigation have distinct exact shapes and channels', ref => {
  const navigation = { v: 2, type: 'navigate', run: session.run, operation: id('8'),
    provider: 'cloudflare', uri: ['https:', '', 'example.invalid', 'owner'].join('/') };
  const provider = { ...session, channel: 'navigation', navigation: { operation: id('8'),
    provider: 'cloudflare', origin: 'https://example.invalid', peerVerified: true } };
  denies(ref.validateMessage(navigation, session), 'MESSAGE_CHANNEL');
  denies(ref.validateMessage({ ...navigation, uri: navigation.uri.replace('example', 'other') },
    provider), 'NAVIGATION_ORIGIN');
  succeeds(ref.validateMessage(navigation, provider));
  const collect = { type: 'collect', revision: 1, choices };
  const page = { ...session, channel: 'page', pageVerified: true };
  denies(ref.validateMessage(collect, session), 'MESSAGE_CHANNEL');
  denies(ref.validateMessage({ ...collect, path: 'Owner Files' }, page), 'MESSAGE_SHAPE');
  succeeds(ref.validateMessage(collect, page));
});

check('catalogue covers every SPEC key, actor and explicit action', ref => {
  const catalog = require('../contracts/setup-catalog-v2.json');
  const expected = ('setup.welcome windows.ready choices.review setup.name setup.slug setup.ocr ' +
    'folder.select folder.include folder.skip creation.approve creation.resume retry.proof retry.record ' +
    'cloudflare.adopt cloudflare.refresh cloudflare.account cloudflare.paid slug.collision ' +
    'smoke.approve host.approve passkey.choice passkey.start google.choice model.choice connection.preview connection.replace ' +
    'source.review answer.check claude.checkup doctor.action help.send').split(' ').sort();
  assert.deepEqual(Object.keys(catalog.prompts).sort(), expected);
  for (const entry of Object.values(catalog.prompts)) {
    assert.ok(entry.actor && entry.copy && Object.keys(entry.actions).length > 0);
  }
  assert.equal(catalog.prompts['help.send'].localOnly, true);
  assert.equal(catalog.prompts['doctor.action'].gate, 'doctorState');
  const doctor = prompt('doctor.action', { toolVersion: '1.2.3', stateId: 'fixture-state' });
  denies(ref.validateMessage(doctor, session), 'PROMPT_CAPABILITY');
  succeeds(ref.validateMessage(doctor, { ...session,
    doctorStates: [{ toolVersion: '1.2.3', stateId: 'fixture-state' }] }));
});
