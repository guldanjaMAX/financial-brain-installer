import { withSetupTimings, setupTimingStep } from './setup-timings.mjs';
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installerDigest } from './installer-session.mjs';
import { PUBLIC_INSTALL_SMOKE_CONTENT } from '../worker/src/lib/install-smoke.js';
import { INSTALL_SMOKE_QUESTION } from '../worker/src/lib/document-answer-reading.js';

const id = () => randomBytes(16).toString('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const loadLimit = '3';
const loadingRetries = 2;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const noteValid = note => ['created', 'updated', 'unchanged'].includes(note?.document_status) &&
  note.source_status === 'ready' && [null, 0].includes(note.vector_remaining) &&
  note.contains_customer_data === false && note.stored_identifiers === false &&
  note.checked_via === 'deployed_authenticated_ingest';
const filesValid = value => count(value?.accepted) && count(value.skipped) && count(value.refused) &&
  count(value.remaining) && (value.complete === true || value.complete === false);
const needsFinishCheck = finish => ['loading', 'unconfirmed'].includes(finish.files) ||
  (finish.connection === 'verified' && finish.answerReceipt === null);

function finishResult(finish, manifestIdentity, remainingFiles) {
  const pendingItems = [];
  if (remainingFiles || ['loading', 'unconfirmed', 'partial'].includes(finish.files)) pendingItems.push('first-files');
  if (!finish.answerReceipt) pendingItems.push('first-answer');
  if (finish.connection === 'loading') pendingItems.push('claude');
  if (finish.google === 'pending') pendingItems.push('google');
  return pendingItems.length ? { status: 'pending', manifestIdentity, finishAllowed: true, pendingItems,
    ...(remainingFiles ? { remainingFiles: true } : {}) } : { status: 'verified', manifestIdentity };
}

async function checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain,
  cancelled = () => false, observe = () => {} }) {
  let cited = false;
  observe({ phase: 'answer', answerStatus: 'pending' });
  try {
    cited = (await answer(manifest))?.cited === true;
    observe({ phase: 'answer-checked', answerStatus: cited ? 'cited' : 'uncited' });
  } catch { observe({ phase: 'answer-checked', answerStatus: 'error' }); }
  assertSameBrain();
  if (!cited || cancelled()) return null;
  const answerReceipt = id();
  const context = { answerReceipt, sourceReceipt: note.receiptId };
  const binding = installerDigest({ run: session.run, ...identity, ...context });
  observe({ phase: 'owner-match' });
  const reply = await session.askSetup('answer.check', context, { revision: input.revision, digest: binding }, {
    type: 'answer-preview', run: session.run, binding, ...context, question: INSTALL_SMOKE_QUESTION,
    figurePeriod: PUBLIC_INSTALL_SMOKE_CONTENT, coverage: 'The public test note.', gaps: 'This check covers only the public test note.',
    estimates: 'No estimates.', sourceCheck: 'Compare the answer with the cited public test note.',
  });
  const matched = reply.action === 'matched' && reply.value === true;
  observe({ phase: 'answer-checked', answerStatus: matched ? 'matched' : 'unmatched' });
  return matched ? answerReceipt : null;
}

function readReceipt(manifest, identity, kind, valid) {
  const path = join(dirname(manifest), `SETUP-${kind}-PROOF.json`);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (saved.schema !== 1 || saved.manifestIdentity !== identity.manifestIdentity ||
        saved.brainIdentity !== identity.brainIdentity || !/^[a-f0-9]{32}$/.test(saved.receiptId) || !valid(saved.proof)) return null;
    return saved;
  } catch { return null; }
}

