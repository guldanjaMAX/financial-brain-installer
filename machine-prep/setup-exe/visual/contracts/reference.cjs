'use strict';

const { createHash } = require('node:crypto');
const protocol = require('./setup-control-v2.json');
const catalog = require('./setup-catalog-v2.json');
const { framing, limits, messages, navigationMessages, pageMessages, pageOptionalFields, oracle, correlation } = protocol;
const { shapes, prompts, actionOutcomes, approvalActions } = catalog;

const fixedError = error => ({ ok: false, error });
const valid = () => ({ ok: true });
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const loneSurrogate = /[\uD800-\uDFFF]/u;
const controlOrMarkup = /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>]/u;
const credentialShape = /(?:https?:\/\/|bearer[ \t]+\S|(?:^|\s)(?:sk-|gh[pousr]_|github_pat_|ya29\.|eyJ)[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu;

function record(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function enumerableData(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value');
}

function exact(value, fields) {
  return record(value) && Reflect.ownKeys(value).length === Object.keys(fields).length &&
    Object.entries(fields).every(([key, kind]) => enumerableData(value, key) &&
      (typeof kind === 'function' ? kind(value[key]) : types[kind](value[key])));
}

function list(value, max, item) {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!enumerableData(value, i) || !item(value[i])) return false;
  }
  return true;
}

function humanText(value, min = 1) {
  return typeof value === 'string' && value.length >= min && value.length <= 2 * limits.maxTextScalars &&
    [...value].length <= limits.maxTextScalars && Buffer.byteLength(value) <= limits.maxTextUtf8Bytes &&
    !loneSurrogate.test(value) && !controlOrMarkup.test(value) && !credentialShape.test(value);
}

const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const sequence = value => nonnegativeInteger(value) && value >= 1 && value <= limits.maxSequence;
const slug = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{1,40}$/.test(value);
const id = value => typeof value === 'string' && value.length === limits.idHexChars &&
  !/[^0-9a-f]/.test(value);
const hostname = value => typeof value === 'string' && value.length <= limits.maxHostnameBytes &&
  value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
const date = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
};
const nullable = test => value => value === null || test(value);
const types = {
  ...Object.fromEntries(Object.entries({ ...protocol.enums, ...catalog.enums })
    .map(([type, values]) => [type, value => values.includes(value)])),
  two: value => value === 2,
  id,
  digest: value => typeof value === 'string' && value.length === limits.digestHexChars &&
    !/[^0-9a-f]/.test(value),
  build: value => typeof value === 'string' && value.length >= 1 && value.length <= limits.maxBuildBytes &&
    !/[^\x20-\x7e]/.test(value),
  sequence,
  revision: sequence,
  nonnegativeInteger,
  promptKey: value => typeof value === 'string' && Object.hasOwn(prompts, value),
  promptContext: record,
  actionId: value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(value),
  replyValue: value => value === null || typeof value === 'boolean' || Number.isSafeInteger(value) ||
    (typeof value === 'string' && value.length <= framing.maxPayloadBytes),
  name: value => humanText(value) && /\S/u.test(value),
  label: humanText,
  initialName: value => humanText(value, 0),
  slug,
  initialSlug: value => value === '' || slug(value),
  boolean: value => typeof value === 'boolean',
  true: value => value === true,
  null: value => value === null,
  skipMode: value => value === 'skip',
  selectedMode: value => value === 'selected',
  builtIn: value => value === 'built-in',
  paidRequested: value => value === 'paid-requested',
  anthropicEntry: value => value === 'paid-requested' || typeof value === 'string' && value.length >= 20 && value.length <= 2048 &&
    /^sk-ant-[\x21-\x7e]+$/.test(value) && !/^sk-ant-(?:admin|oat)/.test(value),
  nullableId: nullable(id),
  nullableLabel: nullable(humanText),
  nullableCount: nullable(nonnegativeInteger),
  nullableDate: nullable(date),
  hostname,
  choices: value => exact(value, shapes.choices),
  folderSelection: value => exact(value, shapes.folderSelection.skip) ||
    exact(value, shapes.folderSelection.selected),
  accountChoices: value => list(value, catalog.limits.accountChoicesPerPage,
    item => exact(item, shapes.accountChoice)),
  connectionChanges: value => list(value, catalog.limits.connectionChanges,
    item => exact(item, shapes.connectionChange)),
  replyTo: value => typeof value === 'string' && value.length <= limits.maxReplyToBytes &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_{}|~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value),
  navigationUri: value => typeof value === 'string' && value.length > 0 &&
    value.length <= framing.maxPayloadBytes && !loneSurrogate.test(value) && !/[\s\\\u0000-\u001f\u007f]/u.test(value),
};

