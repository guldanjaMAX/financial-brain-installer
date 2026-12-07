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

async function checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain, cancelled = () => false }) {
  let cited = false;
  try { cited = (await answer(manifest))?.cited === true; }
  catch { /* A transient MCP failure is not a checked answer. */ }
  assertSameBrain();
  if (!cited || cancelled()) return null;
  const answerReceipt = id();
  const context = { answerReceipt, sourceReceipt: note.receiptId };
  const binding = installerDigest({ run: session.run, ...identity, ...context });
  const reply = await session.askSetup('answer.check', context, { revision: input.revision, digest: binding }, {
    type: 'answer-preview', run: session.run, binding, ...context, question: INSTALL_SMOKE_QUESTION,
    figurePeriod: PUBLIC_INSTALL_SMOKE_CONTENT, coverage: 'The public test note.', gaps: 'This check covers only the public test note.',
    estimates: 'No estimates.', sourceCheck: 'Compare the answer with the cited public test note.',
  });
  return reply.action === 'matched' && reply.value === true ? answerReceipt : null;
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

export async function recordInstallerPublicNote({ manifest, identity, smoke, assertSameBrain }) {
  try {
    if (!readReceipt(manifest, identity, 'NOTE', noteValid)) {
      const note = await smoke(manifest, { deferProjection: true });
      assertSameBrain();
      if (!noteValid(note)) return { status: 'pending' };
      const { document_status, source_status, vector_remaining, contains_customer_data, checked_via, stored_identifiers } = note;
      saveReceipt(manifest, identity, 'NOTE', { document_status, source_status, vector_remaining,
        contains_customer_data, checked_via, stored_identifiers });
    }
    return { status: 'recorded' };
  } catch { return { status: 'pending' }; }
}

async function readFirstFiles({ manifest, identity, input, session, ingest, assertSameBrain }) {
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
  if (prior) return { state: 'loading', proof: prior.proof };
  const context = { sourceId: 'folder', scopeDigest: input.scopeDigest, previewRevision: input.revision,
    count: null, from: null, through: null, costRevision: input.costRevision };
  const reply = await session.askSetup('source.review', context, { revision: input.revision,
    digest: installerDigest({ run: session.run, ...identity, ...context, folderBinding: scopeDigest }) });
  if (reply.action === 'decline') return { state: 'skipped' };
  if (reply.action !== 'approve' || reply.value !== true) throw new Error('INSTALLER_FOLDER_CHANGED');
  assertSameBrain();
  let result;
  try { result = await setupTimingStep('first-files-load', null,
    () => ingest(manifest, input.selectedFolder, loadLimit),
    value => value.created + value.updated + value.unchanged); }
  catch { return { state: 'unconfirmed' }; }
  assertSameBrain();
  const fields = ['created', 'updated', 'unchanged', 'skipped', 'docs_refused', 'installerFilesRemaining'];
  if (!fields.every(field => count(result?.[field]))) return { state: 'unconfirmed' };
  const proof = { scopeDigest, accepted: result.created + result.updated + result.unchanged,
    skipped: result.skipped, refused: result.docs_refused, remaining: result.installerFilesRemaining,
    complete: result.installerFilesRemaining === 0 };
  if (!valid(proof)) return { state: 'unconfirmed' };
  saveReceipt(manifest, identity, 'FILES', proof);
  return { state: 'loading', proof, loaded: true };
}

export async function runProductionInstallerJourney(options) {
  return withSetupTimings(dirname(options.manifest), () => runProductionInstallerJourneyTimed(options));
}

async function runProductionInstallerJourneyTimed({ manifest, identity, hostname, input, session, health, connection, google,
  ingest, drain, answer, assertSameBrain }) {
  const { manifestIdentity } = identity;
  const unavailable = { status: 'pending', manifestIdentity, reason: 'brain-unreachable' };
  let brain = await setupTimingStep('readiness', 1, () => health(manifest));
  if (brain?.reachable !== true) return unavailable;
  assertSameBrain();
  const folder = await readFirstFiles({ manifest, identity, input, session, ingest, assertSameBrain });
  const note = readReceipt(manifest, identity, 'NOTE', noteValid);
  const loadedFiles = folder.proof?.accepted > 0;
  const filesPending = loadedFiles && (folder.loaded || !brain.projectionReady || !brain.firstFilesStored);
  const notePending = note?.proof.vector_remaining === null && !brain.projectionReady;
  if (filesPending || notePending) {
    try { await setupTimingStep('first-index', null, () => drain(manifest), result => result?.confirmed_this_run); }
    catch { /* Authenticated health below determines whether projection is ready. */ }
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
  const googleState = (await google(manifest))?.status === 'verified' ? 'verified' : 'pending';
  const answerReceipt = connectionState === 'verified' && note &&
    (note.proof.vector_remaining === 0 || brain.projectionReady === true)
    ? await checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain }) : null;
  assertSameBrain();
  const remainingFiles = folder.proof?.remaining > 0;
  const finish = { operation: id(),
    files, connection: connectionState, answerReceipt,
    ...(input.showPendingLinks === true ? { google: googleState,
      ...(connectionState === 'loading' ? { claudeAction } : {}) } : {}) };
  const checking = needsFinishCheck(finish);
  session.sendPresentation({ type: 'installation-finish', run: session.run, hostname, ...finish,
    checks: checking ? 'checking' : answerReceipt ? 'done' : 'waiting',
    fileCount: files === 'indexed' ? folder.proof.accepted : null });
  return { ...finishResult({ ...finish, google: googleState }, manifestIdentity, remainingFiles),
    ...(checking ? { finishCheck: { ...finish, fileScope: folder.proof?.scopeDigest ?? null } } : {}) };
}

