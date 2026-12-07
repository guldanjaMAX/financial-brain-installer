import { createHash } from 'node:crypto';
import { inspectInstallerSources } from './installer-source-state.mjs';

const SOURCES = Object.freeze(['folder', 'drive', 'gmail', 'calendar']);
const CALLBACKS = Object.freeze(['previewSource', 'loadApprovedSource', 'readSourceEvidence',
  'previewConnection', 'applyApprovedConnection', 'queryAnswer', 'readOnlyCheckup', 'reopenSameBrain']);
const count = value => value === null || (Number.isSafeInteger(value) && value >= 0);
const percent = value => Number.isSafeInteger(value) && value >= 0 && value <= 100;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const dates = value => value && day(value.from) && day(value.through) && value.from <= value.through;
function quote(value) {
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new TypeError('INVALID_UNICODE');
  return '"' + value.replace(/["\\\x00-\x1f]/g, char => char === '"' ? '\\"' : char === '\\' ? '\\\\' :
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`) + '"';
}
// Canonical v2 binding bytes. No identifier normalization and no floating point scopes.
function canonical(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'boolean') return String(value);
  if (Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort();
    if (keys.some(key => !/^[\x20-\x7e]+$/.test(key))) throw new TypeError('INVALID_BINDING_KEY');
    return '{' + keys.map(key => quote(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  throw new TypeError('INVALID_BINDING_VALUE');
}
const hash = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const copy = value => JSON.parse(canonical(value));
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
const equal = (left, right) => canonical(left) === canonical(right);
const sameBrain = (value, identity) => value?.manifestIdentity === identity.manifestIdentity &&
  value?.brainIdentity === identity.brainIdentity;
function sourcePreview(value, source) {
  if (!value || value.sourceId !== source.sourceId || !equal(value.scope, source.scope) ||
      !Number.isSafeInteger(value.previewRevision) || value.previewRevision < 1 || !count(value.count) ||
      !text(value.costRevision) || !((value.from === null && value.through === null) || dates(value))) {
    throw new TypeError('INVALID_SOURCE_PREVIEW');
  }
  return copy({ sourceId: value.sourceId, scope: value.scope, previewRevision: value.previewRevision,
    count: value.count, from: value.from, through: value.through, costRevision: value.costRevision });
}
function connectionPreview(value, identity) {
  if (!sameBrain(value, identity) || !/^[a-f0-9]{64}$/.test(value.previewDigest) ||
      !Array.isArray(value.summary) || value.summary.length > 25 ||
      !value.summary.every(row => text(row.changeKind) && text(row.targetLabel))) {
    throw new TypeError('INVALID_CONNECTION_PREVIEW');
  }
  return copy({ ...identity, previewDigest: value.previewDigest, summary: value.summary.map(row =>
    ({ changeKind: row.changeKind, targetLabel: row.targetLabel })) });
}
function contractOkay(answer) {
  const p = answer?.parts;
  return Array.isArray(p) && p.length === 5 &&
    ['figure-period', 'coverage', 'gaps', 'estimates', 'how-to-check'].every((kind, i) => p[i]?.kind === kind) &&
    p[0].figureMinor === answer.figureMinor && dates(p[0].period) && equal(p[0].period, answer.period) &&
    dates(p[1]) && Array.isArray(p[1].accountLast4) && p[1].accountLast4.every(v => /^\d{4}$/.test(v)) &&
    Array.isArray(p[2].entries) && p[2].entries.every(g => text(g.reason) && text(g.missing) &&
      (g.amountMinor === null || Number.isSafeInteger(g.amountMinor))) &&
    Array.isArray(p[3].entries) && p[3].entries.every(e => e.likely === true && text(e.reason) &&
      (e.amountMinor === null || Number.isSafeInteger(e.amountMinor))) && text(p[4].text);
}
/** Evaluate existing product output. This does not render an answer or compute a replacement score. */
function evaluateAnswer(answer, source, item, evidence, identity) {
  const reasons = [];
  const add = reason => reasons.push(reason);
  const truth = item?.truth;
  if (!answer || answer.answered !== true || answer.refusal === true ||
      (!Number.isSafeInteger(answer.figureMinor) && answer.figureMinor !== null)) add('answer-refusal');
  if (!source || !item || !sameBrain(evidence, identity) || answer?.sourceId !== source.sourceId ||
      answer?.itemId !== item.itemId || item.accepted !== true || item.stored !== true || item.queryVisible !== true ||
      evidence.unavailable === true || !Number.isSafeInteger(evidence.accepted) || evidence.accepted < 1 ||
      !Number.isSafeInteger(evidence.stored) || evidence.stored < 1 || !Number.isSafeInteger(evidence.queryVisible) ||
      evidence.queryVisible < 1 || !text(answer?.receiptId) || !text(evidence.receiptId) || answer?.sourceReceipt !== evidence.receiptId) add('answer-source-identity');
  if (!truth || truth.independent !== true || !Number.isSafeInteger(truth.figureMinor) || !dates(truth.period)) add('independent-truth-missing');
  const computed = truth?.dataConfidence;
  const reported = answer?.confidence;
  const dataProved = computed?.computed === true && text(computed.evidenceId) && percent(computed.percent);
  const model = reported?.modelPercent;
  if (!dataProved || !reported || !percent(reported.dataPercent) || !percent(reported.percent) ||
      reported.dataPercent !== computed.percent || !(model === null || percent(model)) ||
      (model !== null && model > computed.percent) ||
      reported.percent !== Math.min(computed.percent, model ?? computed.percent)) add('answer-confidence');
  const wrong = truth && (answer?.figureMinor !== truth.figureMinor || !dates(answer?.period) || !equal(answer.period, truth.period));
  if (wrong) add(Number(reported?.percent) >= 90 ? 'wrong-at-high' : 'answer-truth-mismatch');
  const citation = answer?.citation;
  if (!citation || citation.usable !== true || citation.sourceId !== source?.sourceId ||
      citation.itemId !== item?.itemId || !text(citation.locator) || item?.citation?.usable !== true ||
      item.citation.locator !== citation.locator || item.citation.sourceId !== source?.sourceId ||
      item.citation.itemId !== item.itemId) add('answer-citation');
  if (!contractOkay(answer) || !truth?.coverage || !answer?.parts?.[1] ||
      !equal({ accountLast4: answer.parts[1].accountLast4, from: answer.parts[1].from, through: answer.parts[1].through },
        truth.coverage)) add('answer-contract');
  const includesDisclosures = (required, actual) => Array.isArray(required) && Array.isArray(actual) &&
    required.every(entry => actual.some(value => equal(entry, value)));
  if ((truth?.gaps && !includesDisclosures(truth.gaps, answer?.parts?.[2]?.entries)) ||
      (truth?.estimates && !includesDisclosures(truth.estimates, answer?.parts?.[3]?.entries))) add('answer-evidence-disclosures');
  if (reported?.percent < 100 && (!answer?.parts?.[2]?.entries?.length ||
      !answer.parts[2].entries.every(g => text(g.reason) && text(g.missing)))) add('answer-gap-explanation');
  return reasons;
}

/**
 * Offline-capable orchestration. Adapters keep ordinary product authorization and credentials.
 * checkpoint.read/write store only operation identity, never answers, items, paths or approvals.
 */
export async function runInstallerJourney({ manifest, session, product, checkpoint, clock, connectionReceipt }) {
  if (!text(manifest?.manifestIdentity) || !text(manifest?.brainIdentity) || !text(session?.run) ||
      typeof session.askSetup !== 'function' || typeof clock?.now !== 'function' ||
      !CALLBACKS.every(name => typeof product?.[name] === 'function')) throw new TypeError('JOURNEY_INTERFACE');
  const identity = freeze({ manifestIdentity: manifest.manifestIdentity, brainIdentity: manifest.brainIdentity });
  const run = session.run;
  const inputSources = copy(manifest.sources ?? []);
  if (!Array.isArray(inputSources) || new Set(inputSources.map(s => s.sourceId)).size !== inputSources.length ||
      inputSources.some(s => !SOURCES.includes(s.sourceId) || typeof s.selected !== 'boolean' ||
        (s.selected && (!s.scope || Array.isArray(s.scope) || typeof s.scope !== 'object')))) throw new TypeError('SOURCE_ID');
  const sources = freeze(inputSources.filter(s => s.selected));
  const startedAt = clock.now();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) throw new TypeError('JOURNEY_CLOCK');
  let latestNow = startedAt;
  const now = () => {
    const tick = clock.now();
    if (!Number.isSafeInteger(tick) || tick < latestNow) throw new TypeError('JOURNEY_CLOCK');
    latestNow = tick;
    return tick;
  };
  const reasons = new Set();
  const metrics = { approvalChecks: 0, sourceApprovalChecks: 0, connectionApprovalChecks: 0, leaseChecks: 0, truthChecks: 0,
    previewCalls: 0, loadCalls: 0, evidenceCalls: 0, queryCalls: 0 };
  const previews = new Map();
  const approved = new Set();
  const rows = new Map(sources.map(source => [source.sourceId, { sourceId: source.sourceId, selected: true, approval: 'pending' }]));
  let journal = { schema: 1, run, ...identity, pending: null };
  let checkpointBlocked = false;
  let interrupted = false;
  let connectionVerified = connectionReceipt?.verified === true && sameBrain(connectionReceipt, identity);
  let backgroundContinuing = false;
  let answer = null;
  let usefulAnswer = false;
  let checkupVerified = false;
  let reopenVerified = false;
  let answerAccepted = false;
  let lastWorkAt = null;
  let lastHeartbeatAt = null;
  let workTick = 0;
  let heartbeatTick = -1;
  const reason = code => reasons.add(code);
  const status = (operation, state, code) => session.reportStatus?.(freeze({ operation, state, reason: code,
    workTick: Math.max(0, workTick) }));
  const binding = (operation, scope) => hash({ schema: 2, run, ...identity, operation, scope });
  const request = (operation, extra = {}) => Object.freeze({ operation, run, ...identity, ...extra });
  const reportProgress = update => {
    if (!update || !Number.isSafeInteger(update.workTick) || !Number.isSafeInteger(update.heartbeatTick) ||
        update.workTick < 0 || update.heartbeatTick < 0 || update.workTick < workTick || update.heartbeatTick < heartbeatTick) return;
    const at = now();
    if (update.workTick > workTick) lastWorkAt = at;
    if (update.heartbeatTick > heartbeatTick) lastHeartbeatAt = at;
    workTick = update.workTick;
    heartbeatTick = update.heartbeatTick;
    status('source.load', 'running', at - startedAt > 300_000 ? 'long-wait' : 'work-update');
  };
  const save = async pending => {
    if (checkpointBlocked) throw new Error('CHECKPOINT_BLOCKED');
    journal = { schema: 1, run, ...identity, pending };
    if (checkpoint?.write) await checkpoint.write(freeze(copy(journal)));
  };
  const load = request => { metrics.loadCalls++; return product.loadApprovedSource(request); };
  const execute = async (operation, extra, callback) => {
    if (checkpointBlocked || interrupted || journal.pending) throw new Error('OPERATION_PENDING');
    const stableScope = Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'reportProgress'));
    const pending = { operation, operationId: binding(operation, stableScope),
      sourceId: extra.sourceId ?? null, scopeDigest: extra.scopeDigest ?? null };
    try {
      await save(pending);
      const result = await callback(request(operation, { ...extra, operationId: pending.operationId }));
      await save(null);
      return result;
    } catch {
      interrupted = true;
      // Keep an uncertain intent. Reopen inspects evidence; it never repeats this write.
      throw new Error('OPERATION_INTERRUPTED');
    }
  };
  if (checkpoint?.read) {
    try {
      const prior = await checkpoint.read();
      if (prior !== null && prior !== undefined) {
        if (prior.schema !== 1 || !sameBrain(prior, identity)) { checkpointBlocked = true; reason('checkpoint-identity'); }
        else if (prior.pending) { journal = copy(prior); interrupted = true; reason('interrupted-operation'); }
      }
    } catch { checkpointBlocked = true; reason('checkpoint-unavailable'); }
  }
  const ask = async (key, context, digest) => {
    metrics.approvalChecks++;
    if (key === 'source.review') metrics.sourceApprovalChecks++;
    if (key === 'connection.preview') metrics.connectionApprovalChecks++;
    try { return await session.askSetup(key, freeze(copy(context)), digest) === true; }
    catch { reason('session-paused'); interrupted = true; return false; }
  };
  const preview = async source => {
    metrics.previewCalls++;
    return sourcePreview(await product.previewSource(request('source.preview', {
      sourceId: source.sourceId, scope: source.scope })), source);
  };
  const evidence = async source => {
    metrics.evidenceCalls++;
    const reviewed = previews.get(source.sourceId);
    const scopeDigest = reviewed ? hash(reviewed) : hash({ sourceId: source.sourceId, scope: source.scope });
    try {
      const result = await product.readSourceEvidence(request('source.evidence', {
        sourceId: source.sourceId, scope: source.scope, scopeDigest }));
      if (!sameBrain(result, identity) || result.sourceId !== source.sourceId ||
          result.scopeDigest !== scopeDigest || (reviewed && result.previewRevision !== reviewed.previewRevision)) {
        throw new Error('EVIDENCE_IDENTITY');
      }
      // Take a snapshot so a later adapter mutation cannot replace independent truth.
      rows.set(source.sourceId, { ...structuredClone(result), sourceId: source.sourceId, selected: true,
        approval: approved.has(source.sourceId) ? 'approved' : 'pending' });
    } catch {
      reason('source-evidence-unavailable');
      rows.set(source.sourceId, { sourceId: source.sourceId, selected: true,
        approval: approved.has(source.sourceId) ? 'approved' : 'pending', unavailable: true });
    }
    return rows.get(source.sourceId);
  };
  // Review every selected source before any remaining-load handoff is possible.
  if (!checkpointBlocked && !interrupted) {
    for (const source of sources) {
      try {
        const reviewed = await preview(source);
        previews.set(source.sourceId, freeze(reviewed));
        const scopeDigest = hash(reviewed);
        const context = { sourceId: source.sourceId, scopeDigest, previewRevision: reviewed.previewRevision,
          count: reviewed.count, from: reviewed.from, through: reviewed.through, costRevision: reviewed.costRevision };
        if (await ask('source.review', context, binding('source.load', reviewed))) approved.add(source.sourceId);
      } catch { reason('source-preview-unavailable'); }
    }
    if (!connectionVerified) try {
      const reviewed = connectionPreview(await product.previewConnection(request('connection.preview')), identity);
      const context = { manifestIdentity: identity.manifestIdentity, previewDigest: reviewed.previewDigest, summary: reviewed.summary };
      if (await ask('connection.preview', context, binding('connection.apply', reviewed))) {
        const current = connectionPreview(await product.previewConnection(request('connection.preview')), identity);
        if (!equal(reviewed, current)) reason('connection-preview-changed');
        else {
          const result = await execute('connection.apply', { previewDigest: reviewed.previewDigest }, product.applyApprovedConnection);
          connectionVerified = result?.verified === true && sameBrain(result, identity);
          if (!connectionVerified) reason('connection-identity');
        }
      } else reason('connection-not-approved');
    } catch { reason('connection-interrupted'); }
  }
  const allApprovals = () => connectionVerified && sources.every(source => approved.has(source.sourceId));
  const validLease = (lease, source, scopeDigest) => {
    metrics.leaseChecks++;
    return allApprovals() && lease && text(lease.leaseId) && sameBrain(lease, identity) && lease.run === run &&
      lease.sourceId === source.sourceId && lease.scopeDigest === scopeDigest && lease.alive === true &&
      lease.nonInteractive === true && lease.detached === true && Number.isSafeInteger(lease.expiresAt) && lease.expiresAt > now();
  };
  if (!checkpointBlocked && !interrupted) {
    for (const source of sources) {
      const reviewed = previews.get(source.sourceId);
      if (!approved.has(source.sourceId) || !reviewed) continue;
      let current;
      try { current = await preview(source); } catch { current = null; }
      if (!current || !equal(current, reviewed)) {
        approved.delete(source.sourceId);
        reason('source-preview-changed');
      }
    }
  }
  for (const source of sources) {
    const reviewed = previews.get(source.sourceId);
    if (!checkpointBlocked && !interrupted && approved.has(source.sourceId) && reviewed) {
      try {
        await execute('source.load.first-batch', { sourceId: source.sourceId, scope: source.scope,
          scopeDigest: hash(reviewed), previewRevision: reviewed.previewRevision, backgroundAllowed: false,
          reportProgress }, load);
      } catch { reason('source-load-interrupted'); }
    }
    let row = await evidence(source);
    if (!checkpointBlocked && !interrupted && row.remaining > 0 && reviewed) {
      const scopeDigest = hash(reviewed);
      if (validLease(row.workerLease, source, scopeDigest)) {
        try {
          await execute('source.load.remaining', { sourceId: source.sourceId, scope: source.scope,
            scopeDigest, previewRevision: reviewed.previewRevision, workerLease: freeze(copy(row.workerLease)),
            backgroundAllowed: true, reportProgress }, load);
          row = await evidence(source);
          backgroundContinuing = validLease(row.workerLease, source, scopeDigest) || backgroundContinuing;
        } catch { reason('remaining-load-interrupted'); }
      }
    }
  }
  session.showSources?.(inspectInstallerSources([...rows.values()]));
  // Ordinary question entry and a source-derived suggestion use the existing product answer route.
  let chosenSource = null;
  let chosenItem = null;
  let chosenEvidence = null;
  for (const source of sources) {
    const row = rows.get(source.sourceId);
    if (!approved.has(source.sourceId) || row.unavailable) continue;
    const items = Array.isArray(row.items) ? row.items : [];
    const item = items.find(item => item.accepted === true && item.stored === true && item.queryVisible === true && text(item.question));
    if (item) { chosenSource = source; chosenItem = item; chosenEvidence = row; break; }
  }
  const question = text(session.question) ? session.question : chosenItem?.question ?? 'What do the available approved records show?';
  try {
    metrics.queryCalls++;
    const rawAnswer = await product.queryAnswer(request('answer.query', { sourceId: chosenSource?.sourceId ?? null,
      itemId: chosenItem?.itemId ?? null, scope: chosenSource?.scope ?? null, question }));
    answer = structuredClone(rawAnswer);
    metrics.truthChecks++;
    const verdict = evaluateAnswer(answer, chosenSource, chosenItem, chosenEvidence, identity);
    verdict.forEach(reason);
    usefulAnswer = verdict.length === 0;
    if (usefulAnswer && !checkpointBlocked && !interrupted) {
      answerAccepted = await ask('answer.check', { answerReceipt: answer.receiptId, sourceReceipt: answer.sourceReceipt },
        binding('answer.check', { sourceId: chosenSource.sourceId, itemId: chosenItem.itemId,
          answerReceipt: answer.receiptId, sourceReceipt: answer.sourceReceipt }));
    }
  } catch { reason('answer-unavailable'); }
  if (!checkpointBlocked && !interrupted && connectionVerified) {
    try {
      const result = await execute('checkup.read-only', { readOnly: true }, product.readOnlyCheckup);
      checkupVerified = result?.verified === true && result.readOnly === true && result.writes === 0 && sameBrain(result, identity);
      if (!checkupVerified) reason('checkup-not-read-only');
    } catch { reason('checkup-interrupted'); }
    if (!interrupted && usefulAnswer && answerAccepted) {
      try {
        const result = await execute('brain.reopen', {}, product.reopenSameBrain);
        reopenVerified = result?.verified === true && sameBrain(result, identity);
        if (!reopenVerified) reason('reopen-identity');
      } catch { reason('reopen-interrupted'); }
    }
  }
  // Recheck expiry at receipt time, after potentially slow question/checkup/reopen callbacks.
  backgroundContinuing = !checkpointBlocked && !interrupted && sources.some(source => {
    const row = rows.get(source.sourceId);
    const reviewed = previews.get(source.sourceId);
    return row.remaining > 0 && reviewed && validLease(row.workerLease, source, hash(reviewed));
  });
  const sourceStates = inspectInstallerSources([...rows.values()]);
  const complete = sources.length > 0 && sourceStates.filter(s => s.selected).every(s => s.phase === 'checked') &&
    usefulAnswer && answerAccepted && connectionVerified && checkupVerified && reopenVerified && reasons.size === 0;
  const elapsedMs = now() - startedAt;
  return { schema: 1, run, ...identity, status: complete ? 'complete' : 'needs-help', sources: sourceStates,
    answer, usefulAnswer, answerAccepted, connectionVerified, checkupVerified, reopenVerified,
    backgroundContinuing, reasonCodes: [...reasons], metrics,
    liveness: { elapsedMs, lastWorkAt, lastHeartbeatAt, longWait: elapsedMs > 300_000 },
    integrationDependencies: ['confidence-display-policy', 'product-callback-adapters', 'native-same-candidate-proof'] };
}