// Only JSON string tokens are delegated to JSON.parse. Object members are scanned
// here before assignment, so the decoded spelling is checked for duplicates.
function strictObject(source) {
  let cursor = 0;
  const whitespace = /[ \t\r\n]*/y;
  const stringToken = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const scalarToken = /(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)(?=[ \t\r\n,\]}]|$)/y;
  const read = regex => {
    regex.lastIndex = cursor;
    const matched = regex.exec(source);
    if (matched) cursor = regex.lastIndex;
    return matched?.[0];
  };
  const fail = (error = 'JSON_SYNTAX') => { throw new Error(error); };
  const take = character => {
    read(whitespace);
    if (source[cursor] !== character) return false;
    cursor += 1;
    return true;
  };
  function readString() {
    const token = read(stringToken);
    if (token === undefined) fail();
    const result = JSON.parse(token);
    if (loneSurrogate.test(result)) fail();
    return result;
  }
  function readMembers(depth, isObject) {
    const result = isObject ? {} : [];
    const closing = isObject ? '}' : ']';
    if (take(closing)) return result;
    do {
      if (!isObject) {
        result.push(readValue(depth + 1));
        continue;
      }
      read(whitespace);
      const key = readString();
      if (Object.hasOwn(result, key)) fail('JSON_DUPLICATE_KEY');
      if (!take(':')) fail();
      Object.defineProperty(result, key, { value: readValue(depth + 1), enumerable: true,
        writable: true, configurable: true });
    } while (take(','));
    if (!take(closing)) fail();
    return result;
  }
  function readValue(depth) {
    if (depth > framing.maxNesting) fail('JSON_DEPTH');
    read(whitespace);
    if (take('{')) return readMembers(depth, true);
    if (take('[')) return readMembers(depth, false);
    if (source[cursor] === '"') return readString();
    const token = read(scalarToken);
    if (token === undefined) fail();
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null') return null;
    const number = Number(token);
    if (/[.eE]/.test(token) || !Number.isSafeInteger(number)) fail('JSON_INTEGER');
    return number;
  }
  const result = readValue(0);
  read(whitespace);
  if (!record(result) || cursor !== source.length) fail();
  return result;
}

function decodeFrame(bytes) {
  if (!(bytes instanceof Uint8Array)) return fixedError('FRAME_TYPE');
  const { prefixBytes, minPayloadBytes, maxPayloadBytes } = framing;
  if (bytes.byteLength < prefixBytes) return fixedError('FRAME_INCOMPLETE');
  const size = new DataView(bytes.buffer, bytes.byteOffset, prefixBytes).getUint32(0, true);
  if (size < minPayloadBytes || size > maxPayloadBytes) return fixedError('FRAME_LENGTH');
  if (bytes.byteLength < size + prefixBytes) return fixedError('FRAME_INCOMPLETE');
  if (bytes.byteLength > size + prefixBytes) return fixedError('FRAME_TRAILING');
  let source;
  try {
    source = utf8.decode(bytes.subarray(prefixBytes));
  } catch {
    return fixedError('FRAME_UTF8');
  }
  try {
    return { ok: true, message: strictObject(source) };
  } catch (error) {
    const known = ['JSON_DUPLICATE_KEY', 'JSON_DEPTH', 'JSON_INTEGER'];
    return fixedError(known.includes(error.message) ? error.message : 'JSON_SYNTAX');
  }
}