// The kit starts its already-approved remaining-files worker before entering this
// separate lease. Only existing receipts, health and the cited-answer proof are
// checked here. Never repeat source approval, ingest, drain or a deferred sign-in.
export async function checkProductionInstallerFinish({ manifest, identity, hostname, input, session, health, answer,
  assertSameBrain, clock = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  cancelled }) {
  const saved = input.finishCheck;
  if (!saved || !/^[a-f0-9]{32}$/.test(saved.operation) ||
      !['skipped', 'empty', 'indexed', 'loading', 'partial', 'unconfirmed'].includes(saved.files) ||
      !['verified', 'loading'].includes(saved.connection) ||
      !(saved.answerReceipt === null || /^[a-f0-9]{32}$/.test(saved.answerReceipt)) ||
      (saved.answerReceipt !== null && saved.connection !== 'verified') ||
      !(saved.fileScope === null || digest(saved.fileScope)) ||
      (saved.google !== undefined && !['verified', 'pending'].includes(saved.google)) ||
      (saved.claudeAction !== undefined && (saved.connection !== 'loading' || !['sign-in', 'connect'].includes(saved.claudeAction))) ||
      Object.keys(saved).some(key => !['operation','files','connection','answerReceipt','fileScope','google','claudeAction'].includes(key))) {
    throw new Error('INSTALLER_FINISH_INVALID');
  }
  const { fileScope, ...finish } = saved;
  const stopped = cancelled ?? (() => {
    if (!process.env.BRAIN_SETUP_SESSION) return false;
    try {
      const file = join(process.env.BRAIN_SETUP_SESSION, 'finish-checks-stop.txt');
      const stat = lstatSync(file);
      return stat.isFile() && stat.size === 32 && readFileSync(file, 'utf8') === finish.operation;
    } catch { return false; }
  });
  const knownFiles = fileScope && readReceipt(manifest, identity, 'FILES', proof => proof?.scopeDigest === fileScope && filesValid(proof));
  let fileCount = finish.files === 'indexed' && knownFiles?.proof.accepted > 0 ? knownFiles.proof.accepted : null;
  let remainingFiles = knownFiles?.proof.remaining > 0;
  const publish = checks => {
    assertSameBrain();
    session.sendPresentation({ type: 'installation-finish', run: session.run, hostname, ...finish, checks, fileCount });
  };
  const deadline = clock() + 600_000;
  // The small cancellation slices release optional actions and Close promptly.
  for (let attempt = 0; attempt < 60 && clock() < deadline && !stopped(); attempt++) {
    const next = Math.min(clock() + 10_000, deadline);
    while (clock() < next && !stopped()) await sleep(Math.min(250, next - clock()));
    if (stopped() || clock() >= deadline) break;
    assertSameBrain();
    let brain = null;
    try { brain = await health(manifest); } catch { /* Keep the last observed facts. */ }
    assertSameBrain();
    if (stopped() || clock() >= deadline) break;
    const files = fileScope && readReceipt(manifest, identity, 'FILES', proof => proof?.scopeDigest === fileScope && filesValid(proof));
    if (files) {
      const { accepted, complete, skipped, refused, remaining } = files.proof;
      remainingFiles = remaining > 0;
      if (complete && (skipped > 0 || refused > 0)) finish.files = 'partial';
      else if (complete && accepted === 0) finish.files = 'empty';
      else if (accepted > 0 && brain?.reachable === true && brain.projectionReady === true && brain.firstFilesStored === true) {
        finish.files = 'indexed'; fileCount = accepted;
      }
    }
    const note = readReceipt(manifest, identity, 'NOTE', noteValid);
    if (!finish.answerReceipt && finish.connection === 'verified' && brain?.reachable === true && note &&
        (note.proof.vector_remaining === 0 || brain.projectionReady === true)) {
      finish.answerReceipt = await checkAnswer({ manifest, identity, input, session, note, answer, assertSameBrain,
        cancelled: () => stopped() || clock() >= deadline });
    }
    if (stopped()) break;
    if (!needsFinishCheck(finish)) {
      publish(finish.answerReceipt ? 'done' : 'waiting');
      return finishResult(finish, identity.manifestIdentity, remainingFiles);
    }
    publish('checking');
  }
  publish('timeout');
  return finishResult(finish, identity.manifestIdentity, remainingFiles);
}