function saveReceipt(manifest, identity, kind, proof) {
  const receipt = { schema: 1, ...identity, receiptId: id(), proof };
  const path = join(dirname(manifest), `SETUP-${kind}-PROOF.json`);
  const temporary = `${path}.${receipt.receiptId}`;
  try {
    writeFileSync(temporary, JSON.stringify(receipt), { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
  return receipt;
}

const noteSmokeChecks = new Set([
  'smoke-manifest', 'final-host', 'durable-admin-key', 'ingest-request', 'ingest-response',
  'ingest-acknowledgment', 'ingest-accepted', 'ingest-identity', 'source-receipt',
]);
const noteErrorCodes = new Set([
  'NETWORK_UNREACHABLE', 'INSTALL_SMOKE_FINAL_HOST_REQUIRED', 'INSTALL_SMOKE_DURABLE_ADMIN_KEY_UNAVAILABLE',
  'INSTALL_SMOKE_INGEST_UNCONFIRMED', 'INSTALL_SMOKE_INGEST_REFUSED', 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED',
  'INSTALLER_HOST_INVALID', 'INSTALLER_RECORD_CHANGED', 'EACCES', 'EPERM', 'ENOENT', 'EEXIST', 'ENOSPC', 'EIO', 'EBUSY', 'EROFS',
]);
const validHttpStatus = value => Number.isInteger(value) && value >= 100 && value <= 599;

function recordNoteOutcome(manifest, status, check, http, error) {
  let temporary, created = false;
  try {
    const file = join(dirname(manifest), 'SETUP-NOTE-PRODUCER.json');
    const failed = status === 'pending';
    const code = error?.code;
    const errorCode = noteErrorCodes.has(code) ? code : failed && check === 'note-proof' && error === undefined
      ? 'NOTE_PROOF_INVALID' : null;
    const errorClass = failed && !errorCode ? (error instanceof TypeError ? 'TypeError' :
      error instanceof SyntaxError ? 'SyntaxError' : 'Error') : null;
    const statusCode = error?.httpStatus;
    const httpStatus = failed ? (validHttpStatus(statusCode) ? statusCode : http) : null;
    temporary = `${file}.${id()}`;
    // Exact fields only. Raw exception text and receipts may contain private data.
    writeFileSync(temporary, JSON.stringify({ schema: 1, status, failedCheck: failed ? check : null,
      errorCode, errorClass, httpStatus }), { flag: 'wx', mode: 0o600 });
    created = true;
    renameSync(temporary, file);
  } catch { /* A diagnostic write must never determine the producer result. */ }
  finally { if (created) try { rmSync(temporary, { force: true }); } catch {} }
}

export async function recordInstallerPublicNote({ manifest, identity, smoke, assertSameBrain }) {
  const diagnosticsEnabled = process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS === '1';
  const smokeOptions = { deferProjection: true };
  let status = 'pending', check = 'note-proof-read', http = null, failure;
  if (diagnosticsEnabled) smokeOptions.observeNoteCheck = (step, responseStatus) => {
    if (!noteSmokeChecks.has(step)) return;
    check = step;
    http = validHttpStatus(responseStatus) ? responseStatus : null;
  };
  try {
    if (!readReceipt(manifest, identity, 'NOTE', noteValid)) {
      check = 'smoke';
      const note = await smoke(manifest, smokeOptions);
      http = null;
      check = 'same-brain';
      assertSameBrain();
      check = 'note-proof';
      if (!noteValid(note)) return { status: 'pending' };
      const { document_status, source_status, vector_remaining, contains_customer_data, checked_via, stored_identifiers } = note;
      check = 'note-proof-write';
      saveReceipt(manifest, identity, 'NOTE', { document_status, source_status, vector_remaining,
        contains_customer_data, checked_via, stored_identifiers });
    }
    status = 'recorded';
    return { status: 'recorded' };
  } catch (error) { failure = error; return { status: 'pending' }; }
  finally { if (diagnosticsEnabled) recordNoteOutcome(manifest, status, check, http, failure); }
}

async function readFirstFiles({ manifest, identity, input, session, ingest, assertSameBrain, retrySleep }) {
  if (!input.selectedFolder) return { state: 'skipped' };
  const saved = JSON.parse(readFileSync(join(dirname(manifest), 'CREATE-STARTED.json'), 'utf8'));
  if (saved.schema !== 2 || saved.identity?.manifestIdentity !== identity.manifestIdentity ||
      saved.identity?.accountId !== input.identity.accountId || saved.arguments?.[6] !== input.selectedFolder ||
      saved.choices?.folderSelection?.mode !== 'selected' || saved.choices.revision !== input.revision ||
      !digest(saved.folderIdentity) || !digest(input.scopeDigest) || !digest(input.costRevision) || saved.choicesDigest !== installerDigest({
        schema: 2, build: saved.build, revision: input.revision, choices: saved.choices, folderIdentity: saved.folderIdentity,
      })) throw new Error('INSTALLER_FOLDER_CHANGED');
  const scopeDigest = installerDigest({ ...identity, folderIdentity: saved.folderIdentity, choicesDigest: saved.choicesDigest,
    costRevision: input.costRevision });
  const valid = value => value?.scopeDigest === scopeDigest && filesValid(value);
  const prior = readReceipt(manifest, identity, 'FILES', valid);
  if (prior) return { state: 'loading', proof: prior.proof, approved: true };
  if (input.repairDaily === true) return { state: 'skipped' };
  if (!readReceipt(manifest, identity, 'FOLDER', value => value?.scopeDigest === scopeDigest)) {
    const context = { sourceId: 'folder', scopeDigest: input.scopeDigest, previewRevision: input.revision,
      count: null, from: null, through: null, costRevision: input.costRevision };
    const reply = await session.askSetup('source.review', context, { revision: input.revision,
      digest: installerDigest({ run: session.run, ...identity, ...context, folderBinding: scopeDigest }) });
    if (reply.action === 'decline') return { state: 'skipped' };
    if (reply.action !== 'approve' || reply.value !== true) throw new Error('INSTALLER_FOLDER_CHANGED');
    assertSameBrain();
    // Source approval survives an interrupted first load. Its receipt grants
    // no authority to replace a later folder choice or a stale native task.
    saveReceipt(manifest, identity, 'FOLDER', { scopeDigest });
  }
  let result;
  for (let attempt = 0; attempt <= loadingRetries; attempt++) {
    if (attempt) {
      await retrySleep(attempt * 2_000);
      assertSameBrain();
      if (!readReceipt(manifest, identity, 'FOLDER', value => value?.scopeDigest === scopeDigest)) {
        throw new Error('INSTALLER_FOLDER_CHANGED');
      }
    }
    try {
      result = await setupTimingStep('first-files-load', null, () => ingest(manifest, input.selectedFolder, loadLimit),
        value => value.created + value.updated + value.unchanged);
      break;
    } catch {
      if (attempt === loadingRetries) return { state: 'unconfirmed', approved: true };
    }
  }
  assertSameBrain();
  const fields = ['created', 'updated', 'unchanged', 'skipped', 'docs_refused', 'installerFilesRemaining'];
  if (!fields.every(field => count(result?.[field]))) return { state: 'unconfirmed', approved: true };
  const proof = { scopeDigest, accepted: result.created + result.updated + result.unchanged,
    skipped: result.skipped, refused: result.docs_refused, remaining: result.installerFilesRemaining,
    complete: result.installerFilesRemaining === 0 };
  if (!valid(proof)) return { state: 'unconfirmed', approved: true };
  saveReceipt(manifest, identity, 'FILES', proof);
  return { state: 'loading', proof, loaded: true, approved: true };
}

// Only registered, complete runs earn a check. The Microsoft connector has
// one registry entry for the entire account, not one receipt per Graph endpoint.
function completed(inventory, name, kind) {
  if (inventory?.contract_version !== 3 || inventory.kind !== 'source_inventory' ||
      inventory.complete !== true || inventory.truncated !== false || !Array.isArray(inventory.sources) ||
      inventory.sources.length !== inventory.total) return false;
  const matches = inventory.sources.filter(row => row?.source_id === name);
  const row = matches[0], receipt = row?.receipt, latest = receipt?.latest_run;
  return matches.length === 1 && row.registered === true && row.name === name && row.kind === kind &&
    receipt?.status === 'ready' && latest?.outcome === 'completed' && latest.walk_complete === true &&
    !latest.docs_failed && !latest.docs_refused && typeof latest.finished_at === 'string' &&
    Number.isFinite(Date.parse(latest.finished_at)) && receipt.last_successful_run_at === latest.finished_at;
}

async function publishLoads({manifest, session, finish, scopes, inventory, assertSameBrain}) {
  if (!inventory) return;
  const current = assertSameBrain().m;
  const google = finish.google === 'verified';
  const selected = google ? scopes : ['microsoft'];
  const rows = [];
  for (const sourceId of selected) {
    const key = sourceId === 'drive' ? 'google_drive' : sourceId;
    if (current.corpora?.[key]?.enabled !== true ||
        current.operations?.daily_refresh?.sources?.[key]?.state === 'held') continue;
    rows.push(sourceId);
  }
  if (!rows.length) return;
  let proof;
  try { proof = await inventory(manifest); } catch { /* Missing evidence stays pending. */ }
  const after = assertSameBrain().m;
  if (installerDigest(current.corpora) !== installerDigest(after.corpora) ||
      installerDigest(current.operations ?? {}) !== installerDigest(after.operations ?? {})) return;
  session.sendPresentation({type:'source-receipts',run:session.run,operation:finish.operation,
    provider:google?'google':'microsoft',rows:rows.map(sourceId=>({sourceId,
      loaded:completed(proof,sourceId==='microsoft' ? current.corpora.microsoft.source || sourceId : sourceId,sourceId)}))});
}

export async function runProductionInstallerJourney(options) {
  return withSetupTimings(dirname(options.manifest), () => runProductionInstallerJourneyTimed(options));
}

function presentSetupUpdate({ setupUpdate, brain, dailyState, connectionState, session, hostname, manifest, identity }) {
  if (!setupUpdate) return;
  if (brain?.reachable !== true || brain.version !== setupUpdate.version ||
      connectionState !== 'verified' || !['on', 'absent'].includes(dailyState.state)) {
    throw new Error('APPROVED_RELEASE_READBACK');
  }
  setupUpdate.assertRuntime();
  saveReceipt(manifest, identity, 'UPDATE', { run: session.run, baseVersion: setupUpdate.baseVersion,
    targetVersion: setupUpdate.version, daily: dailyState.state, connection: 'verified' });
  session.sendPresentation({ type: 'setup-update-proof', run: session.run, hostname,
    version: setupUpdate.version, status: 'verified', connection: 'verified', daily: dailyState.state });
}

async function runProductionInstallerJourneyTimed({ manifest, identity, hostname, input, session, health, connection, google,
  ingest, drain, answer, daily, inventory, assertSameBrain, setupUpdate, retrySleep = wait }) {
  const { manifestIdentity } = identity;
  const unavailable = { status: 'pending', manifestIdentity, reason: 'brain-unreachable' };
  let brain = await setupTimingStep('readiness', 1, () => health(manifest));
  if (brain?.reachable !== true) return unavailable;
  assertSameBrain();
  if (setupUpdate && brain.version !== setupUpdate.version) throw new Error('APPROVED_RELEASE_READBACK');
  setupUpdate?.assertRuntime();
  const folder = await readFirstFiles({ manifest, identity, input, session, ingest, assertSameBrain, retrySleep });
  const note = readReceipt(manifest, identity, 'NOTE', noteValid);
  const loadedFiles = folder.proof?.accepted > 0;
  const filesPending = loadedFiles && (folder.loaded || !brain.projectionReady || !brain.firstFilesStored);
  const notePending = note?.proof.vector_remaining === null && !brain.projectionReady;
  let indexStopped = false;
  if (filesPending || notePending) {
    try { await setupTimingStep('first-index', null, () => drain(manifest), result => result?.confirmed_this_run); }
    catch { indexStopped = true; }
    assertSameBrain();
  }
  if (filesPending || notePending || (input.selectedFolder && folder.state !== 'skipped')) {
    brain = await setupTimingStep('readiness', 1, () => health(manifest));
  }
  if (brain?.reachable !== true) return unavailable;
  assertSameBrain();
  let files = folder.state;
  if (folder.proof) {
    const { accepted, complete, skipped, refused } = folder.proof;
    if (complete && (skipped > 0 || refused > 0)) files = 'partial';
    else if (complete && accepted === 0) files = 'empty';
    else if (accepted > 0 && brain.projectionReady === true && brain.firstFilesStored === true) files = 'indexed';
  }
  const connected = await connection(manifest);
  assertSameBrain();
  if (connected?.reason === 'brain-unreachable') return unavailable;
  const connectionState = connected?.configured === true && connected.ready === true ? 'verified' : 'loading';
  const claudeAction = connected?.reason === 'claude-sign-in-pending' ? 'sign-in' : 'connect';
  const access = await google(manifest);
  const googleState = access?.status === 'verified' ? 'verified' : 'pending';
  const scopes = ['gmail','calendar','drive'].filter(key=>googleState==='verified' &&
    (access.scopes ?? 'gmail,calendar,drive').split(',').includes(key));
  const dailyState = daily ? await daily(manifest, folder.approved ? input.selectedFolder : null, input.repairDaily === true) : {state:'absent'};
  const answerReceipt = connectionState === 'verified' && note &&
    (note.proof.vector_remaining === 0 || brain.projectionReady === true)
    ? await checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain }) : null;
  assertSameBrain();
  const remainingFiles = folder.proof?.remaining > 0;
  const finish = { operation: id(),
    files, connection: connectionState, answerReceipt,
    ...(input.showPendingLinks === true ? { google: googleState,
      ...(connectionState === 'loading' ? { claudeAction } : {}) } : {}) };
  const checking = needsFinishCheck(finish) || Boolean(inventory && input.showPendingLinks);
  if (setupUpdate) {
    const latest = await health(manifest);
    assertSameBrain();
    presentSetupUpdate({ setupUpdate, brain: latest, dailyState, connectionState, session, hostname, manifest, identity });
  }
  session.sendPresentation({ type: 'installation-finish', run: session.run, hostname, ...finish,
    checks: checking ? 'checking' : answerReceipt ? 'done' : 'waiting',
    fileCount: files === 'indexed' ? folder.proof.accepted : null,
    ...(!note ? { noteUnconfirmed: true } : {}),
    ...(dailyState.state !== 'absent' ? { daily: dailyState } : {}) });
  await publishLoads({manifest,session,finish,scopes,inventory,assertSameBrain});
  return { ...finishResult({ ...finish, google: googleState }, manifestIdentity, remainingFiles),
    daily: dailyState,
    ...(checking ? { finishCheck: { ...finish, scopes, fileScope: folder.proof?.scopeDigest ?? null,
      ...(indexStopped && !brain.projectionReady ? { retryIndex: true } : {}) } } : {}) };
}

// The kit starts its already-approved remaining-files worker before entering this
// separate lease. Only a stopped drain with a bound source receipt can be retried.
export async function checkProductionInstallerFinish({ manifest, identity, hostname, input, session, health, answer, drain,
  daily, dailyStatus, inventory, assertSameBrain, setupUpdate, connection, clock = () => performance.now(), sleep = wait,
  cancelled }) {
  const firstAnswerDeadline = clock() + 600_000;
  const backgroundDeadline = firstAnswerDeadline + 1_200_000;
  const saved = input.finishCheck;
  if (!saved || !/^[a-f0-9]{32}$/.test(saved.operation) ||
      !['skipped', 'empty', 'indexed', 'loading', 'partial', 'unconfirmed'].includes(saved.files) ||
      !['verified', 'loading'].includes(saved.connection) ||
      !(saved.answerReceipt === null || /^[a-f0-9]{32}$/.test(saved.answerReceipt)) ||
      (saved.answerReceipt !== null && saved.connection !== 'verified') ||
      !(saved.fileScope === null || digest(saved.fileScope)) ||
      (saved.google !== undefined && !['verified', 'pending'].includes(saved.google)) ||
      (saved.claudeAction !== undefined && (saved.connection !== 'loading' || !['sign-in', 'connect'].includes(saved.claudeAction))) ||
      (saved.scopes !== undefined && (!Array.isArray(saved.scopes) || saved.scopes.length > 3 ||
        new Set(saved.scopes).size !== saved.scopes.length || saved.scopes.some(key=>!['gmail','drive','calendar'].includes(key)))) ||
      (saved.retryIndex !== undefined && saved.retryIndex !== true) ||
      Object.keys(saved).some(key => !['scopes','operation','files','connection','answerReceipt','fileScope','google','claudeAction','retryIndex'].includes(key))) {
    throw new Error('INSTALLER_FINISH_INVALID');
  }
  const { fileScope, retryIndex, scopes = [], ...finish } = saved;
  let retriesLeft = retryIndex ? loadingRetries : 0;
  // Explicitly opt in for one diagnostic run. Never authorize Finish from these
  // payload-free, best-effort breadcrumbs or expose the cancellation operation.
  const diagnosticsEnabled = process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS === '1';
  const diagnostic = { checks: 'checking', phase: 'waiting',
    healthCalls: 0, answerCalls: 0, healthReachable: null, projectionReady: null,
    firstFilesStored: null, noteValid: null, answerStatus: 'not-called' };
  const observe = fields => {
    if (!diagnosticsEnabled) return;
    Object.assign(diagnostic, fields);
    let temporary, created = false;
    try {
      const file = join(dirname(manifest), 'SETUP-FINISH-CHECKS.json');
      temporary = `${file}.${id()}`;
      writeFileSync(temporary, JSON.stringify({ schema: 1,
        operationDigest: installerDigest({ operation: finish.operation }), ...diagnostic }), { flag: 'wx', mode: 0o600 });
      created = true;
      renameSync(temporary, file);
    } catch { /* Diagnostics are advisory; retain every existing Finish gate. */ }
    finally { if (created) try { rmSync(temporary, { force: true }); } catch {} }
  };
  const observedBoolean = value => typeof value === 'boolean' ? value : null;
  observe({});
  const signalled = name => {
    if (!process.env.BRAIN_SETUP_SESSION) return false;
    try {
      const file = join(process.env.BRAIN_SETUP_SESSION, name);
      const stat = lstatSync(file);
      return stat.isFile() && stat.size === 32 && readFileSync(file, 'utf8') === finish.operation;
    } catch { return false; }
  };
  const stopped = cancelled ?? (() => signalled('finish-checks-stop.txt'));
  const bankEntryOpen = () => signalled('finish-bank-entry.txt');
  const knownFiles = fileScope && readReceipt(manifest, identity, 'FILES', proof => proof?.scopeDigest === fileScope && filesValid(proof));
  let fileCount = finish.files === 'indexed' && knownFiles?.proof.accepted > 0 ? knownFiles.proof.accepted : null;
  let remainingFiles = knownFiles?.proof.remaining > 0;
  let note = readReceipt(manifest, identity, 'NOTE', noteValid);
  // Older direct callers supply one initial observation callback. Production
  // supplies a separate read-only status function for every poll.
  let dailyState = !dailyStatus && daily ? await daily(manifest, null, false) : {state:'absent'};
  if (setupUpdate) {
    if (dailyStatus) dailyState = await dailyStatus(manifest);
    const connected = await connection(manifest);
    const brain = await health(manifest);
    assertSameBrain();
    presentSetupUpdate({ setupUpdate, brain, dailyState, connectionState: connected?.ready === true &&
      connected.configured === true ? 'verified' : 'loading', session, hostname, manifest, identity });
  }
  const publish = async checks => {
    if (!setupUpdate && dailyStatus) dailyState = await dailyStatus(manifest);
    assertSameBrain();
    setupUpdate?.assertRuntime();
    observe({ checks, phase: 'waiting' });
    session.sendPresentation({ type: 'installation-finish', run: session.run, hostname, ...finish, checks, fileCount,
      ...(!note && !finish.answerReceipt ? { noteUnconfirmed: true } : {}),
      ...(dailyState.state !== 'absent' ? { daily: dailyState } : {}) });
    await publishLoads({manifest,session,finish,scopes,inventory,assertSameBrain});
  };
  let pendingNote = null;
  let checks = 'checking';
  let deadline = firstAnswerDeadline;
  // Keep the same cancellable owner session for a late review. Only authenticated
  // indexing of a bound note earns this read-only wait after the ordinary window.
  while (!stopped()) {
    if (clock() >= deadline) {
      if (checks === 'background' || !pendingNote || clock() >= backgroundDeadline) break;
      note = readReceipt(manifest, identity, 'NOTE', noteValid);
      if (note?.receiptId !== pendingNote) break;
      checks = 'background';
      deadline = backgroundDeadline;
      retriesLeft = 0;
      await publish(checks);
    }
    const next = Math.min(clock() + 10_000, deadline);
    while (clock() < next && !stopped()) await sleep(Math.min(250, next - clock()));
    if (stopped()) break;
    if (clock() >= deadline) continue;
    assertSameBrain();
    let brain = null;
    observe({ phase: 'health', healthCalls: diagnostic.healthCalls + 1 });
    try { brain = await health(manifest); } catch { /* Keep the last observed facts. */ }
    observe({ phase: 'receipt', healthReachable: observedBoolean(brain?.reachable),
      projectionReady: observedBoolean(brain?.projectionReady), firstFilesStored: observedBoolean(brain?.firstFilesStored) });
    assertSameBrain();
    if (stopped()) break;
    const files = fileScope && readReceipt(manifest, identity, 'FILES', proof => proof?.scopeDigest === fileScope && filesValid(proof));
    note = readReceipt(manifest, identity, 'NOTE', noteValid);
    observe({ noteValid: Boolean(note) });
    const canReviewNote = !finish.answerReceipt && finish.connection === 'verified' && note && brain?.reachable === true;
    const answerReady = canReviewNote && (note.proof.vector_remaining === 0 || brain.projectionReady === true);
    if (checks === 'checking' && !answerReady) {
      pendingNote = canReviewNote && brain.projectionPending === true ? note.receiptId : null;
    }
    if (checks === 'background' && (note?.receiptId !== pendingNote || !canReviewNote ||
        (!answerReady && brain.projectionPending !== true))) break;
    if (clock() >= deadline) continue;
    const knownSource = note || files?.proof.accepted > 0;
    if (retriesLeft && knownSource && brain?.reachable === true && !brain.projectionReady) {
      retriesLeft--;
      setupUpdate?.assertRuntime();
      try {
        await withSetupTimings(dirname(manifest), () => setupTimingStep('first-index', null,
          () => drain(manifest, deadline - clock()), result => result?.confirmed_this_run));
        retriesLeft = 0;
      } catch { /* The next health read determines whether more work is needed. */ }
      continue;
    }
    if (files) {
      const { accepted, complete, skipped, refused, remaining } = files.proof;
      remainingFiles = remaining > 0;
      if (complete && (skipped > 0 || refused > 0)) finish.files = 'partial';
      else if (complete && accepted === 0) finish.files = 'empty';
      else if (accepted > 0 && brain?.reachable === true && brain.projectionReady === true && brain.firstFilesStored === true) {
        finish.files = 'indexed'; fileCount = accepted;
      }
    }
    if (answerReady && !bankEntryOpen()) {
      observe({ answerCalls: diagnostic.answerCalls + 1 });
      finish.answerReceipt = await checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain, observe,
        cancelled: () => stopped() || bankEntryOpen() || clock() >= deadline });
      if (!bankEntryOpen() && clock() < deadline) pendingNote = null;
    }
    if (stopped()) break;
    if (!needsFinishCheck(finish) && (!inventory || checks === 'background')) {
      await publish(finish.answerReceipt ? 'done' : 'waiting');
      return finishResult(finish, identity.manifestIdentity, remainingFiles);
    }
    if (checks === 'background' && (!pendingNote || finish.answerReceipt)) break;
    await publish(checks);
  }
  await publish(finish.answerReceipt && !needsFinishCheck(finish) ? 'done' : 'timeout');
  return finishResult(finish, identity.manifestIdentity, remainingFiles);
}