function canonicalString(value) {
  if (loneSurrogate.test(value)) throw new Error('BINDING_VALUE');
  const escaped = value.replace(/["\\\u0000-\u001f]/g, character =>
    character === '"' || character === '\\' ? '\\' + character :
      '\\u00' + character.charCodeAt(0).toString(16).padStart(2, '0'));
  return '"' + escaped + '"';
}

function canonicalBinding(value) {
  const active = new Set();
  function encode(item, depth) {
    if (depth > framing.maxNesting || active.has(item)) throw new Error('BINDING_VALUE');
    if (item === null || typeof item === 'boolean' || Number.isSafeInteger(item)) return String(item);
    if (typeof item === 'string') return canonicalString(item);
    active.add(item);
    let encoded;
    if (Array.isArray(item) && list(item, item.length, () => true)) {
      encoded = '[' + item.map(child => encode(child, depth + 1)).join(',') + ']';
    } else if (record(item)) {
      const keys = Reflect.ownKeys(item);
      if (keys.some(key => typeof key !== 'string' || /[^\x00-\x7f]/.test(key) ||
        !enumerableData(item, key))) throw new Error('BINDING_VALUE');
      encoded = '{' + keys.sort().map(key =>
        canonicalString(key) + ':' + encode(item[key], depth + 1)).join(',') + '}';
    } else {
      throw new Error('BINDING_VALUE');
    }
    active.delete(item);
    return encoded;
  }
  try {
    const bytes = Buffer.from(encode(value, 0), 'utf8');
    return { ok: true, utf8Hex: bytes.toString('hex'), sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return fixedError('BINDING_VALUE');
  }
}

const contextConstraints = {
  choicesRevision: ({ context, revision }) => context.choices.revision === revision,
  selectedFolder: ({ context }) => (context.selectionId === null) === (context.label === null),
  accountPage: ({ context }) => context.page <= context.totalPages &&
    new Set(context.choices.map(choice => choice.id)).size === context.choices.length,
  sourceDateOrder: ({ context }) => context.from === null || context.through === null ||
    context.from <= context.through,
};
const contextualValues = {
  currentSelection: (context, value) => id(value) && value === context.selectionId,
  listedChoice: (context, value) => context.choices.some(choice => value === choice.id),
  listedPage: (context, value) => sequence(value) && value <= context.totalPages,
};
const gates = {
  publisherVerified: p => p.context.publisherVerified === true,
  technicalReview: (p, session) => session?.technicalReview === p.context.planDigest,
  doctorState: (p, session) => session?.doctorStates?.some(row =>
    row.toolVersion === p.context.toolVersion && row.stateId === p.context.stateId) === true,
};

function wireShape(message, type, fields) {
  return fields && exact(message, { v: 'two', type: value => value === type, ...fields });
}

function matches(fields, left, right) {
  return fields.every(field => left[field] === right[field]);
}

function contextValid(pending) {
  const entry = prompts[pending.key];
  return exact(pending.context, entry.context) &&
    (!entry.constraint || contextConstraints[entry.constraint](pending));
}

// A private session may provide additional capabilities. The public two-argument
// helper can check ordinary replies but cannot grant a trusted recovery decision.
function replyDecision(pending, reply, session) {
  if (!wireShape(pending, 'prompt', messages.prompt)) return fixedError('NO_PENDING');
  if (!wireShape(reply, 'reply', messages.reply)) return fixedError('MESSAGE_SHAPE');
  if (!matches(correlation.reply, pending, reply)) return fixedError('REPLY_CORRELATION');
  if (!contextValid(pending)) return fixedError('PROMPT_CONTEXT');
  const entry = prompts[pending.key];
  if (!Object.hasOwn(entry.actions, reply.action)) return fixedError('REPLY_ACTION');
  const kind = entry.actions[reply.action];
  const valueValid = Object.hasOwn(contextualValues, kind) ?
    contextualValues[kind](pending.context, reply.value) : types[kind](reply.value);
  if (!valueValid) return fixedError('REPLY_VALUE');
  if (entry.localOnly && session?.channel !== 'local') return fixedError('MESSAGE_CHANNEL');
  if (entry.gate && reply.value === true && !gates[entry.gate](pending, session)) {
    return fixedError('REPLY_CAPABILITY');
  }
  return valid();
}

function validateReply(pending, reply) {
  return replyDecision(pending, reply);
}

function validateNavigation(message, session) {
  const navigation = session.navigation;
  if (navigation?.peerVerified !== true || message.operation !== navigation.operation ||
    (message.type !== 'opened' && message.provider !== navigation.provider)) {
    return fixedError('NAVIGATION_PEER');
  }
  if (message.type === 'opened') return valid();
  if (message.type === 'start') return message.provider === 'cloudflare' && navigation.wranglerCallback === true ?
    valid() : fixedError('NAVIGATION_PEER');
  try {
    const uri = new URL(message.uri);
    if (uri.protocol === 'https:' && uri.origin === navigation.origin && !uri.username && !uri.password &&
      message.uri.startsWith(navigation.origin + '/')) return valid();
  } catch {
    // URL exceptions can contain the rejected URI.
  }
  return fixedError('NAVIGATION_ORIGIN');
}

function validateMessage(message, session, pending) {
  if (!record(message) || !enumerableData(message, 'type') || typeof message.type !== 'string') {
    return fixedError('MESSAGE_SHAPE');
  }
  const channel = session?.channel ?? 'control';
  const type = message.type;
  const navigationType = Object.hasOwn(navigationMessages, type);
  const pageType = Object.hasOwn(pageMessages, type);
  const controlType = Object.hasOwn(messages, type);
  const allowed = (navigationType && channel === 'navigation') ||
    (pageType && channel === 'page' && session.pageVerified === true) ||
    (controlType && (channel === 'control' || channel === 'local'));
  if (!allowed) return fixedError(navigationType || pageType || controlType ? 'MESSAGE_CHANNEL' : 'MESSAGE_SHAPE');
  const shape = navigationType ? navigationMessages[type] : messages[type];
  const optionalFields = Object.entries(pageOptionalFields[type] ?? {}).filter(([key]) => Object.hasOwn(message, key));
  if (shape ? !wireShape(message, type, shape) :
    !exact(message, { type: value => value === type, ...pageMessages[type], ...Object.fromEntries(optionalFields) })) {
    return fixedError('MESSAGE_SHAPE');
  }
  if (type === 'collect' && message.revision !== message.choices.revision) return fixedError('PROMPT_CONTEXT');
  if (type === 'cloudflare-upgrade' && (pending?.key !== 'cloudflare.paid' || message.request !== pending.request))
    return fixedError('REPLY_CORRELATION');
  if (type === 'ui-ready' && message.catalog !== session.catalog) return fixedError('SESSION_PIN');
  if ('run' in message && message.run !== session?.run) return fixedError('SESSION_RUN');
  if (navigationType) {
    return Buffer.byteLength(JSON.stringify(message), 'utf8') > framing.maxPayloadBytes ?
      fixedError('FRAME_LENGTH') : validateNavigation(message, session);
  }
  if (type === 'hello' || type === 'hello-ack') {
    return matches(['build', 'catalog'], message, session) ? valid() : fixedError('SESSION_PIN');
  }
  if ('lease' in message && message.lease !== session?.lease) return fixedError('SESSION_LEASE');
  if (type === 'prompt') {
    if (!contextValid(message)) return fixedError('PROMPT_CONTEXT');
    if (session.revision !== undefined && message.revision !== session.revision) {
      return fixedError('SESSION_REVISION');
    }
    const entry = prompts[message.key];
    if (entry.localOnly && channel !== 'local') return fixedError('MESSAGE_CHANNEL');
    if (entry.gate === 'doctorState' && !gates.doctorState(message, session)) {
      return fixedError('PROMPT_CAPABILITY');
    }
  }
  if (type === 'reply') {
    const decision = replyDecision(pending, message, session);
    if (!decision.ok) return decision;
    if (session.revision !== undefined && pending.revision !== session.revision) {
      return fixedError('SESSION_REVISION');
    }
  }
  if (type === 'consumed') {
    if (!pending) return fixedError('NO_PENDING');
    if (!matches(correlation.consumed, pending, message)) return fixedError('CONSUMED_CORRELATION');
    if (pending.type === 'prompt' && session.revision !== undefined && pending.revision !== session.revision) {
      return fixedError('SESSION_REVISION');
    }
  }
  if (type === 'provider-control') {
    if (!pending || pending.type !== 'operation-open' || pending.mode !== 'browser' ||
      !matches(['operation', 'request', 'binding'], pending, message)) return fixedError('OPERATION_CORRELATION');
  }
  if (type === 'operation-open') {
    const allowed = (message.provider !== 'google' || message.mode === 'browser') &&
      session.operations?.some(operation => matches(['operation', 'provider', 'binding'], operation, message) &&
        operation.modes.includes(message.mode));
    if (!allowed) return fixedError('OPERATION_CAPABILITY');
  }
  if (type === 'operation-result') {
    if (!pending || pending.type !== 'operation-open' ||
      !matches(correlation.operationResult, pending, message)) return fixedError('OPERATION_CORRELATION');
    if (message.result === 'verified' && !session.operationProofs?.some(proof =>
      matches(['operation', 'request', 'binding'], message, proof))) return fixedError('OPERATION_PROOF');
  }
  return Buffer.byteLength(JSON.stringify(message), 'utf8') > framing.maxPayloadBytes ?
    fixedError('FRAME_LENGTH') : valid();
}

function validateSetupUpdate(message, session) {
  const { progressPhases, progress } = protocol.routeAUpdate;
  const version = item => typeof item === 'string' && /^[0-9]{1,9}(?:\.[0-9]{1,9}){2}$/u.test(item);
  if (session?.routeA !== true || message?.run !== session.run || message.lease !== session.lease) return false;
  if (message.type === 'setup-update-progress') {
    return session.role === 'kit' && wireShape(message, message.type, { ...progress,
      phase: phase => progressPhases.includes(phase) &&
        progressPhases.indexOf(phase) > progressPhases.indexOf(session.phase) &&
        (session.phase !== undefined || phase === 'checking'),
      ...(message.phase === 'verified' ? { version } : {}) });
  }
  return session.role === 'cli' && version(session.resolvedVersion) && message.type === 'journey-presentation' &&
    wireShape(message, message.type, { run: 'id', lease: 'id', payload: value => exact(value, {
      type: item => item === 'setup-update-proof', run: item => item === session.run,
      hostname: item => hostname(item) && (!session.hostname || item === session.hostname),
      version: item => item === session.resolvedVersion,
      status: item => item === 'verified', connection: item => item === 'verified',
      daily: item => ['on', 'absent'].includes(item),
    }) });
}

function snapshot(value) {
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).map(([key, child]) => [key, snapshot(child)]);
  return Object.freeze(Array.isArray(value) ? entries.map(([, child]) => child) : Object.fromEntries(entries));
}

function invalidateLease(state) {
  return {
    lease: null, nextSeq: null, pending: null, submission: null, operationResult: null,
    negotiating: null, paused: true, awaitingGrant: false, heartbeatTick: null, workTick: null,
    highestSeq: Math.max(state.highestSeq ?? 0, state.nextSeq ?? 0),
    retiredLeases: state.lease ? Object.freeze([...(state.retiredLeases ?? []), state.lease]) :
      state.retiredLeases,
  };
}

// State and local lifecycle events come from the trusted broker, never from the
// wire. Route already direction-checked frames here. Rejections share old state.
function reducePending(state, message) {
  const reject = error => ({ ok: false, error, state, approved: false });
  const update = (changes, approved = false) =>
    ({ ok: true, state: Object.freeze({ ...state, ...changes }), approved });
  if (record(message) && Reflect.ownKeys(message).length === 1 && oracle.trustedEvents.includes(message.event)) {
    return update(invalidateLease(state));
  }
  const pending = state.pending;
  const decision = validateMessage(message, state, pending);
  if (!decision.ok) return reject(decision.error);
  switch (message.type) {
    case 'hello':
      if (pending) return reject('PENDING_BUSY');
      if (state.negotiating) return reject('NEGOTIATION_ORDER');
      return update({ ...invalidateLease(state), negotiating: message.producer });
    case 'hello-ack':
      if (!state.negotiating) return reject('NEGOTIATION_ORDER');
      if (state.retiredLeases?.includes(message.lease)) return reject('LEASE_REPLAY');
      if (message.nextSeq <= (state.highestSeq ?? 0)) return reject('SEQ_NOT_GRANTED');
      return update({ lease: message.lease, nextSeq: message.nextSeq, negotiating: null, paused: false,
        highestSeq: message.nextSeq, awaitingGrant: false });
    case 'prompt':
    case 'operation-open':
      if (pending) return reject('PENDING_BUSY');
      if (message.seq !== state.nextSeq) return reject('SEQ_NOT_GRANTED');
      if (state.usedRequests?.includes(message.request)) return reject('REQUEST_REPLAY');
      return update({ pending: snapshot(message), nextSeq: null, highestSeq: message.seq,
        usedRequests: Object.freeze([...(state.usedRequests ?? []), message.request]),
        submission: null, operationResult: null, awaitingGrant: false });
    case 'reply':
      if (state.submission) return reject('REPLY_DUPLICATE');
      return update({ submission: message.action });
    case 'consumed': {
      if (!state.submission && !state.operationResult) return reject('CONSUMED_EARLY');
      const operationOutcomes = { verified: 'accepted', cancelled: 'declined', expired: 'paused', failed: 'invalid' };
      const expected = pending.type === 'prompt' ? actionOutcomes[state.submission] ?? 'accepted' :
        operationOutcomes[state.operationResult];
      if (message.outcome !== expected && message.outcome !== 'invalid') return reject('CONSUMED_OUTCOME');
      if (message.outcome === 'paused') return update(invalidateLease(state));
      const approved = message.outcome === 'accepted' && approvalActions.includes(state.submission);
      return update({ pending: null, submission: null, operationResult: null, awaitingGrant: true }, approved);
    }
    case 'lease-ready':
      if (pending || !state.awaitingGrant || message.nextSeq !== state.highestSeq + 1) {
        return reject('SEQ_NOT_GRANTED');
      }
      return update({ nextSeq: message.nextSeq, highestSeq: message.nextSeq, awaitingGrant: false });
    case 'status':
      if (state.workTick != null && message.workTick < state.workTick) return reject('TICK_ORDER');
      return update({ workTick: message.workTick });
    case 'heartbeat':
      if (state.heartbeatTick != null && message.tick <= state.heartbeatTick) return reject('TICK_ORDER');
      return update({ heartbeatTick: message.tick });
    case 'operation-result':
      if (state.operationResult) return reject('OPERATION_DUPLICATE');
      return update({ operationResult: message.result });
    default:
      return reject('MESSAGE_CHANNEL');
  }
}

module.exports = { decodeFrame, validateMessage, validateReply, canonicalBinding, reducePending, validateSetupUpdate };
