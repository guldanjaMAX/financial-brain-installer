/* Pure page-side setup state. The native broker remains the authority for approvals. */
(function (global) {
  'use strict';

  const exact = (value, ...keys) => value !== null && typeof value === 'object' &&
    !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
  const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
  const id = value => matches(/^[a-f0-9]{32}$/, value);
  const digest = value => matches(/^[a-f0-9]{64}$/, value);
  const build = value => matches(/^[\x20-\x7e]{1,80}$/, value);
  const seq = value => Number.isInteger(value) && value > 0 && value <= 2147483647;
  const tick = value => Number.isSafeInteger(value) && value >= 0;
  const code = value => matches(/^[a-z][a-z0-9-]{0,79}$/, value);
  const bool = value => typeof value === 'boolean';
  const oneOf = (...values) => value => values.includes(value);
  const folderService = oneOf('google-drive', 'dropbox', 'onedrive', 'box');
  const nil = value => value === null;
  const yes = value => value === true;
  const nullable = check => value => value === null || check(value);
  const unicode = value => typeof value === 'string' &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    !Array.from(value).some(char => matches(/^[\ud800-\udfff]$/u, char));
  const label = value => unicode(value) && value.trim().length > 0 && Array.from(value).length <= 128;
  const safeName = value => unicode(value) && Array.from(value).length <= 128 &&
    !/(?:[<>]|https?:\/\/|bearer[ \t]+\S|(?:^|\s)(?:sk-|gh[pousr]_|github_pat_|ya29\.|eyJ)[a-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu.test(value);
  const name = value => safeName(value) && /\S/u.test(value);
  const slug = value => matches(/^[a-z0-9][a-z0-9-]{1,40}$/, value);
  const hostname = value => typeof value === 'string' && value.length <= 253 &&
    value.split('.').every(part => matches(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, part));
  const email = value => typeof value === 'string' && value.length <= 254 &&
    matches(/^[a-z0-9.!#$%&'*+/=?^_{}|~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i, value);
  const answerModel = oneOf('built-in', 'paid-requested');
  const date = value => matches(/^\d{4}-\d{2}-\d{2}$/, value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  const range = (from, through) => nullable(date)(from) && nullable(date)(through) && (!from || !through || from <= through);
  const sources = Object.freeze({ folder: 'Local folder', drive: 'Google Drive', gmail: 'Gmail', calendar: 'Google Calendar' });
  const sourceId = value => typeof value === 'string' && Object.hasOwn(sources, value);
  const fields = (value, checks) => exact(value, ...Object.keys(checks)) &&
    Object.entries(checks).every(([key, check]) => check(value[key]));
  const dailyProof = value => fields(value, {state: oneOf('on', 'attention', 'paused', 'absent'),
    nextRun: nullable(value => matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value)}) &&
    (value.state === 'on' ? value.nextRun !== null : value.nextRun === null);
  function snapshot(value) {
    if (value === null || typeof value !== 'object') return value;
    return Object.freeze(Array.isArray(value) ? value.map(snapshot) :
      Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)])));
  }
  const folder = value => fields(value, { mode: oneOf('skip') }) ||
    fields(value, { mode: oneOf('selected'), selectionId: id });
  const choices = value => fields(value, {
    schema: oneOf(2), revision: seq, displayName: name, slug, ocr: bool, folderSelection: folder, answerModel
  });
  const draftChoices = value => fields(value, {
    schema: oneOf(2), revision: seq, displayName: nullable(name), slug: nullable(slug), ocr: nullable(bool),
    folderSelection: nullable(folder), answerModel: nullable(answerModel)
  });
  const sameChoices = (a, b) => a.revision === b.revision && a.displayName === b.displayName &&
    a.slug === b.slug && a.ocr === b.ocr && a.answerModel === b.answerModel &&
    a.folderSelection.mode === b.folderSelection.mode && a.folderSelection.selectionId === b.folderSelection.selectionId;
  const arrayOf = (check, maximum, minimum = 0) => value => Array.isArray(value) &&
    value.length >= minimum && value.length <= maximum && value.every(check);
  const accountChoice = value => fields(value, { id, label, accountId: id });
  const change = value => fields(value, { changeKind: oneOf('add', 'update', 'replace', 'remove', 'unchanged'), targetLabel: label });
  const accountPage = value => fields(value, { authAttempt: id, choices: arrayOf(accountChoice, 25), page: seq, totalPages: seq }) &&
    value.page <= value.totalPages && new Set(value.choices.map(option => option.id)).size === value.choices.length;

  const approve = { approve: yes, decline: nil, pause: nil };
  const auth = { accountId: id, authAttempt: id };
  const retry = { checkpointClass: oneOf('fresh', 'continue', 'partial', 'unknown'), planDigest: digest };
  const preview = { manifestIdentity: digest, previewDigest: digest, summary: arrayOf(change, 25) };
  const cost = { costRevision: digest };
  const scope = { scopeDigest: digest };
  const slugContext = { initial: value => value === '' || slug(value), reasonCode: oneOf('initial', 'collision', 'unavailable') };
  const wireReason = oneOf('none', 'awaiting-input', 'awaiting-provider', 'cancelled', 'expired', 'failed', 'host-lost',
    'invalid', 'offline', 'setup-paused', 'timed-out', 'unavailable', 'unverified', 'callback-port-in-use', 'wrong-account');
  const wireStage = oneOf('setup', 'tools', 'choices', 'claude', 'doctor', 'cloudflare', 'creation', 'smoke', 'passkey',
    'model', 'google', 'connection', 'sources', 'answer', 'help', 'recovery');
  // Display facts only. These never approve an action or mark the installation done.
  const workSteps = oneOf('prepare', 'node', 'git', 'tool-claude', 'kit', 'preflight', 'warm-runtime', 'doctor',
    'cloudflare', 'cloudflare-plan', 'creation-plan', 'create', 'check', 'first-files', 'passkey', 'model',
    'google', 'connect-claude', 'sources', 'answer', 'resume-review');
  const workStatusSteps = Object.freeze({ setup: 'prepare', tools: 'doctor', doctor: 'doctor',
    claude: 'doctor', cloudflare: 'cloudflare', creation: 'create', smoke: 'check', passkey: 'passkey',
    model: 'model', google: 'google', connection: 'connect-claude', sources: 'sources', answer: 'answer', recovery: 'resume-review' });
  const workMarks = oneOf('tools', 'kit', 'doctor', 'cloudflare', 'create', 'smoke', 'google', 'claude', 'sources', 'answer');
  const workGroups = Object.freeze({
    preparation: [['tools', 'Add the setup tools'], ['kit', 'Get your setup files'], ['doctor', 'Check everything works together']],
    creation: [['cloudflare', 'Connect your Cloudflare account'], ['create', 'Build your Brain'], ['smoke', 'Check your Brain answers']],
    connections: [['google', 'Connect Google'], ['claude', 'Connect Claude']],
    files: [['files-ready', 'Getting ready'], ['sources', 'Reading your first files'], ['files-search', 'Making them searchable'], ['answer', 'Checking a first answer']],
    // QA 12-02 (item 5): the answers and resume waits get the same live checklist. Their current row is
    // pinned (screen.nowTask) because no engine mark reports it; rows still tick only from reported marks.
    answers: [['create', 'Build your Brain'], ['model', 'Connect Claude to write your answers'], ['answer', 'Checking a first answer']],
    resume: [['resume', 'Check the steps you already finished'], ['continue', 'Pick up at the right step']]
  });
  const timingLabels = Object.freeze({
    verify: 'Checking account access', storage: 'Creating storage', d1: 'Creating your file storage',
    r2: 'Creating file storage', vectorize: 'Creating search storage', 'vectorize-metadata': 'Preparing search filters',
    migrations: 'Preparing your file storage', migration: 'Updating your file storage', deployment: 'Starting your Brain',
    'worker-build': 'Packing your Brain', 'worker-upload': 'Uploading your Brain',
    'index-schedule': 'Scheduling search updates', secrets: 'Saving your Brain’s private keys', 'secret-write': 'Saving private keys on your Brain', readiness: 'Checking readiness',
    'worker-inventory': 'Checking for an earlier Brain', 'writer-pause': 'Waiting for a safe moment to save',
    'first-files-load': 'Reading your first files', 'first-index': 'Making them searchable'
  });
  function timingReceipt(value) {
    return fields(value, { schema: value => value === 1, attempt: value => matches(/^[a-f0-9]{16}$/, value),
      span: value => seq(value) && value <= 100000, parent: tick, step: value => Object.hasOwn(timingLabels, value),
      startMs: tick, endMs: nullable(tick), elapsedMs: nullable(tick), items: nullable(tick),
      status: oneOf('running', 'done', 'failed') }) && value.parent < value.span &&
      (value.status === 'running' ? value.endMs === null && value.elapsedMs === null :
        value.endMs !== null && value.elapsedMs !== null);
  }
  function acceptTiming(state, message) {
    if (!fields(message, { type: oneOf('creation-timing'), run: id, receipt: timingReceipt }) ||
        message.run !== state.boot.run) return state;
    const row = message.receipt;
    let timing = state.creationTiming;
    if (!timing || timing.attempt !== row.attempt) {
      if (row.span !== 1 || row.parent !== 0 || row.status !== 'running') return state;
      timing = { attempt: row.attempt, rows: [] };
    }
    const prior = timing.rows.find(value => value.span === row.span);
    if (prior ? prior.status !== 'running' || row.status === 'running' || row.step !== prior.step ||
        row.startMs !== prior.startMs || row.parent !== prior.parent : row.status !== 'running' ||
        timing.rows.length >= 512 || (row.parent !== 0 && !timing.rows.some(value => value.span === row.parent))) return state;
    const rows = [...timing.rows.filter(value => value.span !== row.span), snapshot(row)].sort((a, b) => a.span - b.span);
    return { ...state, creationTiming: { attempt: timing.attempt, rows } };
  }
  function measuredMarkup(state, screen) {
    if (!['creation', 'files'].includes(screen.taskGroup) || !state.creationTiming) return '';
    const rows = state.creationTiming.rows;
    const steps = [...new Set(rows.map(row => row.step))];
    const duration = ms => {
      const seconds = Math.floor(ms / 1000);
      return seconds < 1 ? 'under 1 sec' : seconds < 60 ? `${seconds} sec` :
        `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} sec` : ''}`;
    };
    // The card never grows: the running step plus the latest finished ones.
    const shown = steps.filter(step => rows.some(row => row.step === step && row.status === 'running'));
    const finished = steps.filter(step => !shown.includes(step));
    const visible = [...finished.slice(-Math.max(1, 4 - shown.length)), ...shown].slice(-4);
    return '<ul class="work-tasks creation-timings" aria-label="Measured setup steps">' + visible.map(step => {
      const entries = rows.filter(row => row.step === step);
      const running = entries.some(row => row.status === 'running'), failed = entries.some(row => row.status === 'failed');
      const elapsed = entries.reduce((sum, row) => sum + (row.elapsedMs ?? 0), 0);
      const text = running ? 'in progress' : `${failed ? 'stopped after' : 'done in'} ${duration(elapsed)}`;
      return `<li class="work-task${running ? ' now' : ''}"><span class="work-dot" aria-hidden="true">${running ? '' : failed ? '!' : '✓'}</span>` +
        `<span>${escape(timingLabels[step])} — ${text}</span></li>`;
    }).join('') + '</ul>';
  }
  function setWork(state, step, completed = [], restart = false) {
    if (!workSteps(step)) return state;
    const workDone = [...new Set([...(state.workDone ?? []), ...completed.filter(workMarks)])];
    const current = state.engineWork;
    return { ...state, workDone, engineWork: current?.step === step && !restart ? current :
      { step, startedAt: state.now } };
  }
  function workScreen(state, catalogue) {
    if (state.fault || state.pending || state.operation ||
        !['opening', 'working', 'foreground-return', 'prepare', 'create', 'check', 'first-files', 'resume-review',
          'source-status', 'background', 'await-answer', 'resumed', 'model-wait', 'claude-checking', 'connect-claude'].includes(viewKey(state))) return null;
    const fallback = { prepare: 'prepare', create: 'create', check: 'check', 'first-files': 'first-files',
      'resume-review': 'resume-review', 'claude-checking': 'doctor', 'connect-claude': 'connect-claude' }[state.view];
    if (state.view === 'model-wait' && ['verified', 'deferred', 'failed'].includes(state.modelState)) return null;
    const explicit = { 'source-status': 'sources', background: 'sources', 'await-answer': 'answer' }[state.view];
    return catalogue?.workScreens?.[explicit ?? state.engineWork?.step ?? fallback] ?? null;
  }
  // One live checklist card for every wait: what is happening now, what is done,
  // an honest usual time, one timer (#live-work-status, placed in the foot by the page)
  // and whether the owner can walk away. Rows only tick from reported completion.
  const checkMark = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path class="check-path" d="M3.5 8.4l3 3 6-6.4" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // 18r (founder 12-02): the finish is a real celebration once the first answer is checked.
  // Decoration only: hidden from screen readers, no text, no assets; still when motion is reduced.
  const celebrateTitle = "You're ready. Your Brain is set up and tested.";
  const celebrateLine = "Here's what Setup checked, how to use your Brain, and what comes next.";
  const finishMark = celebrate => celebrate ?
    `<div class="done-celebrate" aria-hidden="true"><span class="done-confetti">${'<i></i>'.repeat(12)}</span>` +
      `<div class="done-mark">${checkMark}</div></div>` : '<div class="finish-pending-mark" aria-hidden="true"></div>';
  const waitBars = '<span class="wait-bars" aria-hidden="true"><i></i><i></i><i></i></span>';
  const awayLine = 'You can step away. Setup keeps going and shows your next step here.';
  const stayLine = 'Stay close. This part is usually quick.';
  function waitCard({ rows = '', now = '', time = '', away = false, extra = '' }) {
    return '<section class="wait-card" aria-label="What Setup is doing">' +
      `<div class="wait-head">${waitBars}<p class="wait-now">${escape(now)}</p></div>${rows}${extra}` +
      `<div class="wait-foot"><p class="wait-time">${escape(time)}</p><!--work-status--></div>` +
      `<p class="${away ? 'work-away' : 'work-stay'}">${escape(away ? awayLine : stayLine)}</p></section>`;
  }
  function workMarkup(state, screen) {
    let tasks = workGroups[screen.taskGroup];
    const marks = state.workDone ?? [];
    if (screen.taskGroup === 'preparation' && state.claudePreparation) {
      const ready = marks.includes('tools') || state.claudePreparation === 'ready';
      const label = ready ? 'Get Claude ready' : state.claudePreparation === 'serial' ?
        'Get Claude ready (at its own step)' : 'Get Claude ready (in the background)';
      // Display only: this row grants no tool, doctor, connection or journey completion.
      tasks = [['claude-preparation', label], ...tasks];
    }
    const isDone = key => key === 'files-ready' ? (state.engineWork?.step === 'sources' || marks.includes('sources')) : key === 'files-search' ? marks.includes('sources') : marks.includes(key) || key === 'claude-preparation' &&
      (marks.includes('tools') || state.claudePreparation === 'ready');
    const pinned = screen.nowTask && tasks?.some(([key]) => key === screen.nowTask) && !isDone(screen.nowTask) ? screen.nowTask : null;
    const current = pinned ?? tasks?.find(([key]) => !isDone(key) && key !== 'claude-preparation')?.[0] ?? null;
    // Measured engine steps sit under the row they belong to (the current one), never at the end.
    const measured = measuredMarkup(state, screen);
    const list = tasks ? '<ul class="work-tasks" aria-label="Setup progress">' + tasks.map(([key, text]) => {
      const done = isDone(key), now = !done && key === current;
      return `<li class="work-task${done ? ' complete' : now ? ' now' : ''}"${now ? ' aria-current="step"' : ''}>` +
        `<span class="work-dot" aria-hidden="true">${done ? checkMark : ''}</span>` +
        `<span>${escape(text)}<span class="sr-only">${done ? ' — completed' : now ? ' — in progress' : ' — not yet confirmed'}</span></span></li>` +
        (now && measured ? `<li class="work-sub">${measured}</li>` : '');
    }).join('') + '</ul>' : '';
    // 18t: a slow first Claude check (cold launch while Windows scans it) is retried once.
    // Meanwhile the card says Setup is checking Claude, never that it is not connected.
    const checkingClaude = state.work?.operation === 'claude' && state.work.state === 'running';
    const nowText = checkingClaude ? 'Now: Checking Claude…' :
      current ? 'Now: ' + tasks.find(([key]) => key === current)[1] : 'Setup is working. Nothing is needed from you.';
    return waitCard({ rows: list, now: nowText, time: screen.time, away: screen.maxMinutes > 2, extra: current ? '' : measured });
  }
  const rules = Object.freeze({
    'setup.welcome': [scope, approve],
    'windows.ready': [{ tool: oneOf('node', 'git'), publisherVerified: bool }, approve],
    'choices.review': [{ choices, ...scope, ...cost }, { approve: yes, edit: nil, pause: nil }],
    'setup.name': [{ initial: safeName }, { submit: name, pause: nil }],
    'setup.slug': [slugContext, { submit: slug, pause: nil }],
    'setup.ocr': [cost, { submit: bool, pause: nil }],
    'folder.select': [{ selectionId: nullable(id), label: nullable(label) }, { select: nil, include: id, skip: nil, pause: nil }],
    'folder.include': [{ selectionId: id, includesSubfolders: yes }, { ...approve, edit: nil }],
    'folder.skip': [{}, { skip: yes, edit: nil, pause: nil }],
    'creation.approve': [{ accountId: id, choicesDigest: digest, ...scope }, approve],
    'creation.resume': [{ accountId: id, choicesDigest: digest, ...scope }, { approve: yes, pause: nil }],
    'retry.proof': [retry, { 'reviewed-continue': yes, help: nil, pause: nil }],
    'retry.record': [retry, { 'reviewed-continue': yes, help: nil, pause: nil }],
    'cloudflare.adopt': [auth, approve],
    'cloudflare.refresh': [auth, approve],
    'cloudflare.account': [accountPage, { submit: id, page: seq, switch: nil, pause: nil }],
    'cloudflare.paid': [{ ...auth, label, ...cost }, { paid: yes, free: nil, decline: nil, switch: nil, pause: nil }],
    'slug.collision': [slugContext, { submit: slug, pause: nil }],
    'smoke.approve': [{ ...scope, ...cost }, approve],
    'host.approve': [{ accountId: id, hostname, planDigest: digest }, approve],
    'passkey.choice': [{ hostname }, { open: nil, later: nil, pause: nil }],
    'passkey.start': [{ hostname, attempt: id }, { open: nil, pause: nil }],
    'google.choice': [{ manifestIdentity: digest }, { open: nil, later: nil, pause: nil }],
    'model.choice': [cost, { skip: oneOf('built-in'), submit: oneOf('paid-requested'), pause: nil }],
    'connection.preview': [preview, approve],
    'connection.replace': [preview, approve],
    'source.review': [{ sourceId, ...scope, previewRevision: seq, count: nullable(tick), from: nullable(date), through: nullable(date), ...cost }, approve],
    'answer.check': [{ answerReceipt: id, sourceReceipt: id }, { matched: yes, 'needs-help': nil, pause: nil }],
    'claude.checkup': [{ reason: oneOf('timed-out', 'unverified') }, { open: nil, later: nil, pause: nil }],
    'doctor.action': [{ toolVersion: build, stateId: code }, approve],
    'help.send': [{ noteVersion: seq, reasonCode: wireReason }, { send: nil, cancel: nil }]
  });

  const provider = oneOf('claude', 'cloudflare', 'google', 'brain', 'model');
  const operationView = Object.freeze({ claude: 'claude', cloudflare: 'cloudflare', plan: 'cloudflare',
    google: 'google', passkey: 'brain', model: 'model', finish: 'brain' });
  const operationSpec = value => fields(value, { operation: id, view: code, provider, mode: oneOf('browser', 'embedded') }) &&
    Object.hasOwn(operationView, value.view) && operationView[value.view] === value.provider &&
    (value.provider !== 'google' || value.mode === 'browser');
  const operations = value => arrayOf(operationSpec, 32)(value) && new Set(value.map(item => item.operation)).size === value.length &&
    new Set(value.map(item => item.view)).size === value.length;
  const disclosure = value => fields(value, { digest, text: label });
  const doctorState = value => fields(value, { stateId: code, toolVersion: build, instruction: label, action: label });
  const reason = value => fields(value, { id: wireReason, text: label });
  const bootFields = {
    type: oneOf('boot'), run: id, build, catalog: digest,
    catalogue: value => fields(value, { promptKeys: arrayOf(key => typeof key === 'string' && Object.hasOwn(rules, key), Object.keys(rules).length, 1),
      disclosures: arrayOf(disclosure, 64), doctorStates: arrayOf(doctorState, 32), reasons: arrayOf(reason, 64) }) &&
      new Set(value.promptKeys).size === value.promptKeys.length &&
      new Set(value.disclosures.map(entry => entry.digest)).size === value.disclosures.length &&
      new Set(value.doctorStates.map(entry => JSON.stringify([entry.toolVersion, entry.stateId]))).size === value.doctorStates.length &&
      new Set(value.reasons.map(entry => entry.id)).size === value.reasons.length,
    allowedOperations: operations,
    readiness: value => fields(value, { publisherVerified: bool, insuranceVerified: bool, technicalReview: nullable(digest),
      helpNoteVersion: seq, certificateNoteVersion: nullable(seq), welcomeCosts: arrayOf(label, 8, 1) }) &&
      value.helpNoteVersion !== value.certificateNoteVersion
  };

  function initial() {
    return {
      boot: null, pending: null, sent: false, outbox: null, fault: null, error: null,
      lease: null, nextSeq: null, view: 'opening', stageTick: null, now: null, heartbeat: null, work: null,
      engineWork: null, workDone: [], creationTiming: null,
      claudePreparation: null,
      collection: null, retryDraft: null, folderServices: [], folderRequest: null, selectedFolder: null, approvedChoices: null, approvedReview: null,
      account: null, paid: null, resumeCreationApproval: null, cloudflareIssue: null, openRequested: null, operation: null, proof: null, reconnect: null,
      finishedConnection: null, restoredCreation: null, bank: null,
      sourceStates: [], disclosures: [], operations: [], help: null, helpHistory: [], assisted: false,
      verifiedAnswer: null, passkeyDeferred: false, modelState: null, claudeAttempt: null, claudeActionSent: false, claudeSignedIn: false, providerFeedback: null, browserLaunch: null, prework: null, preworkBusy: null
    };
  }

  function pause(state, reason = 'protocol') {
    return { ...state, fault: reason, pending: null, sent: false, lease: null, nextSeq: null,
      submitted: null, folderRequest: null, openRequested: null, operation: null, proof: null, browserLaunch: null, error: null };
  }

  const finishedPasskeyPrompt = state => state.pending?.key === 'passkey.start' &&
    state.finishedConnection?.provider === 'passkey';

  function restoreFinish(state, { waiting = false, complete = false } = {}) {
    const { provider, returning, openApproved, passkeyApproved, ...saved } = state.finishedConnection;
    return { ...state, ...saved, view: 'finish',
      finishedConnection: waiting ? { ...state.finishedConnection, returning: true } : null,
      fault: null, pending: null, operation: null, reconnect: waiting ? 'passkey' : null, openRequested: null,
      lease: null, nextSeq: null, heartbeat: null, work: null, engineWork: null,
      sent: false, submitted: null, folderRequest: null, outbox: null,
      error: complete || waiting || returning ? null : provider === 'passkey' ? 'passkeyOpen' : 'reconnect-' + provider,
      passkeyDeferred: complete ? false : state.passkeyDeferred, claudeAttempt: null, stageTick: state.now };
  }

  function knownReason(state, value) {
    return state.boot.catalogue.reasons.find(item => item.id === value);
  }

  function doctorCopy(state, context) {
    return state.boot.catalogue.doctorStates.find(item => item.toolVersion === context.toolVersion && item.stateId === context.stateId);
  }

  function promptValid(state, prompt) {
    if (!fields(prompt, { v: oneOf(2), type: oneOf('prompt'), run: id, lease: id, seq, request: id,
      key: value => typeof value === 'string' && state.boot.catalogue.promptKeys.includes(value), revision: seq,
      binding: digest, context: value => value !== null && typeof value === 'object' })) return false;
    const context = prompt.context;
    const [schema] = rules[prompt.key];
    if (!(typeof schema === 'function' ? schema(context) : fields(context, schema))) return false;
    if (context.scopeDigest && !hasDisclosure(state, context.scopeDigest) || context.costRevision && !hasDisclosure(state, context.costRevision)) return false;
    switch (prompt.key) {
      case 'choices.review':
        return prompt.revision === context.choices.revision && !!state.collection?.submitted &&
          sameChoices(context.choices, state.collection.submitted) && (context.choices.folderSelection.mode === 'skip' ||
          state.selectedFolder?.selectionId === context.choices.folderSelection.selectionId);
      case 'folder.select': return (context.selectionId === null) === (context.label === null);
      case 'folder.include': return state.selectedFolder?.selectionId === context.selectionId &&
        !(state.approvedChoices?.folderSelection.selectionId === context.selectionId && state.approvedChoices.revision === prompt.revision);
      case 'folder.skip': return !(state.approvedChoices?.folderSelection.mode === 'skip' && state.approvedChoices.revision === prompt.revision);
      case 'cloudflare.paid': return matchesAccount(state, context) && context.label === state.account.label;
      case 'creation.resume': return !!state.approvedChoices && prompt.revision === state.approvedChoices.revision &&
        context.choicesDigest === state.approvedReview.binding && (!state.paid || context.accountId === state.paid.accountId);
      case 'creation.approve': return !!state.paid && !!state.approvedChoices && prompt.revision === state.approvedChoices.revision &&
        context.accountId === state.paid.accountId && context.choicesDigest === state.approvedReview.binding;
      case 'smoke.approve': return !(state.approvedChoices?.revision === prompt.revision &&
        context.scopeDigest === state.approvedReview.scopeDigest && context.costRevision === state.approvedReview.costRevision);
      case 'host.approve': return state.paid ? context.accountId === state.paid.accountId : !state.restoredCreation ||
        !!state.restoredCreation && context.accountId === state.restoredCreation.accountId &&
        context.hostname === state.restoredCreation.hostname && context.planDigest === state.restoredCreation.planDigest &&
        prompt.revision === state.restoredCreation.revision;
      case 'source.review': return range(context.from, context.through);
      case 'doctor.action': return !!doctorCopy(state, context);
      case 'help.send': return !!knownReason(state, context.reasonCode) &&
        context.noteVersion === state.boot.readiness.helpNoteVersion;
      default: return true;
    }
  }

  function hasDisclosure(state, value) {
    return !!getDisclosure(state, value);
  }

  function matchesAccount(state, context) {
    return !!state.account && state.account.accountId === context.accountId && state.account.authAttempt === context.authAttempt;
  }

  function samePending(pending, message) {
    return ['run', 'lease', 'seq', 'request', 'key', 'revision', 'binding'].every(key => message[key] === pending[key]);
  }

  function submit(state, message) {
    const { pending } = state;
    if (state.fault || !pending || state.sent) return state;
    if (!exact(message, 'v', 'type', 'run', 'lease', 'seq', 'request', 'key', 'revision', 'binding', 'action', 'value') ||
        !samePending(pending, message)) return { ...state, error: 'stale' };
    const { action, value } = message;
    const actions = rules[pending.key][1];
    if (!Object.hasOwn(actions, action) || !actions[action](value) || !canAct(state, action, value)) {
      const byKey = { 'setup.name': 'name', 'setup.slug': 'slug', 'slug.collision': 'slug',
        'setup.ocr': 'ocr', 'cloudflare.account': 'account' };
      return { ...state, error: action === 'submit' && byKey[pending.key] ? byKey[pending.key] : 'invalid' };
    }
    if (pending.key === 'folder.select' && action === 'select') {
      return requestFolder(state, pending.request, pending.revision);
    }
    if (pending.key === 'help.send') return state;
    const reply = { ...message, type: 'reply' };
    return { ...state, sent: true, error: null, outbox: reply, submitted: reply };
  }

  function canAct(state, action, value) {
    const { key, context } = state.pending;
    if (action === 'pause' || action === 'decline' || action === 'edit' || action === 'needs-help' || action === 'help') return true;
    switch (key) {
      case 'windows.ready': return context.publisherVerified;
      case 'folder.select': return action !== 'include' || value === context.selectionId && value === promptFolder(state)?.selectionId;
      case 'cloudflare.account': return action === 'switch' || (action === 'page' ? value !== context.page && value <= context.totalPages :
        context.choices.some(choice => choice.id === value));
      case 'cloudflare.paid': return matchesAccount(state, context);
      case 'retry.proof': case 'retry.record': return state.boot.readiness.technicalReview === context.planDigest;
      case 'answer.check': return !!state.proof && state.proof.kind === 'answer' && state.proof.binding === state.pending.binding &&
        state.proof.answerReceipt === context.answerReceipt && state.proof.sourceReceipt === context.sourceReceipt;
      default: return true;
    }
  }

  function consume(state, message) {
    if (!fields(message, { v: oneOf(2), type: oneOf('consumed'), run: id, lease: id, seq, request: id,
      outcome: oneOf('accepted', 'declined', 'paused', 'invalid') })) return pause(state);
    const { pending, submitted } = state;
    if (!pending || !state.sent || message.seq !== pending.seq || message.request !== pending.request) return state;
    let next = { ...state, pending: null, sent: false, submitted: null, proof: null, folderRequest: null,
      lastSeq: pending.seq, error: null, view: 'working', stageTick: state.now };
    if (message.outcome === 'invalid') return pause(next);
    // Acknowledged deferral returns to the saved Finish immediately. Keep its
    // actions locked until the native host confirms this helper has drained.
    if (message.outcome === 'paused' && submitted.action === 'pause' && finishedPasskeyPrompt(state))
      return restoreFinish(next, { waiting: true });
    if (message.outcome === 'paused' || submitted.action === 'pause' || submitted.action === 'help' || submitted.action === 'needs-help') return pause(next, 'paused');
    if (message.outcome === 'declined' && pending.key === 'connection.preview' && submitted.action === 'decline') return next;
    if (message.outcome !== 'accepted' || ['decline', 'free'].includes(submitted.action)) return { ...next,
      view: pending.key === 'cloudflare.paid' && submitted.action === 'free' ? 'plan-stop' : 'paused' };
    switch (pending.key) {
      case 'setup.welcome':
        if (submitted.action === 'approve') next = { ...next, view: 'choices', welcomeScope: pending.context.scopeDigest, collection: {
          revision: pending.revision, submitted: null, ...(state.retryDraft ? { draft: state.retryDraft } : {}) } };
        break;
      case 'choices.review':
        if (submitted.action === 'edit') return { ...next, view:'choices', approvedChoices:null, approvedReview:null, paid:null,
          editStep:null, collection:{ revision:pending.revision + 1, step:state.editStep ?? 4,
            editing:state.editStep != null, originalFolder:pending.context.choices.folderSelection,
            submitted:null, draft:pending.context.choices } };
        next = { ...next, approvedChoices: pending.context.choices, approvedReview: {
          binding: pending.binding, scopeDigest: pending.context.scopeDigest, costRevision: pending.context.costRevision
        } };
        break;
      case 'cloudflare.account': {
        if (submitted.action === 'switch') next = { ...next, account: null, paid: null, cloudflareIssue: 'wrong-account' };
        if (submitted.action !== 'submit') break;
        const selected = pending.context.choices.find(item => item.id === submitted.value);
        next = { ...next, account: { ...selected, authAttempt: pending.context.authAttempt }, paid: null };
        break;
      }
      case 'cloudflare.refresh': case 'cloudflare.adopt':
        if (submitted.action === 'approve') next = { ...next, account: null, paid: null };
        break;
      case 'folder.select':
        if (submitted.action === 'include') next = { ...next, selectedFolder: promptFolder(state) };
        break;
      case 'cloudflare.paid':
        if (submitted.action === 'paid') next = { ...next, paid: { ...state.account, binding: pending.binding },
          ...(state.resumeCreationApproval ? {creationApproved:
            state.resumeCreationApproval.accountId === state.account.accountId &&
            state.resumeCreationApproval.choicesDigest === state.approvedReview?.binding &&
            state.resumeCreationApproval.revision === state.approvedChoices?.revision} : {}) };
        if (submitted.action === 'switch') next = { ...next, account: null, paid: null, cloudflareIssue: 'wrong-account' };
        break;
      case 'answer.check':
        if (submitted.action === 'matched') next = { ...next, verifiedAnswer: pending.context.answerReceipt,
          workDone: [...new Set([...(next.workDone ?? []), 'answer'])] };
        break;
      case 'passkey.choice':
        next = { ...next, passkeyDeferred: submitted.action === 'later' };
        break;
      case 'model.choice':
        if (submitted.action === 'skip') next = { ...next, modelState: 'deferred' };
        break;
      case 'slug.collision': {
        if (!state.approvedChoices) break;
        const revision = state.approvedChoices.revision + 1;
        const revised = { ...state.approvedChoices, revision, slug: submitted.value };
        next = { ...next, approvedChoices: null, approvedReview: null, view: 'choices',
          collection: { revision, submitted: revised, draft: revised } };
        break;
      }
      default: break;
    }
    // The next automatic phase starts after consent, excluding time spent answering.
    if (pending.key === 'creation.resume' && submitted.action === 'approve')
      next = { ...next, resumeCreationApproval: {...pending.context, revision:pending.revision}, creationApproved:!!state.paid };
    if (pending.key === 'creation.approve' && submitted.action === 'approve')
      next = { ...next, creationApproved: true };
    const following = { 'creation.approve': 'create', 'creation.resume': next.creationApproved ? 'create' : 'prepare', 'smoke.approve': 'check',
      'cloudflare.account': 'cloudflare-plan', 'cloudflare.paid': 'creation-plan',
      'model.choice': 'model', 'google.choice': 'google', 'connection.preview': 'connect-claude',
      'connection.replace': 'connect-claude', 'source.review': 'sources' }[pending.key];
    if (following && !['edit', 'switch', 'later', 'skip', 'page'].includes(submitted.action))
      next = setWork(next, following, [], true);
    return next;
  }

  const folderShortcut = oneOf('Documents', 'Desktop', 'Downloads');
  function requestFolder(state, request, revision, service, shortcut) {
    if (!id(request) || !seq(revision) || state.folderRequest || state.sent ||
        (service !== undefined && !state.folderServices.includes(service))) return state;
    return { ...state, folderRequest: { request, revision, service: service ?? "local", shortcut }, error: null,
      outbox: shortcut ? { type: 'folder-browse', request, revision, shortcut } :
        { type: 'folder-select', request, revision, ...(service === undefined ? {} : { service }) } };
  }

  function promptFolder(state) {
    const context = state.pending.context;
    if (state.selectedFolder?.request === state.pending.request) return state.selectedFolder;
    return context.selectionId ? { selectionId: context.selectionId, label: context.label } : null;
  }

  function collect(state, message) {
    const { collection, selectedFolder } = state;
    if (state.fault || state.pending || state.view !== 'choices' || collection.submitted) return state;
    if (!fields(message, { type: oneOf('collect'), revision: seq, choices }) || message.revision !== collection.revision ||
        message.choices.revision !== message.revision || (message.choices.folderSelection.mode === 'selected' &&
        message.choices.folderSelection.selectionId !== selectedFolder?.selectionId)) {
      const choice = message.choices;
      const error = !name(choice?.displayName) ? 'name' : !slug(choice?.slug) ? 'slug' : !bool(choice?.ocr) ? 'ocr' :
        !folder(choice?.folderSelection) ? 'folder' : !answerModel(choice?.answerModel) ? 'model' : 'invalid';
      return { ...state, error };
    }
    const collected = snapshot(message);
    return { ...state, collection: { ...collection, submitted: collected.choices }, folderRequest: null, outbox: collected, error: null };
  }

  function help(state, message) {
    const { readiness } = state.boot;
    const version = message.certificate ? readiness.certificateNoteVersion : readiness.helpNoteVersion;
    switch (message.type) {
      case 'show-help':
        if (!fields(message, { type: oneOf('show-help'), certificate: bool }) || !version ||
            (message.certificate && (!readiness.publisherVerified || !readiness.insuranceVerified))) return state;
        if (state.help?.noteVersion === version || state.help?.state === 'sending') return { ...state, help: { ...state.help, open: true } };
        return { ...state, helpHistory: state.help ? [...state.helpHistory.filter(note => note.noteVersion !== state.help.noteVersion), state.help] : state.helpHistory,
          help: { ...(state.helpHistory.find(note => note.noteVersion === version) ??
            { noteVersion: version, certificate: message.certificate, state: 'draft', error: null, replyTo: state.help?.replyTo }), open: true } };
      case 'close-help': return state.help ? { ...state, help: { ...state.help, open: false } } : state;
      case 'help-send': {
        const current = state.help;
        if (!current?.open || ['sending', 'delivered', 'accepted', 'pending'].includes(current.state)) return state;
        if (!fields(message, { type: oneOf('help-send'), requestId: id, replyTo: email, noteVersion: seq }) ||
            message.noteVersion !== current.noteVersion || (current.requestId === message.requestId && current.replyTo !== message.replyTo)) {
          return { ...state, help: { ...current, error: 'address' } };
        }
        return { ...state, ...(state.pending?.key === 'help.send' && !current.certificate ? { sent: true, submitted: { action: 'send' } } : {}),
          help: { ...current, state: 'sending', requestId: message.requestId, replyTo: message.replyTo,
          error: null, note: null, copied: null }, outbox: message };
      }
      case 'help-result': {
        if (!fields(message, { type: oneOf('help-result'), requestId: id,
          state: oneOf('accepted', 'pending', 'delivered', 'failed', 'offline'), receiptId: nullable(id),
          ...(Object.hasOwn(message, 'note') ? { note: nullable(value => typeof value === 'string' && value.length <= 700) } : {}) }) ||
          (message.state === 'delivered' && !message.receiptId)) return pause(state);
        if (message.requestId === state.help?.requestId && state.help.state !== 'delivered') {
          return { ...state, help: { ...state.help, state: message.state, error: null, note: message.note } };
        }
        return { ...state, helpHistory: state.helpHistory.map(note => message.requestId === note.requestId && note.state !== 'delivered' ?
          { ...note, state: message.state, error: null, note: message.note } : note) };
      }
      case 'help-copy':
        if (!state.help?.open || !state.help.note || state.help.requestId !== message.requestId) return state;
        return { ...state, outbox: message };
      case 'help-copy-result':
        if (!fields(message, { type: oneOf('help-copy-result'), requestId: id, copied: bool }) ||
          !state.help?.open || !state.help.note || state.help.requestId !== message.requestId) return state;
        return { ...state, help: { ...state.help, copied: message.copied } };
      default: return state;
    }
  }

  const sourcePhase = oneOf('not-selected', 'awaiting-approval', 'loading', 'partial', 'checked', 'needs-help');
  const sourceState = value => fields(value, { sourceId, selected: bool, phase: sourcePhase, accepted: nullable(tick),
    stored: nullable(tick), queryVisible: nullable(tick), remaining: nullable(tick), reasonCode: nullable(code),
    coverage: nullable(value => exact(value, 'from', 'through') && range(value.from, value.through)) }) &&
    value.selected === (value.phase !== 'not-selected') && (value.phase !== 'checked' || value.queryVisible > 0);
  const safeAnswerText = value => unicode(value) && value.trim().length > 0 && Array.from(value).length <= 512;
  const views = oneOf('working', 'prepare', 'windows', 'create', 'first-files', 'first-files-stop', 'check', 'resume-review',
    'resumed', 'reboot-required', 'native-recovery', 'network', 'paused', 'source-status', 'background', 'await-answer',
    'claude-open', 'cloudflare-open', 'plan-open', 'google-open', 'model-open');

  function hostPresentation(state, message) {
    if (message.run !== state.boot.run) return pause(state);
    switch (message.type) {
      case 'creation-restored':
        if (!fields(message, {type:oneOf('creation-restored'), run:id, accountId:id, hostname, planDigest:digest, revision:seq}) ||
            state.pending || state.operation) return pause(state);
        return {...state, restoredCreation:snapshot(message)};
      case 'operations':
        if (!fields(message, { type: oneOf('operations'), run: id, allowedOperations: operations }) || state.pending ||
            state.operation || state.openRequested || state.view === 'finish') return pause(state);
        return { ...state, operations: snapshot(message.allowedOperations) };
      case 'claude-attempt':
        if (!fields(message, { type: oneOf('claude-attempt'), run: id, operation: id, actionId: id,
          step: oneOf('browser', 'closed', 'timeout', 'failed') })) return pause(state);
        if (state.operation?.view !== 'claude' || state.operation.operation !== message.operation) return state;
        if (state.claudeAttempt?.actionId === message.actionId) return state;
        return { ...state, claudeAttempt: snapshot(message), claudeActionSent: false, stageTick: state.now };
      case 'disclosures': {
        if (!fields(message, { type: oneOf('disclosures'), run: id, entries: arrayOf(disclosure, 8, 1) }) ||
            new Set(message.entries.map(item => item.digest)).size !== message.entries.length || state.disclosures.length >= 128) return pause(state);
        if (message.entries.some(item => hasDisclosure(state, item.digest) && getDisclosure(state, item.digest) !== item.text)) return pause(state);
        return { ...state, disclosures: [...state.disclosures, ...snapshot(message.entries.filter(item => !hasDisclosure(state, item.digest)))] };
      }
      case 'browser-launch': {
        if (!fields(message, { type: oneOf('browser-launch'), run: id, operation: id, request: id, binding: digest,
          status: oneOf('opening', 'dispatched', 'failed') })) return pause(state);
        const active = state.operation;
        if (!active || active.mode !== 'browser' || active.operation !== message.operation ||
            active.request !== message.request || active.binding !== message.binding) return state;
        return { ...state, browserLaunch: { status: message.status,
          startedAt: state.browserLaunch?.startedAt ?? state.stageTick ?? state.now } };
      }
      case 'provider-feedback': {
        if (!fields(message, { type: oneOf('provider-feedback'), run: id, operation: id, request: id, binding: digest,
          action: oneOf('open', 'copy-link', 'reopen', 'cancel'), outcome: oneOf('done', 'failed') })) return pause(state);
        const active = state.operation;
        if (!active || active.operation !== message.operation || active.request !== message.request || active.binding !== message.binding) return state;
        return { ...state, providerFeedback: snapshot(message) };
      }
      case 'folder-services':
        if (!fields(message, { type: oneOf('folder-services'), run: id, services: arrayOf(folderService, 4) }) ||
            new Set(message.services).size !== message.services.length) return pause(state);
        return { ...state, folderServices: [...message.services] };
      case 'folder-result': {
        if (!fields(message, { type: oneOf('folder-result'), run: id, request: id, revision: seq,
          selectionId: nullable(id), label: nullable(label), outcome: oneOf('selected', 'cancelled', 'rejected') }) ||
          (message.outcome === 'selected' ? !message.selectionId || !message.label : !!message.selectionId || !!message.label)) return pause(state);
        if (message.request !== state.folderRequest?.request || message.revision !== state.folderRequest.revision) return state;
        const selected = message.outcome === 'selected';
        const next = { ...state, folderRequest:null, error:message.outcome === 'rejected' ? 'folder' : null,
          selectedFolder:selected ? { ...message, service:state.folderRequest.service } : state.selectedFolder };
        if (!selected || state.pending || !state.collection || needsFullForm(state)) return next;
        const draft = {...draftFor(state),folderSelection:{mode:'selected',selectionId:message.selectionId}};
        next.collection = {...state.collection,draft,shortcut:null};
        return state.folderRequest.shortcut || state.collection.editing ? collect(next,collectDraft(next,draft)) : next;
      }
      case 'view': {
        if (!fields(message, { type: oneOf('view'), run: id, key: views, workTick: tick })) return pause(state);
        if (['native-recovery', 'reboot-required', 'paused'].includes(message.key)) {
          const stopped = pause(state);
          // An outer catch must not erase the specific failure already shown.
          const key = message.key === 'paused' && state.view === 'first-files-stop' ? state.view : message.key;
          return { ...stopped, fault: null, view: key, stageTick: state.now };
        }
        if (state.pending || state.view === 'choices' || state.view === 'finish') return state;
        if (message.key === 'prepare' && ['claude-signed-in', 'claude-checking'].includes(state.view)) return state;
        if (Object.hasOwn(providerViews, message.key) &&
            !state.operations.some(item => item.view === providerViews[message.key])) return pause(state);
        if (message.key === 'background' && !state.sourceStates.some(item => ['loading', 'partial'].includes(item.phase))) return pause(state);
        return { ...state, view: message.key, stageTick: message.key !== state.view ? state.now : state.stageTick };
      }
      case 'sources': {
        if (!fields(message, { type: oneOf('sources'), run: id, states: arrayOf(sourceState, 4, 1) }) ||
            new Set(message.states.map(item => item.sourceId)).size !== message.states.length) return pause(state);
        const update = { ...state, sourceStates: snapshot(message.states) };
        const selected = message.states.filter(item => item.selected);
        return selected.length && selected.every(item => item.phase === 'checked') ?
          setWork(update, 'sources', ['sources']) : update;
      }
      case 'answer-preview': {
        if (!fields(message, { type: oneOf('answer-preview'), run: id, binding: digest, answerReceipt: id, sourceReceipt: id,
          question: safeAnswerText, figurePeriod: safeAnswerText, coverage: safeAnswerText, gaps: safeAnswerText,
          estimates: safeAnswerText, sourceCheck: safeAnswerText })) return pause(state);
        if (state.pending?.key !== 'answer.check' || state.pending.binding !== message.binding ||
            state.pending.context.answerReceipt !== message.answerReceipt || state.pending.context.sourceReceipt !== message.sourceReceipt) return state;
        return { ...state, proof: { ...message, kind: 'answer' } };
      }
      case 'finish-ready': {
        if (!fields(message, { type: oneOf('finish-ready'), run: id, hostname, answerReceipt: id, reopenReceipt: id,
          operation: id })) return pause(state);
        if (state.pending || state.verifiedAnswer !== message.answerReceipt || !state.sourceStates.some(item => item.phase === 'checked') ||
            !state.operations.some(item => item.operation === message.operation && item.view === 'finish')) return state;
        return { ...state, view: 'finish', proof: { ...message, kind: 'finish' }, finishedConnection: null, stageTick: state.now };
      }
      case 'installation-finish': {
        if (!fields(message, { type: oneOf('installation-finish'), run: id, hostname, operation: id,
          files: oneOf('skipped', 'empty', 'indexed', 'loading', 'partial', 'unconfirmed'),
          connection: oneOf('verified', 'loading'), answerReceipt: nullable(id),
          ...(Object.hasOwn(message, 'daily') ? { daily: dailyProof } : {}),
          ...(Object.hasOwn(message, 'checks') || Object.hasOwn(message, 'fileCount') ? {
            checks: oneOf('checking', 'done', 'waiting', 'timeout'), fileCount: nullable(tick) } : {}),
          ...(Object.hasOwn(message, 'google') ? { google: oneOf('verified', 'pending') } : {}),
          ...(Object.hasOwn(message, 'claudeAction') ? { claudeAction: oneOf('sign-in', 'connect') } : {}) }) ||
          (Object.hasOwn(message, 'claudeAction') && (message.connection !== 'loading' || !message.google))) return pause(state);
        if ((message.fileCount !== undefined && message.fileCount !== null &&
              (message.files !== 'indexed' || message.fileCount < 1)) ||
            (message.checks === 'done' && (!message.answerReceipt || ['loading', 'unconfirmed'].includes(message.files)))) return pause(state);
        if (state.pending || (state.proof?.type === 'installation-finish' &&
              state.proof.operation !== message.operation) || (message.answerReceipt !== null &&
            (message.answerReceipt !== state.verifiedAnswer || message.connection !== 'verified')) ||
            !state.operations.some(item => item.operation === message.operation && item.view === 'finish')) return state;
        return { ...state, view: 'finish', proof: { ...message, kind: 'finish',
          ...(state.dailyOverride?.operation === message.operation ? {daily:state.dailyOverride.daily} : {}) }, finishedConnection: null, stageTick: state.now };
      }
      default: return pause(state);
    }
  }

  function status(state, message) {
    if (!fields(message, { v: oneOf(2), type: oneOf('status'), run: id, lease: id, operation: wireStage,
      state: oneOf('running', 'waiting', 'verified', 'paused', 'failed'), reason: wireReason, workTick: tick })) return pause(state);
    if (state.work && (message.workTick < state.work.workTick || message.workTick === state.work.workTick &&
        (message.operation !== 'doctor' || state.work.operation === 'doctor' && state.work.state === message.state))) return state;
    let update = { ...state, work: { ...message, seenAt: state.now ?? 0 } };
    const step = message.operation === 'creation' && !state.creationApproved ? 'prepare' : workStatusSteps[message.operation];
    if (step && message.state === 'running') update = setWork(update, step);
    if (step && message.state === 'verified') {
      const marks = { creation: 'create', smoke: 'smoke', connection: 'claude', claude: null,
        tools: 'doctor', recovery: null };
      const mark = Object.hasOwn(marks, message.operation) ? marks[message.operation] : message.operation;
      update = setWork(update, message.operation === 'creation' ? 'check' : update.engineWork?.step ?? step,
        workMarks(mark) ? [mark] : []);
    }
    if (message.operation === 'model') {
      if (message.state === 'paused' && message.reason === 'setup-paused') return { ...update, modelState: 'deferred' };
      if (message.state === 'verified') return { ...update, modelState: 'verified',
        ...(!state.pending && !state.operation && state.view !== 'finish' ? { view: 'model-wait' } : {}) };
      if (message.state === 'running' || message.state === 'failed') return { ...update, modelState: message.state,
        ...(!state.pending && !state.operation && state.view !== 'finish' ? { view: 'model-wait', stageTick: state.now } : {}) };
    }
    if (state.pending || state.operation || state.view === 'finish') return update;
    if (message.operation === 'claude' && message.state === 'verified' && !state.claudeSignedIn)
      return { ...update, view: 'claude-signed-in', claudeSignedIn: true, stageTick: state.now };
    if (message.operation !== 'doctor' || !state.claudeSignedIn) return update;
    if (message.state !== 'running' && state.view !== 'claude-checking') return update;
    const view = { running: 'claude-checking', verified: 'claude-check-passed', failed: 'claude-check-failed' }[message.state];
    return view ? { ...update, view, stageTick: state.now } : update;
  }

  function operation(state, message) {
    const registered = state.operations.find(item => item.operation === message.operation);
    if (!registered) return pause(state);
    if (message.type === 'operation-open') {
      if (!fields(message, { v: oneOf(2), type: oneOf('operation-open'), run: id, lease: id, seq, request: id,
        operation: id, provider, binding: digest, mode: oneOf('embedded', 'browser') }) || message.provider !== registered.provider ||
        message.mode !== registered.mode) return pause(state);
      if (state.pending || state.operation || state.nextSeq !== message.seq) return pause(state);
      if (registered.view === 'plan' && !state.account) return pause(state);
      return { ...state, nextSeq: null, openRequested: registered.view === 'claude' ? state.openRequested : null, providerFeedback: null, browserLaunch: null, operation: { ...message, view: registered.view,
        accountId: state.account?.accountId, authAttempt: state.account?.authAttempt }, stageTick: state.now,
        ...(registered.view === 'cloudflare' ? { account: null, paid: null, cloudflareIssue: null } : {}),
        ...(registered.view === 'plan' ? { paid: null } : {}) };
    }
    if (!fields(message, { v: oneOf(2), type: oneOf('operation-result'), run: id, lease: id, request: id, operation: id,
      binding: digest, result: oneOf('verified', 'cancelled', 'expired', 'failed'), reason: wireReason })) return pause(state);
    const active = state.operation;
    if (!active || active.request !== message.request || active.operation !== message.operation || active.binding !== message.binding) return state;
    const verified = message.result === 'verified';
    const signedIn = verified && active.view === 'claude';
    const returned = { ...state, operation: null, openRequested: null, providerFeedback: null, browserLaunch: null, lastSeq: active.seq, stageTick: state.now,
      view: signedIn ? 'claude-signed-in' : active.view === 'claude' ? 'working' : verified ? 'foreground-return' : 'provider-paused', reason: message.reason,
      claudeAttempt: null, claudeActionSent: false, claudeSignedIn: active.view === 'claude' ? signedIn : state.claudeSignedIn,
      cloudflareIssue: active.view === 'cloudflare' && !verified ?
        (message.result === 'expired' ? 'timed-out' : message.reason) : state.cloudflareIssue,
      googleCancelled: active.provider === 'google' ? message.result === 'cancelled' : state.googleCancelled };
    return verified && active.view === 'cloudflare' ? setWork(returned, 'cloudflare', ['cloudflare'], true) : returned;
  }

  function control(state, message) {
    if (message.run !== state.boot.run) return pause(state);
    if (message.type === 'hello-ack') {
      if (!fields(message, { v: oneOf(2), type: oneOf('hello-ack'), run: id, build: oneOf(state.boot.build),
        catalog: oneOf(state.boot.catalog), lease: id, nextSeq: seq })) return pause(state);
      if (state.pending || state.operation || state.lease === message.lease || message.nextSeq <= (state.lastSeq ?? 0)) return pause(state);
      return { ...state, lease: message.lease, nextSeq: message.nextSeq, heartbeat: null, work: null };
    }
    if (!state.lease || message.lease !== state.lease) return pause(state);
    switch (message.type) {
      case 'prompt': {
        if (!promptValid(state, message) || state.pending || state.operation || message.seq !== state.nextSeq) return pause(state);
        let next = { ...state, pending: snapshot(message), nextSeq: null, sent: false, stageTick: state.now, error: null,
          ...(message.key === 'cloudflare.account' && state.account?.authAttempt !== message.context.authAttempt ?
            { account: null, paid: null } : {}) };
        if (message.key === 'passkey.start' && state.finishedConnection?.provider === 'passkey' && state.finishedConnection.openApproved === true) {
          // The correlated Ready click already requested this Brain. Carry that
          // intent through the normal leased approval once, for the exact host.
          if (state.finishedConnection.passkeyApproved || message.context.hostname !== state.finishedConnection.proof.hostname)
            return pause(state);
          next = { ...next, finishedConnection: { ...state.finishedConnection, passkeyApproved: true } };
          return submit(next, submission(next.pending, 'open', null));
        }
        return next;
      }
      case 'consumed': return consume(state, message);
      case 'lease-ready':
        if (!fields(message, { v: oneOf(2), type: oneOf('lease-ready'), run: id, lease: id, nextSeq: seq })) return pause(state);
        if (state.pending || state.operation || state.nextSeq !== null || message.nextSeq !== state.lastSeq + 1) return pause(state);
        return { ...state, nextSeq: message.nextSeq };
      case 'heartbeat':
        if (!fields(message, { v: oneOf(2), type: oneOf('heartbeat'), run: id, lease: id, tick })) return pause(state);
        return state.heartbeat && message.tick <= state.heartbeat.tick ? state :
          { ...state, heartbeat: { tick: message.tick, seenAt: state.now ?? 0 } };
      case 'status': return status(state, message);
      case 'operation-open': case 'operation-result': return operation(state, message);
      default: return pause(state);
    }
  }

  function reduceCore(state = initial(), message) {
    if (state.outbox) state = { ...state, outbox: null };
    if (!message || typeof message.type !== 'string') return pause(state);
    if (message.type === 'boot') {
      if (state.boot || !fields(message, bootFields)) return pause(state);
      const boot = snapshot(message);
      return { ...state, boot, operations: boot.allowedOperations, outbox: { type: 'ui-ready', uiVersion: '2', catalog: boot.catalog } };
    }
    if (message.type === 'clock' && fields(message, { type: oneOf('clock'), now: tick })) {
      return state.now !== null && message.now <= state.now ? state :
        { ...state, now: message.now, stageTick: state.stageTick ?? message.now,
          browserLaunch: state.browserLaunch && state.browserLaunch.startedAt === null ?
            { ...state.browserLaunch, startedAt: message.now } : state.browserLaunch,
          engineWork: state.engineWork && state.engineWork.startedAt === null ?
            { ...state.engineWork, startedAt: message.now } : state.engineWork };
    }
    if (message.type === 'assisted' && fields(message, { type: oneOf('assisted'), value: bool })) return { ...state, assisted: message.value };
    if (!state.boot) return pause(state);
    // A failed optional connection restores the previously checked installation.
    // Correlate before the fault guard so a lost child channel cannot erase Finish.
    if (['finish-reconnect-unavailable', 'finish-reconnect-complete'].includes(message.type) && state.finishedConnection &&
        fields(message, { type: oneOf('finish-reconnect-unavailable', 'finish-reconnect-complete'), operation: id, provider: oneOf('claude', 'google', 'passkey', 'daily') }) &&
        message.operation === state.finishedConnection.proof.operation && message.provider === state.finishedConnection.provider &&
        (message.type !== 'finish-reconnect-complete' || (message.provider === 'passkey' && !state.finishedConnection.returning))) {
      return restoreFinish(state, { complete: message.type === 'finish-reconnect-complete' });
    }
    if (message.type === 'finish-reconnect-complete') return state;
    if (['show-help', 'close-help', 'help-send', 'help-result', 'help-copy', 'help-copy-result'].includes(message.type)) return help(state, message);
    // Retired helper traffic cannot erase the checked Finish while it stops.
    if (state.finishedConnection?.returning) return state;
    if (state.fault) return state;
    // Optional display facts never approve an action, advance a milestone, or pause setup.
    if (message.type === 'creation-timing') return acceptTiming(state, message);
    if (message.type === 'claude-preparation') {
      if (!fields(message, { type: oneOf('claude-preparation'), run: id,
        state: oneOf('running', 'ready', 'serial') }) || message.run !== state.boot.run) return state;
      return { ...state, claudePreparation: message.state };
    }
    if (message.type === 'engine-progress') {
      // app.js sends this only after validating the real, ordered v1 event.
      if (!fields(message, { type: oneOf('engine-progress'), step: workSteps,
        completed: arrayOf(oneOf('tools', 'kit', 'create', 'google', 'claude'), 5) })) return state;
      return setWork(state, message.step === 'create' && !state.creationApproved ? 'prepare' : message.step, message.completed);
    }
    if (message.type === 'prework-offer') return preworkOffer(state, message);
    if (message.type === 'prework-action') {
      if (!fields(message, { type: oneOf('prework-action'), run: id, scope: id, request: id, action: preworkAction }) ||
          message.run !== state.boot.run || message.scope !== state.prework?.scope || state.preworkBusy ||
          !preworkActions(state).includes(message.action)) return state;
      return { ...state, preworkBusy: message.request, outbox: message };
    }
    if (message.type === 'anthropic-entry-retry' && state.pending?.key === 'model.choice')
      return { ...state, sent: false, submitted: null, outbox: null };
    if (message.type === 'submit') return message.v === 2 ? submit(state, message) : state;
    if (message.v === 2) return control(state, message);
    switch (message.type) {
      case 'retry-draft': {
        const restored = Object.hasOwn(message, 'selectedFolder');
        if (!fields(message, {type: oneOf('retry-draft'), run: id, choices: draftChoices,
              ...(restored ? { selectedFolder: nullable(value => fields(value, { selectionId: id, label })) } : {}) }) || message.run !== state.boot.run ||
            state.view !== 'opening' || state.lease || state.retryDraft || message.choices.revision !== 1 ||
            (!restored && message.choices.folderSelection?.mode !== 'skip') || (message.selectedFolder &&
              (message.choices.folderSelection?.mode !== 'selected' ||
               message.selectedFolder.selectionId !== message.choices.folderSelection.selectionId))) return pause(state);
        return {...state, retryDraft: snapshot(message.choices), selectedFolder: message.selectedFolder ? snapshot(message.selectedFolder) : null};
      }
      case 'saved-choices-warning':
        if (!fields(message, { type: oneOf('saved-choices-warning'), run: id }) ||
            message.run !== state.boot.run || state.view !== 'opening' || state.lease) return pause(state);
        return { ...state, retryWarning: true };
      case 'collect': return collect(state, message);
      case 'pick-folder': {
        const localChoice = state.view === 'choices' && !state.pending && !state.collection.submitted &&
          message.revision === state.collection.revision;
        const activePrompt = state.pending?.key === 'folder.select' && message.request === state.pending.request &&
          message.revision === state.pending.revision;
        const shape = exact(message, 'type', 'request', 'revision') ||
          (localChoice && exact(message, 'type', 'request', 'revision', 'shortcut') && folderShortcut(message.shortcut)) ||
          (exact(message, 'type', 'request', 'revision', 'service') && folderService(message.service));
        return (localChoice || activePrompt) && shape ?
          requestFolder(state, message.request, message.revision, message.service, message.shortcut) : state;
      }
      case 'host-lost': return pause(state, 'lost');
      case 'browser-launch': case 'provider-feedback': case 'operations': case 'claude-attempt': case 'disclosures': case 'folder-services': case 'folder-result': case 'view': case 'sources': case 'answer-preview': case 'finish-ready': case 'installation-finish': case 'creation-restored':
        return hostPresentation(state, message);
      case 'provider-control':
        if (!fields(message, { type: oneOf('provider-control'), operation: id, request: id, binding: digest,
          action: oneOf('copy-link', 'reopen', 'cancel') }) || !state.operation || state.operation.mode !== 'browser' ||
          message.operation !== state.operation.operation || message.request !== state.operation.request ||
          message.binding !== state.operation.binding) return state;
        return { ...state, providerFeedback: null, outbox: message };
      case 'claude-action':
        if (!fields(message, { type: oneOf('claude-action'), operation: id, actionId: id, action: oneOf('closed', 'retry') }) ||
            state.operation?.view !== 'claude' || state.operation.operation !== message.operation || state.claudeActionSent ||
            state.claudeAttempt?.actionId !== message.actionId || claudeAction(state) !== message.action) return state;
        return { ...state, claudeActionSent: true, outbox: message };
      case 'finish-start':
      case 'finish-onboarding':
        // Local guidance only. Opening an app or checking a service remains host-owned.
        if (!fields(message, { type: oneOf('finish-start', 'finish-onboarding') }) ||
            !finishIdle(state)) return state;
        return { ...state, [message.type === 'finish-start' ? 'finishUse' : 'finishOnboarding']: true };
      case 'finish-open-bank':
        if (!fields(message, { type: oneOf('finish-open-bank'), operation: id }) || state.view !== 'finish' || state.pending ||
            state.proof?.operation !== message.operation || state.openRequested || state.reconnect || state.bank || state.remote || state.quickbooks) return state;
        return { ...state, bank: {stage:'loading'}, bankRequested: message.operation, error: null, outbox: message };
      case 'bank-keys-ready':
        if (!fields(message, {type:oneOf('bank-keys-ready'),operation:id,environment:oneOf('sandbox','production'),environmentLocked:bool,registered:bool}) ||
            state.bank?.stage !== 'loading' || state.bankRequested !== message.operation) return state;
        return {...state,bank:{stage:'entry',environment:message.environment,environmentLocked:message.environmentLocked,registered:message.registered}};
      case 'bank-keys-save':
        if (!fields(message, {type:oneOf('bank-keys-save'),operation:id,environment:oneOf('sandbox','production'),registered:bool}) ||
            state.bank?.stage !== 'entry' || state.help?.open || state.fault || state.bankRequested !== message.operation || !message.registered ||
            (state.bank.environmentLocked && state.bank.environment !== message.environment)) return state;
        return {...state,dailyOverride:{operation:message.operation,daily:{state:'attention',nextRun:null}},proof:state.proof?.daily ? {...state.proof,daily:{state:'attention',nextRun:null}} : state.proof,bank:{...state.bank,stage:'saving',environment:message.environment,registered:true,error:null},outbox:message};
      case 'bank-keys-progress':
        if (!fields(message,{type:oneOf('bank-keys-progress'),operation:id,stage:oneOf('configuring','deploying','saving')}) ||
            state.bank?.stage !== 'saving' || state.bankRequested !== message.operation) return state;
        return {...state,bank:{...state.bank,progress:message.stage}};
      case 'bank-keys-result': {
        if (!fields(message,{type:oneOf('bank-keys-result'),operation:id,outcome:oneOf('saved','invalid','invalid-keys','unavailable','provider-conflict',
          'environment-conflict','deploy-failed','deploy-uncertain','save-failed','interrupted'),
          ...(Object.hasOwn(message,'daily') ? {daily:dailyProof} : {})}) ||
            !['saving','loading'].includes(state.bank?.stage) || state.bankRequested !== message.operation) return state;
        return {...state,dailyOverride:{operation:message.operation,daily:message.daily || {state:'attention',nextRun:null}},proof:Object.hasOwn(message,'daily') ? {...state.proof,daily:message.daily} : state.proof,bank:{...state.bank,stage:message.outcome === 'saved' ? 'saved' : state.bank.environment && ['invalid','invalid-keys','deploy-failed','save-failed'].includes(message.outcome) ? 'entry' : 'stopped',environmentLocked:state.bank.environmentLocked || ['invalid-keys','save-failed'].includes(message.outcome),error:message.outcome === 'saved' ? null : message.outcome}};
      }
      case 'daily-repair-result':
        if (!fields(message,{type:oneOf('daily-repair-result'),operation:id,daily:dailyProof}) ||
            state.view !== 'finish' || state.proof?.operation !== message.operation || state.reconnect !== 'daily') return state;
        return {...state,reconnect:null,dailyOverride:{operation:message.operation,daily:message.daily},proof:{...state.proof,daily:message.daily}};
      case 'bank-keys-later':
        if (!fields(message,{type:oneOf('bank-keys-later'),operation:id}) || !state.bank || state.bank.stage === 'saving' || state.bankRequested !== message.operation) return state;
        return {...state,bank:null,bankRequested:null,error:null,outbox:message};
      case 'bank-open-result':
        if (!fields(message, { type: oneOf('bank-open-result'), operation: id, outcome: oneOf('done', 'failed') }) ||
            state.bankRequested !== message.operation || state.bank?.stage !== 'saved') return state;
        return { ...state, bank:{...state.bank,opened:message.outcome === 'done'}, error: message.outcome === 'failed' ? 'bankOpen' : null };
      case 'finish-copy-connector':
        if (!fields(message, { type: oneOf('finish-copy-connector'), operation: id }) || state.view !== 'finish' || state.pending ||
            state.proof?.operation !== message.operation || state.openRequested || state.reconnect || state.bankRequested ||
            state.remote?.copying || state.remote?.opening || state.quickbooks ||
            (state.remote && state.remote.operation !== message.operation)) return state;
        return { ...state, remote: { operation: message.operation, copying: true, copied: state.remote?.copied ?? null,
          opening: false, opened: state.remote?.opened ?? false }, error: null, outbox: message };
      case 'connector-copy-result':
        if (!fields(message, { type: oneOf('connector-copy-result'), operation: id, outcome: oneOf('done', 'failed') }) ||
            !state.remote?.copying || state.remote.operation !== message.operation) return state;
        return { ...state, remote: { ...state.remote, copying: false, copied: message.outcome === 'done' } };
      case 'finish-open-claude-connectors':
        if (!fields(message, { type: oneOf('finish-open-claude-connectors'), operation: id }) || !remoteOpen(state) ||
            state.remote.operation !== message.operation || state.remote.opening) return state;
        return { ...state, remote: { ...state.remote, opening: true }, error: null, outbox: message };
      case 'claude-connectors-open-result':
        if (!fields(message, { type: oneOf('claude-connectors-open-result'), operation: id, outcome: oneOf('done', 'failed') }) ||
            !state.remote?.opening || state.remote.operation !== message.operation) return state;
        return { ...state, remote: { ...state.remote, opening: false, opened: state.remote.opened || message.outcome === 'done' },
          error: message.outcome === 'failed' ? 'claudeConnectorsOpen' : null };
      case 'finish-quickbooks':
        // Page-only QuickBooks directions (18s add-on): open, pick an edition, close. Nothing reaches the host.
        if (!fields(message, { type: oneOf('finish-quickbooks'), step: oneOf('open', 'desktop', 'online', 'close') })) return state;
        if (message.step === 'open') return state.view !== 'finish' || state.pending || !state.proof?.operation || state.quickbooks ||
          state.remote || state.openRequested || state.reconnect || state.bankRequested ? state :
          { ...state, quickbooks: { operation: state.proof.operation, edition: null }, error: null };
        if (!state.quickbooks) return state;
        return message.step === 'close' ? { ...state, quickbooks: null, error: null } :
          quickbooksOpen(state) ? { ...state, quickbooks: { ...state.quickbooks, edition: message.step } } : state;
      case 'finish-remote-close':
        // Page-only: no read of new connector grants exists for Setup, so the owner says when it is done.
        if (!fields(message, { type: oneOf('finish-remote-close'), outcome: oneOf('connected', 'later') }) || !state.remote) return state;
        return { ...state, remote: null, remoteDone: state.remoteDone || message.outcome === 'connected',
          remoteDoneOperation: message.outcome === 'connected' ? state.remote.operation : state.remoteDoneOperation, error: null };
      case 'brain-open-result':
        if (!fields(message, { type: oneOf('brain-open-result'), operation: id, outcome: oneOf('done', 'failed') }) ||
            state.view !== 'finish' || state.proof?.kind !== 'finish' || state.finishedConnection ||
            state.proof.operation !== message.operation || state.openRequested !== message.operation) return state;
        return { ...state, openRequested: null, reconnect: null,
          error: message.outcome === 'failed' ? 'brainOpen' : null };
      case 'provider-open': {
        const claudeReady = state.operation?.view === 'claude' && !state.claudeAttempt && state.operation.operation === message.operation;
        if (!fields(message, { type: oneOf('provider-open'), operation: id }) || state.pending || state.openRequested || state.reconnect ||
            (!claudeReady && !availableOperations(state).some(item => item.operation === message.operation))) return state;
        return { ...state, openRequested: message.operation,
          reconnect: state.view === 'finish' ? 'passkey' : state.reconnect, outbox: message };
      }
      case 'finish-reconnect':
      case 'finish-reconnect-started':
      case 'finish-reconnect-unavailable':
        if (!fields(message, { type: oneOf('finish-reconnect', 'finish-reconnect-started', 'finish-reconnect-unavailable'),
          operation: id, provider: oneOf('claude', 'google', 'passkey', 'daily'),
          ...(message.type === 'finish-reconnect-started' && message.provider === 'passkey' && Object.hasOwn(message, 'openApproved') ?
            { openApproved: yes } : {}) }) || state.proof?.operation !== message.operation ||
          !(message.provider === 'passkey' ? state.view === 'finish' && state.openRequested === message.operation :
            message.provider === 'daily' ? state.view === 'finish' : pendingConnections(state).includes(message.provider))) return state;
        if (message.type === 'finish-reconnect') return state.reconnect ? state :
          { ...state, reconnect: message.provider, error: null, outbox: message };
        if (state.reconnect !== message.provider) return state;
        if (message.type === 'finish-reconnect-unavailable') return { ...state, reconnect: null, openRequested: null,
          error: message.provider === 'passkey' ? 'passkeyOpen' : 'reconnect-' + message.provider };
        return { ...state, view: message.provider === 'claude' ? 'connect-claude' : message.provider === 'google' ? 'google-open' : message.provider === 'daily' ? 'finish-wait' : 'resume-review',
          finishedConnection: ['claude', 'google', 'passkey', 'daily'].includes(message.provider) ? {
            provider: message.provider, ...(message.openApproved === true ? { openApproved: true } : {}),
            proof: state.proof, operations: state.operations, sourceStates: state.sourceStates,
            verifiedAnswer: state.verifiedAnswer, workDone: state.workDone
          } : null,
          proof: null, verifiedAnswer: null, sourceStates: [],
          reconnect: null, openRequested: null, operations: [], claudeAttempt: null, claudeSignedIn: false,
          lease: null, nextSeq: null, heartbeat: null, work: null, stageTick: state.now, engineWork: null,
          workDone: (state.workDone ?? []).filter(mark => ![message.provider, 'sources', 'answer'].includes(mark)) };
      case 'cloudflare-upgrade':
      case 'cloudflare-upgrade-unavailable':
        if (!exact(message, 'type', 'request') || state.pending?.key !== 'cloudflare.paid' ||
            state.sent || state.pending.request !== message.request) return state;
        return message.type === 'cloudflare-upgrade' ? { ...state, error: null, outbox: message } :
          { ...state, error: 'upgrade' };
      default: return pause(state);
    }
  }

  const preworkAction = oneOf('hello-check', 'pin-enroll', 'pin-settings', 'workers-upgrade', 'claude-plans', 'claude-account',
    'cloudflare-create', 'cloudflare-security', 'google-create', 'google-security');
  const preworkStages = {
    'passkey.choice': ['hello-check', 'pin-enroll', 'pin-settings'], 'passkey.start': ['hello-check', 'pin-enroll', 'pin-settings'],
    'cloudflare.paid': ['workers-upgrade', 'cloudflare-security'],
    'claude-open': ['claude-account', 'claude-plans'], 'claude-wait': ['claude-account', 'claude-plans'],
    'cloudflare-open': ['cloudflare-create', 'cloudflare-security'], 'cloudflare-wait': ['cloudflare-create', 'cloudflare-security'],
    'google-open': ['google-create', 'google-security'], 'google-wait': ['google-create', 'google-security']
  };
  function preworkActions(state) {
    return state.prework?.stage === viewKey(state) && !state.sent && !state.fault ? preworkStages[viewKey(state)] ?? [] : [];
  }
  function preworkOffer(state, message) {
    if (!fields(message, { type: oneOf('prework-offer'), run: id, scope: id,
      stage: oneOf('none', ...Object.keys(preworkStages)), hello: oneOf('unknown', 'ready', 'needs-pin', 'unavailable', 'check-error'),
      result: oneOf('idle', 'opened', 'open-failed', 'checked'), request: nullable(id) }) || message.run !== state.boot.run) return state;
    if (message.request && (message.scope !== state.prework?.scope || message.request !== state.preworkBusy)) return state;
    if (message.stage !== 'none' && message.stage !== viewKey(state)) return state;
    return { ...state, prework: snapshot(message), preworkBusy: null };
  }
  function preworkPanel(state) {
    const actions = preworkActions(state);
    if (!actions.length) return '';
    const labels = { 'hello-check': state.prework.result === 'idle' ? 'Check Windows Hello' : 'Check again',
      'pin-enroll': 'Set up Windows PIN', 'pin-settings': 'Open sign-in options', 'workers-upgrade': 'Upgrade Workers plan',
      'claude-account': 'Review Claude account', 'claude-plans': 'Review Claude plans',
      'cloudflare-create': 'Create a Cloudflare account', 'cloudflare-security': 'Review Cloudflare security',
      'google-create': 'Create a Google account', 'google-security': 'Review Google security' };
    const helloCopy = { unknown: 'Setup can check Windows Hello before you create your passkey.',
      ready: 'Windows Hello is ready. Your Brain still needs passkey creation and a test sign-in.',
      'needs-pin': 'Windows Hello needs setup. Open Windows Settings and create your PIN privately, then check again.',
      unavailable: 'Windows Hello is unavailable on this device or blocked by policy. Use the passkey choices or get help.',
      'check-error': 'Setup could not check Windows Hello. Try again or use the passkey choices.' };
    const copy = actions.includes('hello-check') ? helloCopy[state.prework.hello] : actions.includes('workers-upgrade') ?
      'Setup cannot verify billing with this sign-in. Workers Paid has a minimum $5 USD per month, plus additional usage charges. Open the selected account and confirm Paid shows Current plan before answering the question above. A website plan is separate.' :
      actions.includes('claude-plans') ? 'Already subscribed? Review Claude account, then Settings and Billing. Use your supported subscription or team access, then finish Claude sign-in and the required tool check here. Setup cannot verify your subscription from a browser visit. Console credits for the optional Brain answer model are separate. Review plans only if needed, then return to Setup.' :
      actions.includes('google-create') ? 'Use the Google account that holds your files and email. A new account will not contain your existing mail or files. Review two-step sign-in in Google security. Workspace restrictions may need your administrator. Finish privately, then return to Setup and continue the original sign-in and access review.' :
      'You can create this account now. Verify your email before setting up two-step sign-in in Cloudflare security. Finish privately in the provider page, then return to Setup and continue the original sign-in. Account creation alone does not grant access.';
    const result = state.preworkBusy ? 'Waiting for this check or page to open.' : state.prework.result === 'open-failed' ?
      'Setup could not open that page. Try again or get help.' : state.prework.result === 'opened' ?
        'Finish privately, then return to Setup. Check again or continue the original question. Opening the page did not complete this step.' : '';
    return `<aside class="prework" aria-label="Finish this step here">${text(copy, 'detail')}` +
      `<div class="actions">${actions.map(action => button(labels[action], 'prework-' + action, 'secondary', 'button', !!state.preworkBusy)).join('')}</div>` +
      `<p class="detail" role="status">${escape(result)}</p></aside>`;
  }

  function availableOperations(state) {
    if (state.fault || state.pending || state.operation || !state.boot) return [];
    return state.operations.filter(item => item.view === 'finish' ? state.view === 'finish' && state.proof.operation === item.operation :
      providerViews[state.view] === item.view && (item.view !== 'plan' || !!state.account));
  }

  const providerViews = Object.freeze({ 'claude-open': 'claude', 'cloudflare-open': 'cloudflare', 'plan-open': 'plan',
    'google-open': 'google', 'model-open': 'model' });

  function claudeAction(state) {
    return { browser: 'closed', closed: 'retry', timeout: 'retry', failed: 'retry' }[state.claudeAttempt?.step];
  }

  function submission(pending, action, value) {
    const { run, lease, seq, request, key, revision, binding } = pending;
    return { v: 2, type: 'submit', run, lease, seq, request, key, revision, binding, action, value };
  }

  // The renderer and the page adapter use the same form/action mapping below.
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const lock='<svg width="14" height="16" viewBox="0 0 14 16" fill="none" aria-hidden="true"><rect x="1.5" y="7" width="11" height="8" rx="2" stroke="currentColor" stroke-width="1.3"/><path d="M4 7V5a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.3"/></svg>';
  const shield='<svg width="15" height="17" viewBox="0 0 20 22" fill="none" aria-hidden="true"><path d="m10 2 7 3v6c0 4-4 7-7 9-3-2-7-5-7-9V5l7-3Z" stroke="currentColor" stroke-width="1.4"/><path d="m6 11 3 3 5-6" stroke="currentColor" stroke-width="1.4"/></svg>';
  const fingerprint = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 7a10 10 0 0 1 16 0M3 15v-3a9 9 0 0 1 18 0v3M6 19c1-2 1-4 1-7a5 5 0 0 1 10 0c0 3 .4 5 1.5 7M9 21c1.5-3 2-6 2-9a1 1 0 0 1 2 0c0 3 .5 6 2 9"/></svg>';
  const google='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>';
  const microsoft='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#f25022" d="M2 2h9.5v9.5H2z"/><path fill="#7fba00" d="M12.5 2H22v9.5h-9.5z"/><path fill="#00a4ef" d="M2 12.5h9.5V22H2z"/><path fill="#ffb900" d="M12.5 12.5H22V22h-9.5z"/></svg>';
  const windows='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#0078d4" d="M2 2h9.5v9.5H2zM12.5 2H22v9.5h-9.5zM2 12.5h9.5V22H2zM12.5 12.5H22V22h-9.5z"/></svg>';
  const claude=(function(){let s='<svg viewBox="0 0 24 24" aria-hidden="true"><g stroke="#d97757" stroke-width="2.3" stroke-linecap="round">';for(let k=0;k<6;k++)s+='<path d="M12 3.2v17.6" transform="rotate('+(k*30)+' 12 12)"/>';return s+'</g></svg>';})();
  const cloudflare='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#f38020" d="M6.2 18.5h10.9a3.6 3.6 0 0 0 .7-7.13A5.7 5.7 0 0 0 6.9 9.7a4.45 4.45 0 0 0-.7 8.8Z"/><path fill="#faae40" d="M18.3 18.5h2.3a2.5 2.5 0 0 0 .1-5 3 3 0 0 0-1.5.4 5 5 0 0 1 .2 2.1 2.8 2.8 0 0 1-1.100 2.500Z"/></svg>';
  const apple='<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#111" d="M16.4 12.6c0-2.3 1.9-3.4 2-3.5-1.1-1.6-2.8-1.8-3.4-1.8-1.4-.1-2.8.9-3.5.9s-1.8-.8-3-.8c-1.5 0-3 .9-3.8 2.3-1.6 2.8-.4 7 1.2 9.3.8 1.1 1.7 2.4 2.9 2.3 1.2 0 1.6-.7 3-.7s1.8.7 3 .7c1.3 0 2.1-1.1 2.8-2.3.9-1.3 1.3-2.6 1.3-2.6s-2.5-1-2.5-3.8zM14.2 5.8c.6-.8 1.1-1.8 1-2.8-.9 0-2 .6-2.7 1.4-.6.7-1.1 1.7-1 2.7 1 .1 2-.5 2.7-1.3z"/></svg>';
  const qb='<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#2CA01C"/><text x="12" y="16.2" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="11" fill="#fff">qb</text></svg>';

  const trustLabels = {apple:'Apple', microsoft:'Microsoft', google:'Google', quickbooks:'QuickBooks',
    casa:'CASA (TAC Security)', zap:'Web scan (OWASP ZAP)', ssl:'SSL Labs test', hsts:'HTTPS only (HSTS)'};
  const trustKeys = Object.keys(trustLabels);
  function trustDocument(raw) {
    if (typeof raw !== 'string' || raw.length > 16384 ||
        (typeof TextEncoder !== 'undefined' && new TextEncoder().encode(raw).length > 16384)) return null;
    let report;
    try { report = JSON.parse(raw); } catch { return null; }
    if (!exact(report,'version','rows') || report.version !== 1 || !Array.isArray(report.rows) ||
        ![trustKeys.length,trustKeys.length-1].includes(report.rows.length)) return null;
    // An otherwise valid report with one omission must not inherit a green check.
    const missing = report.rows.length === trustKeys.length ? null :
      trustKeys.find(key => !report.rows.some(item => item?.id === key));
    const rows = {};
    let index = 0;
    const plain = (s, max) => typeof s === 'string' && s.length <= max && !!s.trim() &&
      !/[\x00-\x1f<>\u202a-\u202e\u2066-\u2069]|\bcertified\b|soc\s*2/i.test(s);
    for (const key of trustKeys) {
      if (key === missing) {
        rows[key] = {label:trustLabels[key],status:'Missing',color:'neutral',date:'',
          evidence:'The site did not report this check.'};
        continue;
      }
      const item = report.rows[index++];
      if (!exact(item, 'id','label','status','color','date','evidence', ...(key === 'ssl' ? ['grade'] : [])) ||
          item.id !== key || !plain(item.label, 32) || !plain(item.status, 32) || !plain(item.evidence, 320) ||
          !['green','neutral','red'].includes(item.color) || !matches(/^\d{4}-\d\d-\d\d$/,item.date) ||
          !Number.isFinite(Date.parse(item.date)) || new Date(item.date).toISOString().slice(0,10) !== item.date) return null;
      if (key === 'ssl') {
        if (!plain(item.grade, 3) || item.status !== 'Grade ' + item.grade) return null;
        if (item.color === 'green' && (!['A','A+'].includes(item.grade) || item.label !== item.grade)) return null;
        if (item.label !== item.grade && item.label !== trustLabels.ssl) return null;
      }
      rows[key] = item;
    }
    return rows;
  }

  // Help retains the dated report. Welcome labels never grant readiness,
  // publisher verification or permission to request a certificate.
  function trustPanel(state = {}, summary = false) {
    const rows = state.trustRows;
    const icons = { apple, microsoft, google, quickbooks:qb,
      casa: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#2256d8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>',
      zap: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#2256d8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>',
      ssl: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#2256d8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/></svg>',
      hsts: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#2256d8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 2.5 14.4 0 17M12 3.5c-2.5 2.6-2.5 14.4 0 17"/></svg>'
    };
    function row(key) {
      let {label:name, status, color, evidence, date} = rows[key];
      if (key === 'ssl') name = trustLabels.ssl;
      if (key === 'microsoft' && state.setupSignature !== 'valid') {
        name = 'Microsoft';
        status = state.setupSignature === 'unsigned' ? 'Unsigned build' :
          state.setupSignature === 'unverified' ? 'Signature unverified' : 'Checking signature';
        color = 'neutral';
        evidence = 'Setup has not confirmed a valid Financial Brain LLC signature on this copy.';
        date = '';
      }
      if (summary) {
        const mark = trustKeys.indexOf(key) < 4 ? 'Certified' : 'Done';
        return '<li><span class="tp-ic">' + icons[key] + '</span><span class="tp-tx">' +
          escape(trustLabels[key]) + '</span><span class="tp-status tp-' + color + '">' +
          (color === 'green' ? '✓ ' + mark : escape(status)) + '</span></li>';
      }
      const icon = color === 'green' ? (/underway$/i.test(status) ? '&#9679;' : '&#10003;') : '';
      const stamp = date && (key === 'ssl' || key === 'zap') ? ' · ' + date : '';
      return '<li><details><summary><span class="tp-ic">' + icons[key] + '</span>' +
        '<span class="tp-tx">' + escape(name) + '</span><span class="tp-status tp-' + color + '">' +
        '<span aria-hidden="true">' + icon + '</span> ' + escape(status + stamp) + '</span></summary>' +
        '<p>' + escape((date ? date + ' · ' : '') + evidence) + '</p></details></li>';
    }
    const heading = rows && state.setupSignature === 'valid' && trustKeys.every(key => rows[key].color === 'green')
      ? (summary ? 'CERTIFIED' : 'Verified and tested') : 'Verification status';
    const insurance = summary ? '<li><span class="tp-ic"><svg viewBox="0 0 24 24" fill="none" stroke="#2256d8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0118 0z"/><path d="M12 12v6a2 2 0 004 0"/></svg></span>' +
      '<span class="tp-tx">$1M cyber insurance</span><span class="tp-status tp-green">✓ Done</span></li>' : '';
    return '<aside class="tpanel" aria-label="' + heading + '">' +
      (rows ? '<h3>' + heading + '</h3><ul class="tp-list">' + trustKeys.slice(0,4).map(row).join('') +
        '</ul><h3>Security tests</h3><ul class="tp-list">' + trustKeys.slice(4).map(row).join('') + insurance + '</ul>' :
        state.boot ? '<p>Checking verification details…</p>' : '<p>Verification details are available in Setup.</p>') + '</aside>';
  }

  const brand = key => ({claude, cloudflare, google, plan: cloudflare, passkey: windows, model: claude})[key] || '';
  const badge = key => brand(key) ? '<span class="provider-logo" aria-hidden="true">' + brand(key) + '</span>' : '';
  const button = (text, action, modifier = 'secondary', type = 'button', disabled = false, logo = '') =>
    `<button type="${type}" class="${modifier}" data-action="${escape(action)}"${disabled ? ' disabled' : ''}>` +
    (action === 'provider' ? badge(logo) + escape(text) : escape(text) + badge(logo)) + '</button>';
  // The brand marks are inline so the folder screen needs no network resources.
  const folders = {
    'google-drive': ['Google Drive', '<path fill="#00832d" d="M3.2 21.5 0 16 7.5 3h6.4z"/><path fill="#2684fc" d="M3.2 21.5 6.4 16H24l-3.2 5.5z"/><path fill="#ffba00" d="M24 16h-6.4L10 3h6.4z"/>'],
    dropbox: ['Dropbox', '<path fill="#0061ff" d="M6 1.807 0 5.629l6 3.822 6.001-3.822L6 1.807zM18 1.807l-6 3.822 6 3.822 6-3.822-6-3.822zM0 13.274l6 3.822 6.001-3.822L6 9.452l-6 3.822zM18 9.452l-6 3.822 6 3.822 6-3.822-6-3.822zM6 18.371l6.001 3.822 6-3.822-6-3.822L6 18.371z"/>'],
    onedrive: ['OneDrive', '<path fill="#0364b8" d="M6.6 7.9a7.1 7.1 0 0 1 12.9 2 4.9 4.9 0 0 1-.4 9.8H6A6 6 0 0 1 6.6 7.9Z"/><path fill="#0f78d4" d="M1.3 17.4a6 6 0 0 1 7.9-8.9l4.8 2.9L3.2 19a6 6 0 0 1-1.9-1.6Z"/><path fill="#28a8ea" d="M3.2 19 17 10.5a4.9 4.9 0 1 1 2.1 9.2H6c-1 0-2-.2-2.8-.7Z"/>'],
    box: ['Box', '<path fill="#0061d5" d="M.959 5.523c-.54 0-.959.42-.959.899v7.549a4.59 4.59 0 004.613 4.494 4.717 4.717 0 004.135-2.457c.779 1.438 2.337 2.457 4.074 2.457 2.577 0 4.674-2.037 4.674-4.613.06-2.457-2.037-4.495-4.613-4.495-1.738 0-3.295.959-4.074 2.397-.78-1.438-2.338-2.397-4.135-2.397-1.079 0-2.038.36-2.817.899V6.422a.92.92 0 00-.898-.899zM17.602 9.26a.95.95 0 00-.704.158c-.36.3-.479.899-.18 1.318l2.397 3.116-2.396 3.115c-.3.42-.24.96.18 1.26.419.3 1.016.298 1.316-.122l2.039-2.636 2.096 2.697c.3.36.899.419 1.318.12.36-.3.42-.84.121-1.259l-2.338-3.115 2.338-3.057c.3-.419.298-1.018-.121-1.318-.48-.3-1.019-.24-1.318.18l-2.096 2.576-2.04-2.695c-.149-.18-.373-.3-.612-.338zM4.613 11.154c1.558 0 2.817 1.26 2.817 2.758 0 1.558-1.259 2.756-2.817 2.756-1.558 0-2.816-1.198-2.816-2.756 0-1.498 1.258-2.758 2.816-2.758zm8.27 0c1.558 0 2.816 1.26 2.816 2.758-.06 1.558-1.318 2.756-2.816 2.756-1.558 0-2.817-1.198-2.817-2.756 0-1.498 1.259-2.758 2.817-2.758Z"/>']
  };

  // Non-interactive examples. These never establish approval, account status or publisher identity.
  const illustrations = Object.freeze({
    desktop: '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true">' +
      '<rect x="4" y="6" width="24" height="16" rx="2.5" fill="#5b8def"/>' +
      '<rect x="7" y="9" width="18" height="10" rx="1" fill="#dbe7ff"/>' +
      '<path d="M12 26h8M16 22v4" stroke="#5b8def" stroke-width="2.2" stroke-linecap="round"/></svg>',
    downloads: '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true">' +
      '<rect x="4" y="4" width="24" height="24" rx="7" fill="#e2f3ea"/>' +
      '<path d="M16 9v11m-5-5 5 5 5-5M10 24h12" stroke="#1f8a4c" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    folder: '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true">' +
      '<path d="M4 9a2 2 0 0 1 2-2h7l3 3h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9Z" fill="#f6c343"/>' +
      '<path d="M4 13h24v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V13Z" fill="#fbd870"/></svg>',
    pause: '<div class="pause-pic">' +
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 200" width="240" height="200" role="img" aria-label="A cartoon monkey banging on a laptop">' +
      '<circle cx="120" cy="100" r="96" fill="#eef3ff"/>' +
      '<g stroke="#2256d8" stroke-width="5" stroke-linecap="round" fill="none">' +
      '<path d="M40 70l-14-8M36 92l-16 0M44 50l-8-12"/>' +
      '<path d="M200 70l14-8M204 92l16 0M196 50l8-12"/></g>' +
      '<g fill="#2256d8">' +
      '<circle cx="70" cy="78" r="20"/>' +
      '<circle cx="170" cy="78" r="20"/>' +
      '<ellipse cx="120" cy="82" rx="46" ry="44"/></g>' +
      '<circle cx="70" cy="78" r="10" fill="#9db8f5"/>' +
      '<circle cx="170" cy="78" r="10" fill="#9db8f5"/>' +
      '<path d="M92 72c0-14 13-20 28-20s28 6 28 20c0 8-6 12-6 18 0 14-10 24-22 24s-22-10-22-24c0-6-6-10-6-18z" fill="#cfe0ff"/>' +
      '<circle cx="107" cy="74" r="10" fill="#fff"/>' +
      '<circle cx="133" cy="74" r="10" fill="#fff"/>' +
      '<circle cx="110" cy="77" r="4.5" fill="#14204a"/>' +
      '<circle cx="129" cy="71" r="4.5" fill="#14204a"/>' +
      '<path d="M95 58l18 8M145 58l-18 8" stroke="#14204a" stroke-width="4" stroke-linecap="round"/>' +
      '<ellipse cx="120" cy="98" rx="14" ry="10" fill="#14204a"/>' +
      '<path d="M110 95h20" stroke="#fff" stroke-width="4" stroke-linecap="round"/>' +
      '<path d="M66 118c-6 6-6 22 6 28M174 118c6 6 6 22-6 28" stroke="#2256d8" stroke-width="14" stroke-linecap="round" fill="none"/>' +
      '<circle cx="76" cy="146" r="12" fill="#2256d8"/>' +
      '<circle cx="164" cy="146" r="12" fill="#2256d8"/>' +
      '<rect x="66" y="150" width="108" height="10" rx="3" fill="#14204a"/>' +
      '<rect x="90" y="112" width="60" height="40" rx="5" fill="#14204a"/>' +
      '<circle cx="120" cy="132" r="7" fill="#2256d8"/>' +
      '<path d="M116 132h8M120 128v8" stroke="#fff" stroke-width="2" stroke-linecap="round"/>' +
      '<path d="M58 160h124" stroke="#14204a" stroke-width="6" stroke-linecap="round"/>' +
      '<g fill="#2256d8">' +
      '<path d="M58 138l-10-4 4 10z"/>' +
      '<path d="M182 138l10-4-4 10z"/></g></svg></div>',
    offline: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M3 9a13 13 0 0 1 18 0M6 12.500a9 9 0 0 1 12 0M9 16a5 5 0 0 1 6 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
      '<circle cx="12" cy="19" r="1.300" fill="currentColor"/></svg>',
    recheck: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M7 3h10M7 21h10M8 3v4l4 5-4 5v4M16 3v4l-4 5 4 5v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    support: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M12 20s-7-4.4-7-9.6A3.9 3.9 0 0 1 12 8a3.9 3.9 0 0 1 7 2.400C19 15.600 12 20 12 20Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
    download: '<figure class="setup-example">' +
      '<div class="shot">' +
      '<div class="shot-top"><b></b><b></b><b></b>' +
      '<span>claude.com/download</span></div>' +
      '<div class="shot-body" role="img" aria-label="Claude download page with the Windows Download button highlighted">' +
      '<span class="mk">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<g stroke="#d97757" stroke-width="2.3" stroke-linecap="round">' +
      '<path d="M12 3.2v17.6" transform="rotate(0 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(30 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(60 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(90 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(120 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(150 12 12)"/></g></svg></span><p class="shot-h">Desktop</p>' +
      '<div class="shot-f">Windows</div>' +
      '<span class="press">Download</span></div></div>' +
      '<figcaption>Find Windows and choose Download. Open the file, then return to Setup.</figcaption></figure>',
    phone: '<figure class="setup-example">' +
      '<div class="shot">' +
      '<div class="shot-top"><b></b><b></b><b></b>' +
      '<span>claude.ai › Connectors</span></div>' +
      '<div class="shot-body" role="img" aria-label="Claude connectors page with Add custom connector highlighted">' +
      '<span class="mk">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<g stroke="#d97757" stroke-width="2.3" stroke-linecap="round">' +
      '<path d="M12 3.2v17.6" transform="rotate(0 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(30 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(60 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(90 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(120 12 12)"/>' +
      '<path d="M12 3.2v17.6" transform="rotate(150 12 12)"/></g></svg></span><p class="shot-h">Connectors</p>' +
      '<div class="shot-f">Name · Financial Brain</div>' +
      '<div class="shot-f">https://…workers.dev/mcp</div>' +
      '<span class="press">Add custom connector</span></div></div>' +
      '<figcaption>Choose Add custom connector, then paste the address. Sign in with your passkey.</figcaption></figure>',
    signup: '<figure class="bpic">' +
      '<svg viewBox="0 0 560 270" role="img" aria-hidden="true">' +
      '<rect width="560" height="270" fill="#f6f8fc"/>' +
      '<rect width="560" height="34" fill="#e9eef6"/>' +
      '<circle cx="16" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="31" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="46" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<rect x="66" y="8" width="420" height="18" rx="9" fill="#fff"/>' +
      '<text x="78" y="21" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">dashboard.plaid.com/signup</text>' +
      '<g transform="translate(26 50) scale(.9)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="58" y="68" font-family="-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="700" fill="#111">PLAID</text>' +
      '   ' +
      '<text x="280" y="104" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="17" font-weight="650" fill="#17213b">How will you use Plaid?</text>' +
      '   ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif" font-size="12">' +
      '   ' +
      '<rect x="38" y="126" width="150" height="112" rx="12" fill="#fff" stroke="#dbe4f0"/>' +
      '<text x="113" y="172" text-anchor="middle" font-weight="650" fill="#17213b">Business</text>' +
      '<text x="113" y="192" text-anchor="middle" fill="#667085" font-size="10.5">For my company</text>' +
      '   ' +
      '<rect x="205" y="126" width="150" height="112" rx="12" fill="#fff" stroke="#2256d8" stroke-width="2"/>' +
      '<text x="280" y="172" text-anchor="middle" font-weight="650" fill="#17213b">Personal use</text>' +
      '<text x="280" y="192" text-anchor="middle" fill="#667085" font-size="10.5">Build something for fun</text>' +
      '   ' +
      '<rect x="372" y="126" width="150" height="112" rx="12" fill="#fff" stroke="#dbe4f0"/>' +
      '<text x="447" y="172" text-anchor="middle" font-weight="650" fill="#17213b">App user</text>' +
      '<text x="447" y="192" text-anchor="middle" fill="#667085" font-size="10.5">I use an app with Plaid</text></g>' +
      '   ' +
      '<rect class="ring" x="199" y="120" width="162" height="124" rx="16"/>' +
      '<circle class="num" cx="205" cy="126" r="11"/>' +
      '<text class="numt" x="205" y="130" text-anchor="middle">1</text></svg>' +
      '<figcaption>Example · Use your own name and email. Choose the account type that fits your use.</figcaption></figure>',
    trial: '<figure class="bpic">' +
      '<svg viewBox="0 0 560 262" role="img" aria-hidden="true">' +
      '<rect width="560" height="262" fill="#f6f8fc"/>' +
      '<rect width="560" height="34" fill="#e9eef6"/>' +
      '<circle cx="16" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="31" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="46" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<rect x="66" y="8" width="420" height="18" rx="9" fill="#fff"/>' +
      '<text x="78" y="21" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">dashboard.plaid.com/trial-plan</text>' +
      '<g transform="translate(26 50) scale(.9)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="58" y="68" font-family="-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="700" fill="#111">PLAID</text>' +
      '   ' +
      '<rect x="110" y="92" width="340" height="150" rx="12" fill="#fff" stroke="#dbe4f0"/>' +
      '   ' +
      '<text x="280" y="124" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="16" font-weight="650" fill="#17213b">Trial plan</text>' +
      '   ' +
      '<text x="280" y="146" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="11" fill="#667085">Check eligibility and terms</text>' +
      '   ' +
      '<rect x="200" y="182" width="160" height="36" rx="8" fill="#111"/>' +
      '<text x="280" y="204" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="12" font-weight="650" fill="#fff">Apply</text>' +
      '   ' +
      '<rect class="ring" x="194" y="176" width="172" height="48" rx="12"/>' +
      '<circle class="num" cx="198" cy="180" r="11"/>' +
      '<text class="numt" x="198" y="184" text-anchor="middle">1</text></svg>' +
      '<figcaption>Example · Plaid decides which plans are available to you. Check the terms before applying.</figcaption></figure>',
    usecase: '<figure class="bpic">' +
      '<svg viewBox="0 0 560 262" role="img" aria-hidden="true">' +
      '<rect width="560" height="262" fill="#f6f8fc"/>' +
      '<rect width="560" height="34" fill="#e9eef6"/>' +
      '<circle cx="16" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="31" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="46" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<rect x="66" y="8" width="420" height="18" rx="9" fill="#fff"/>' +
      '<text x="78" y="21" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">dashboard.plaid.com/link/data-transparency-v5</text>' +
      '<g transform="translate(26 50) scale(.9)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="58" y="68" font-family="-apple-system,Segoe UI,sans-serif" font-size="13" font-weight="700" fill="#111">PLAID</text>' +
      '   ' +
      '<text x="110" y="100" font-family="-apple-system,Segoe UI,sans-serif" font-size="15" font-weight="650" fill="#17213b">Why are you linking accounts?</text>' +
      '   ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif" font-size="11.5" fill="#17213b">' +
      '<rect x="110" y="114" width="340" height="34" rx="8" fill="#fff" stroke="#2256d8" stroke-width="1.5"/>' +
      '<rect x="122" y="124" width="14" height="14" rx="3" fill="#111"/>' +
      '<text x="146" y="135">Track and manage your finances</text>' +
      '   ' +
      '<rect x="110" y="154" width="340" height="34" rx="8" fill="#fff" stroke="#dbe4f0"/>' +
      '<rect x="122" y="164" width="14" height="14" rx="3" fill="#fff" stroke="#c8d2e2"/>' +
      '<text x="146" y="175" fill="#667085">Another reason</text></g>' +
      '   ' +
      '<rect x="338" y="206" width="112" height="34" rx="8" fill="#111"/>' +
      '<text x="394" y="227" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="12" font-weight="650" fill="#fff">Publish</text>' +
      '   ' +
      '<rect class="ring" x="104" y="108" width="352" height="46" rx="11"/>' +
      '<circle class="num" cx="108" cy="112" r="11"/>' +
      '<text class="numt" x="108" y="116" text-anchor="middle">1</text>' +
      '<rect class="ring" x="332" y="200" width="124" height="46" rx="12"/>' +
      '<circle class="num" cx="336" cy="204" r="11"/>' +
      '<text class="numt" x="336" y="208" text-anchor="middle">2</text></svg>' +
      '<figcaption>Example · Choose the reason that describes your use. Review your choice before publishing.</figcaption></figure>',
    keys: '<figure class="bpic">' +
      '<svg viewBox="0 0 560 228" role="img" aria-hidden="true">' +
      '<rect width="560" height="300" fill="#f6f8fc"/>' +
      '<rect width="560" height="34" fill="#e9eef6"/>' +
      '<circle cx="16" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="31" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="46" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<rect x="66" y="8" width="420" height="18" rx="9" fill="#fff"/>' +
      '<text x="78" y="21" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">dashboard.plaid.com/developers/keys</text>' +
      '<rect x="0" y="34" width="108" height="286" fill="#fff"/>' +
      '<g transform="translate(14 46) scale(.75)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="38" y="61" font-family="-apple-system,Segoe UI,sans-serif" font-size="11" font-weight="700" fill="#111">PLAID</text>' +
      '   ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">' +
      '<text x="16" y="96">Overview</text>' +
      '<text x="16" y="118">Activity</text>' +
      '<text x="16" y="140" font-weight="700" fill="#17213b">Build</text>' +
      '<text x="26" y="160" font-weight="700" fill="#2256d8">Keys</text>' +
      '<text x="26" y="180">API</text>' +
      '<text x="26" y="200">Webhooks</text></g>' +
      '   ' +
      '<text x="128" y="64" font-family="-apple-system,Segoe UI,sans-serif" font-size="16" font-weight="650" fill="#17213b">Keys</text>' +
      '   ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif">' +
      '   ' +
      '<rect x="128" y="78" width="410" height="62" rx="10" fill="#fff" stroke="#dbe4f0"/>' +
      '<text x="142" y="98" font-size="10.5" font-weight="650" fill="#17213b">client_id</text>' +
      '   ' +
      '<rect x="142" y="106" width="382" height="26" rx="6" fill="#f6f8fc" stroke="#dbe4f0"/>' +
      '<text x="152" y="125" font-family="-apple-system,Segoe UI,sans-serif" font-size="15" fill="#667085" letter-spacing="2">••••••••••••••••</text>' +
      '<g transform="translate(500 111)" fill="none" stroke="#17213b" stroke-width="1.4">' +
      '<rect x="4" y="4" width="9" height="10" rx="2"/>' +
      '<path d="M2 11V3a2 2 0 0 1 2-2h6"/></g>' +
      '   ' +
      '<rect x="128" y="150" width="410" height="62" rx="10" fill="#fff" stroke="#dbe4f0"/>' +
      '<text x="142" y="170" font-size="10.5" font-weight="650" fill="#17213b">Production</text>' +
      '<text x="206" y="170" font-size="10" fill="#667085">secret</text>' +
      '   ' +
      '<rect x="142" y="178" width="382" height="26" rx="6" fill="#f6f8fc" stroke="#dbe4f0"/>' +
      '<text x="152" y="197" font-family="-apple-system,Segoe UI,sans-serif" font-size="15" fill="#667085" letter-spacing="2">••••••••••••••••</text>' +
      '<g transform="translate(500 183)" fill="none" stroke="#17213b" stroke-width="1.4">' +
      '<rect x="4" y="4" width="9" height="10" rx="2"/>' +
      '<path d="M2 11V3a2 2 0 0 1 2-2h6"/></g></g>' +
      '   ' +
      '<rect class="ring" x="492" y="104" width="30" height="30" rx="8"/>' +
      '<circle class="num" cx="488" cy="102" r="11"/>' +
      '<text class="numt" x="488" y="106" text-anchor="middle">1</text>' +
      '   ' +
      '<rect class="ring" x="492" y="176" width="30" height="30" rx="8"/>' +
      '<circle class="num" cx="488" cy="174" r="11"/>' +
      '<text class="numt" x="488" y="178" text-anchor="middle">2</text></svg>' +
      '<figcaption>Example · Copy the Client ID and the matching Secret from your Plaid account.</figcaption></figure>',
    link: '<figure class="bpic">' +
      '<svg viewBox="0 0 560 310" role="img" class="loop" aria-hidden="true">' +
      '<rect width="560" height="310" fill="#f6f8fc"/>' +
      '<rect width="560" height="34" fill="#e9eef6"/>' +
      '<circle cx="16" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="31" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<circle cx="46" cy="17" r="4.5" fill="#c8d2e2"/>' +
      '<rect x="66" y="8" width="420" height="18" rx="9" fill="#fff"/>' +
      '<text x="78" y="21" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#667085">your-brain.example/app/connect/bank</text>' +
      '<rect x="0" y="34" width="560" height="276" fill="#dfe3ea"/>' +
      '   ' +
      '<g class="f f1">' +
      '<rect x="170" y="44" width="220" height="250" rx="14" fill="#fff" stroke="#dbe4f0"/>' +
      '<g transform="translate(262 56) scale(.62)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="284" y="69" font-family="-apple-system,Segoe UI,sans-serif" font-size="9.5" font-weight="700" fill="#111">PLAID</text>' +
      '<path d="M170 82h220" stroke="#eef1f6"/>' +
      '<text x="186" y="112" font-family="-apple-system,Segoe UI,sans-serif" font-size="14" font-weight="650" fill="#17213b">Verify your phone number</text>' +
      '<text x="186" y="131" font-family="-apple-system,Segoe UI,sans-serif" font-size="10" fill="#667085">Enter the code we sent you.</text>' +
      '<rect x="186" y="146" width="188" height="34" rx="7" fill="#fff" stroke="#c8d2e2"/>' +
      '<text x="198" y="167" font-family="-apple-system,Segoe UI,sans-serif" font-size="11" fill="#98a2b3">Code</text>' +
      '<rect x="186" y="192" width="188" height="34" rx="17" fill="#111"/>' +
      '<text x="280" y="213" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="11.5" font-weight="650" fill="#fff">Continue</text>' +
      '<rect class="ring" x="180" y="140" width="200" height="46" rx="11"/>' +
      '<circle class="num" cx="184" cy="144" r="11"/>' +
      '<text class="numt" x="184" y="148" text-anchor="middle">1</text></g>' +
      '   ' +
      '<g class="f f2">' +
      '<rect x="170" y="44" width="220" height="250" rx="14" fill="#fff" stroke="#dbe4f0"/>' +
      '<g transform="translate(262 56) scale(.62)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="284" y="69" font-family="-apple-system,Segoe UI,sans-serif" font-size="9.5" font-weight="700" fill="#111">PLAID</text>' +
      '<path d="M170 82h220" stroke="#eef1f6"/>' +
      '<text x="186" y="110" font-family="-apple-system,Segoe UI,sans-serif" font-size="14" font-weight="650" fill="#17213b">Select your bank</text>' +
      '<rect x="186" y="122" width="188" height="28" rx="7" fill="#f6f8fc" stroke="#dbe4f0"/>' +
      '<text x="198" y="140" font-family="-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#98a2b3">Search</text>' +
      '     ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif" font-size="11" fill="#17213b">' +
      '<rect x="186" y="160" width="188" height="34" rx="7" fill="#fff" stroke="#dbe4f0"/>' +
      '<circle cx="204" cy="177" r="9" fill="#e6ecf5"/>' +
      '<text x="222" y="181">Your bank</text>' +
      '<rect x="186" y="200" width="188" height="34" rx="7" fill="#fff" stroke="#dbe4f0"/>' +
      '<circle cx="204" cy="217" r="9" fill="#e6ecf5"/>' +
      '<text x="222" y="221">Another bank</text>' +
      '<rect x="186" y="240" width="188" height="34" rx="7" fill="#fff" stroke="#dbe4f0"/>' +
      '<circle cx="204" cy="257" r="9" fill="#e6ecf5"/>' +
      '<text x="222" y="261">Another bank</text></g>' +
      '<rect class="ring" x="180" y="154" width="200" height="46" rx="11"/>' +
      '<circle class="num" cx="184" cy="158" r="11"/>' +
      '<text class="numt" x="184" y="162" text-anchor="middle">2</text></g>' +
      '   ' +
      '<g class="f f3">' +
      '<rect x="170" y="44" width="220" height="250" rx="14" fill="#fff" stroke="#dbe4f0"/>' +
      '<g transform="translate(262 56) scale(.62)">' +
      '<svg class="mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">' +
      '<g fill="#111">' +
      '<rect x="2" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="2" width="6" height="6" rx="1.6" transform="rotate(45 13 5)"/>' +
      '<rect x="18" y="2" width="6" height="6" rx="1.6"/>' +
      '<rect x="2" y="10" width="6" height="6" rx="1.6" transform="rotate(45 5 13)"/>' +
      '<rect x="10" y="10" width="6" height="6" rx="1.6"/>' +
      '<rect x="18" y="10" width="6" height="6" rx="1.6" transform="rotate(45 21 13)"/>' +
      '<rect x="2" y="18" width="6" height="6" rx="1.6"/>' +
      '<rect x="10" y="18" width="6" height="6" rx="1.6" transform="rotate(45 13 21)"/>' +
      '<rect x="18" y="18" width="6" height="6" rx="1.6"/></g></svg></g>' +
      '<text x="284" y="69" font-family="-apple-system,Segoe UI,sans-serif" font-size="9.5" font-weight="700" fill="#111">PLAID</text>' +
      '<path d="M170 82h220" stroke="#eef1f6"/>' +
      '<text x="186" y="110" font-family="-apple-system,Segoe UI,sans-serif" font-size="14" font-weight="650" fill="#17213b">Select accounts</text>' +
      '     ' +
      '<g font-family="-apple-system,Segoe UI,sans-serif" font-size="11" fill="#17213b">' +
      '<rect x="186" y="124" width="188" height="34" rx="7" fill="#fff" stroke="#dbe4f0"/>' +
      '<rect x="198" y="134" width="14" height="14" rx="3" fill="#111"/>' +
      '<text x="222" y="145">Checking ••1234</text>' +
      '<rect x="186" y="164" width="188" height="34" rx="7" fill="#fff" stroke="#dbe4f0"/>' +
      '<rect x="198" y="174" width="14" height="14" rx="3" fill="#111"/>' +
      '<text x="222" y="185">Savings ••5678</text></g>' +
      '     ' +
      '<rect x="186" y="240" width="188" height="34" rx="17" fill="#111"/>' +
      '<text x="280" y="261" text-anchor="middle" font-family="-apple-system,Segoe UI,sans-serif" font-size="11.5" font-weight="650" fill="#fff">Continue</text>' +
      '<rect class="ring" x="180" y="234" width="200" height="46" rx="20"/>' +
      '<circle class="num" cx="184" cy="238" r="11"/>' +
      '<text class="numt" x="184" y="242" text-anchor="middle">3</text></g></svg>' +
      '<figcaption>Example · Choose your bank, sign in and select the accounts you want to share.</figcaption></figure>',
  });

  function savedFolderCards(state, prompt = false) {
    const disabled = !!state.folderRequest;
    const local = button(prompt ? 'Choose a local folder' : 'Choose folder', prompt ? 'select' : 'pick-folder',
      prompt && !promptFolder(state) ? 'primary folder-card' : 'secondary folder-card', prompt ? 'submit' : 'button', disabled);
    const cards = state.folderServices.map(service => {
      const [name, logo] = folders[service];
      return `<button type="button" class="secondary folder-card" data-action="pick-folder-${service}"${disabled ? ' disabled' : ''}>
        <svg class="folder-logo" aria-hidden="true" focusable="false" viewBox="0 0 24 24">${logo}</svg>
        <span>Use my ${name} folder</span></button>`;
    }).join('');
    const hint = state.folderServices.includes('google-drive') ?
      '<p class="detail">Connect Google Drive for ongoing updates later in Setup</p>' : '';
    if (prompt) return `<div class="folder-cards">${local}${cards}</div>${hint}`;
    const options = cards ? `<details class="sync-folder-options"><summary>Use a synced folder</summary>
      <div class="folder-cards">${cards}</div>${hint}</details>` : '';
    return `<div class="folder-picker-row"><div class="folder-cards">${local}</div>${options}</div>`;
  }

  function folderCards(state, prompt = false) {
    if (prompt) return savedFolderCards(state, true);
    const folder = '<path fill="#f5b942" d="M2 5h8l2 2h10v13H2z"/><path fill="#ffda75" d="M2 9h20v11H2z"/>';
    const chosen = !prompt && draftFor(state).folderSelection.mode === 'selected' && state.selectedFolder;
    const cards = ['local',...state.folderServices].map(service => {
      const local = service==='local';

      const [label, icon] = local ? ['This PC',folder] : folders[service];
      const action = local ? (prompt?'select':'pick-folder') : 'pick-folder-'+service;
      const active = prompt ? state.selectedFolder?.service === service : chosen && (chosen.service ?? 'local') === service;
      const name = local && !prompt ? 'Choose another folder…' : label;
      const hint = !prompt && active ? chosen.label : local ? 'Browse this PC' : 'Synced on this PC';
      return '<button class="secondary folder-card'+(local && !prompt ? ' browse' : '')+'" type="'+(prompt && local?'submit':'button')+
        '" data-action="'+action+'" aria-pressed="'+!!active+'"'+(state.folderRequest?' disabled':'')+
        '><svg class="folder-logo" aria-hidden="true" viewBox="0 0 24 24">'+icon+'</svg><strong>'+name+'</strong><small>'+escape(hint)+'</small></button>';
    });
    const shortcuts = ['Documents','Desktop','Downloads'].map((name,index) =>
      '<button type="button" class="secondary folder-card" data-action="location-'+name+'" aria-pressed="'+(!chosen && (state.collection?.shortcut ?? 'Documents') === name)+'"'+(state.folderRequest?' disabled':'')+'>'+
      [illustrations.folder,illustrations.desktop,illustrations.downloads][index]+'<strong>'+name+'</strong><small>On this PC</small></button>');
    return '<div class="folder-cards locations" role="group" aria-label="This PC">'+(prompt ? cards.join('') : shortcuts.join('')+cards.slice(1).join('')+cards[0])+'</div>'+
      ((prompt || chosen) && state.selectedFolder?.service && state.selectedFolder.service!=='local' ? text('Keep these files available offline on this PC.','detail offline-note') : '');
  }

  const details = (heading, content) => content ? `<details class="disclosure"><summary>${escape(heading)}</summary>${content}</details>` : '';
  const text = (value, className = '') => `<p${className ? ` class="${className}"` : ''}>${escape(value)}</p>`;
  const list = values => `<ul>${values.map(value => `<li>${escape(value)}</li>`).join('')}</ul>`;
  const facts = (entries, className = '') => `<dl class="facts${className ? ` ${className}` : ''}">${entries.map(([key, value]) =>
    `<div><dt>${escape(key)}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl>`;
  const input = (field, title, value = '', attrs = '') =>
    `<label class="field" for="${field}">${escape(title)}</label><input id="${field}" name="${field}" value="${escape(value)}" ${attrs}>`;
  const option = (field, value, title, selected = false) =>
    `<label class="option"><input type="radio" name="${field}" value="${escape(value)}"${selected ? ' checked' : ''}>${escape(title)}</label>`;
  const group = (legend, content) => `<fieldset><legend>${escape(legend)}</legend>${content}</fieldset>`;
  const trustLine = 'Read-only: your bank, Gmail, Outlook, calendars, Google Drive, OneDrive, SharePoint, Slack, HubSpot and QuickBooks. Your system can never move money or change your email or files.';
  const lockIcon = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="3.5" y="7" width="9" height="7" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  // Every browser hand-off is the same three lines: we open it, you click one thing, Setup carries on.
  const guides = Object.freeze({
    claude: ['We open Claude in your browser.', 'Sign in the way you normally do. If the page says Claude Code, that is expected. Click Authorize if asked.',
      'Come back here. Setup continues on its own.'],
    cloudflare: ['We open Cloudflare in your browser.', 'Sign in, then click Authorize on the access page.', 'Come back here. Setup continues on its own.'],
    plan: ['We open your Cloudflare plan page in your browser.', 'Check that Workers Paid says Current plan. If it does not, click Upgrade.',
      'Come back here and choose what it showed.'],
    google: ['We open Google in your browser.', 'Pick your work account, tick every box, then click Continue. If Google shows a warning, click Advanced, then the Financial Brain link.',
      'Come back here. Setup continues on its own.'],
    passkey: ['We open your Brain’s sign-in page in your browser.', 'Click Create my passkey, then confirm with your PIN, face or fingerprint.',
      'Come back here. Setup continues on its own.'],
    model: ['We open the Claude key page in your browser.', 'Click Create key, give it any name, then click Copy.', 'Come back here. Setup finds the copied key.']
  });
  const sharingLine = 'If you are sharing your screen, type passwords privately. Everything else is fine to share.';
  const guideNotes = Object.freeze({ claude: 'Your password stays with Claude.', cloudflare: 'Your password stays with Cloudflare.',
    google: trustLine, passkey: 'Your PIN never leaves this PC.' });
  function guideGroup(key) {
    if (['claude', 'claude-open', 'claude-wait', 'claude-closed', 'claude-timeout', 'claude-failed', 'claude.checkup', 'claude-browser'].includes(key)) return 'claude';
    if (['cloudflare', 'cloudflare-open', 'cloudflare-wait', 'cloudflare.adopt', 'cloudflare.refresh'].includes(key)) return 'cloudflare';
    if (['plan-open', 'plan-wait'].includes(key)) return 'plan';
    if (['google', 'google-open', 'google-wait', 'google.choice'].includes(key)) return 'google';
    if (['passkey', 'passkey.choice', 'passkey.start', 'passkey-wait'].includes(key)) return 'passkey';
    if (key === 'model-open') return 'model';
    return null;
  }
  function guideCard(key, pictures, waiting = false, sharing = '') {
    const group = guideGroup(key);
    if (!group) return '';
    const at = waiting ? 1 : 0;
    const steps = guides[group].map((line, index) =>
      `<li class="${index < at ? 'done' : index === at ? 'now' : 'next'}"${index === at ? ' aria-current="step"' : ''}>` +
      `<b aria-hidden="true">${index < at ? checkMark : index + 1}</b><span>${escape(line)}</span></li>`).join('');
    const first = key === 'claude-open' ? 'claude-authorize' : '';
    const peek = global.SetupPopupLoops?.markup(key, first ? [first, ...(pictures ?? [])] : pictures) ?? '';
    return `<section class="guide-card${peek ? ' has-peek' : ''}" aria-label="What to do in your browser"><div class="guide-main">` +
      `<h2 class="guide-title">${waiting ? 'Finish in your browser' : 'How this works'}</h2><ol class="guide-steps">${steps}</ol>` +
      (guideNotes[group] ? `<p class="guide-note">${lockIcon}<span>${escape(guideNotes[group])}</span></p>` : '') +
      (sharing ? `<p class="guide-share detail">${escape(sharing)}</p>` : '') + '</div>' +
      (peek ? `<div class="handoff-visual">${peek}</div>` : '') + '</section>';
  }

  // One presentation for provider operations and direct browser links. Launching is
  // never proof of sign-in; only the existing operation result may show Done.
  const browserKinds = Object.freeze({
    passkey: ["your Brain's sign-in page", 'Create your passkey, then test signing in.'],
    google: ['Google sign-in', 'Choose your account and approve the requested access.'],
    claude: ['Claude sign-in', 'Sign in and choose Authorize if asked.'],
    cloudflare: ['Cloudflare sign-in', 'Sign in and choose Authorize.'],
    plan: ['your Cloudflare plan page', 'Check that Workers Paid is your current plan.'],
    model: ['Anthropic', 'Create a key, give it any name and copy it.'],
    brain: ['your Brain', 'Sign in with your passkey.'],
    bank: ['your bank connection page', 'Choose your bank and follow its sign-in steps.'],
    billing: ['Anthropic billing', 'Check your credits or add credit to your account.'],
    pricing: ['Anthropic pricing', 'Review the current API prices.'],
    spend: ['Anthropic spending limits', 'Set the monthly limit you want.'],
    dashboard: ['Cloudflare', 'Sign in to your Cloudflare account.'],
    remote: ['Claude settings', 'Open Plugins, then Connectors and add your Brain.']
  });
  function browserStep(state) {
    if (state.fault) return null;
    if (state.browserStep) return state.browserStep;
    const op = state.operation;
    if (!op || op.mode !== 'browser' || op.view === 'finish') return null;
    if (op.view === 'claude' && (state.claudeAttempt ? state.claudeAttempt.step !== 'browser' : !state.openRequested)) return null;
    return { kind: op.view, startedAt: state.browserLaunch?.startedAt ?? state.stageTick, operation: true };
  }
  const browserHandoff = state => !!browserStep(state);
  function browserFallback(state) {
    const step = browserStep(state);
    return !!step && (state.browserLaunch?.status === 'failed' || step.failed ||
      state.now !== null && step.startedAt !== null && state.now - step.startedAt >= 10000);
  }
  function providerStatus(state) {
    const step = browserStep(state);
    return step ? 'Opening ' + (browserKinds[step.kind]?.[0] || 'the page') + ' in your browser...' :
      state.operation ? 'Waiting for you to finish in your browser.' : '';
  }
  function providerWait(state) {
    const step = browserStep(state);
    if (!step) return '';
    const op = state.operation, fallback = browserFallback(state);
    const native = !state.browserStep && !!op && op.mode === 'browser' && op.view !== 'finish';
    // Cloudflare's Wrangler-owned launch supplies no URI to Setup. Do not enable
    // a Copy link control that cannot copy a sign-in URL.
    const available = native ? !!state.browserLaunch : !!state.browserStep?.copyKind;
    const opening = native && (!state.browserLaunch || state.browserLaunch.status === 'opening');
    const controls = native ? button('Open browser again', 'reopen', 'secondary', 'button', opening) +
      button('Copy link', 'copy-link', 'quiet', 'button', !available) + button('Cancel this step', 'cancel', 'quiet') :
      (available ? button('Copy link', 'browser-copy', 'secondary', 'button') : '') +
      button(step.kind === 'model' ? 'I have my key' : 'Back to Setup', 'browser-return', 'quiet', 'button');
    return '<section class="provider-wait" aria-label="Browser opening status">' +
      (fallback ? '<h2>Still opening...</h2><p>If nothing appears, <strong>Open it yourself</strong>.</p>' +
        (!available ? '<p>The sign-in link is not available to Setup yet. Keep Setup open and check your browser. If nothing appears, use Get help or cancel this step and try again.</p>' :
          '<p>Copy the link and paste it into your browser on this computer. Keep Setup open.</p>') : '') +
      '<div class="actions">' + controls + '</div>' +
      (step.copied === true ? '<p role="status">Link copied. Paste it into your browser on this computer.</p>' : step.copied === false ? '<p role="status">Setup could not copy the link. Go back and try Copy again.</p>' : '') + '</section>';
  }
  function browserWaitPage(state) {
    const step = browserStep(state), info = browserKinds[step.kind] || ['the page', 'Finish the step on that page.'];
    return '<div class="browser-wait-page">' + screenFrame('<div class="screen-top"><p class="actor">Opening your browser</p></div>' +
      '<span class="recovery-spinner browser-spinner" aria-hidden="true"></span>' +
      '<h1 id="screen-title" tabindex="-1">' + escape(providerStatus(state)) + '</h1>' +
      '<p id="screen-instruction" class="essential">This can take up to 30 seconds the first time.</p>' +
      '<p class="browser-next">When the page opens, ' + escape(info[1].charAt(0).toLowerCase() + info[1].slice(1)) + ' Then come back here.</p>' +
      '<p id="provider-live" role="status" aria-live="polite" class="sr-only">'+escape(providerStatus(state))+'</p>' +
      (step.kind === 'plan' && state.account ? text('Check that the browser shows this same account, '+state.account.label+', and its Workers Paid plan.','form-support') : '') +
      (state.error ? text(errorCopy[state.error] || 'Setup could not open your browser. Copy the link or go back and try again.','error') : '') +
      providerWait(state) + (state.operation?.view === 'claude' && claudeAction(state) ? '<div class="actions">'+button(claudeAction(state) === 'closed' ? 'I closed the browser' : 'Try again', 'claude-'+claudeAction(state), 'quiet', 'button', state.claudeActionSent)+'</div>' : '') + '<p id="form-error" class="error" role="alert" hidden></p>' +
      '<p id="submission-status" class="detail" role="status">'+escape(submissionStatus(state))+'</p>', '') + '</div>';
  }

  function reduce(state = initial(), message) {
    if (message?.type === 'trust-status' || message?.type === 'setup-signature') {
      if (!state.boot || message.run !== state.boot.run || state.fault) return state;
      if (message.type === 'trust-status') {
        const trustRows = exact(message,'type','run','document') && trustDocument(message.document);
        return trustRows ? {...state, trustRows, outbox:null} : state;
      }
      return exact(message,'type','run','status') && ['valid','unsigned','unverified'].includes(message.status) ?
        {...state, setupSignature:message.status, outbox:null} : state;
    }
    if (message?.type==='owner-page' && !state.sent && !state.fault && !state.operation)
      return {...state,error:null,outbox:null,
        ...Object.fromEntries(Object.entries(message.fields ?? {}).filter(([key]) =>
          ['ownerPage','intent','collection'].includes(key)))};
    if (message?.type==='start-owner' && state.pending?.key==='setup.welcome' && !state.sent)
      return {...submit(state,submission(state.pending,'approve',true)),ownerPage:null,intent:message.intent,generatedSlug:message.slug};
    // Change requests a normal edit. Wait for the broker to consume it and
    // issue a fresh revision before accepting any replacement values.
    if (message?.type==='review-edit' && state.pending?.key==='choices.review' && !state.sent && !state.fault &&
        !state.collisionApproval && Number.isInteger(message.step) && decisions[message.step])
      return {...submit(state,submission(state.pending,'edit',null)),editStep:message.step};
    if (message?.type==='choice-error') return {...state,error:message.error,outbox:null};
    // Direct-link waits do not change approval/credential state or fabricate a result.
    if (message?.type === 'help-browser') {
      if (!fields(message,{type:oneOf('help-browser'),run:id,linkId:id,kind:oneOf('billing','pricing','spend','dashboard','model'),status:oneOf('opening','dispatched','failed')}) ||
          message.run !== state.boot?.run || state.fault) return state;
      if (message.status !== 'opening' && state.browserStep?.linkId !== message.linkId) return state;
      return {...state,outbox:null,browserStep:message.status === 'opening' ? {kind:message.kind,copyKind:'help',linkId:message.linkId,startedAt:state.now} :
        {...state.browserStep,failed:message.status === 'failed'}};
    }
    if (message?.type === 'help-browser-copy') {
      return fields(message,{type:oneOf('help-browser-copy'),linkId:id}) && state.browserStep?.copyKind === 'help' && message.linkId === state.browserStep.linkId ?
        {...state,outbox:message} : {...state,outbox:null};
    }
    if (message?.type === 'help-browser-copy-result') {
      return fields(message,{type:oneOf('help-browser-copy-result'),linkId:id,outcome:oneOf('done','failed')}) && state.browserStep?.copyKind === 'help' && message.linkId === state.browserStep.linkId ?
        {...state,outbox:null,browserStep:{...state.browserStep,copied:message.outcome === 'done'}} : state;
    }
    if (message?.type === 'external-browser') {
      if (state.fault || state.help?.open || state.pending?.key !== 'model.choice' || message.kind !== 'model') return state;
      if (state.browserStep?.kind === 'model') return {...state,outbox:null};
      return {...state, browserStep:{kind:'model', copyKind:'model', startedAt:state.now}, outbox:{type:'setup-browser-open',kind:'model',request:state.pending.request}};
    }
    if (message?.type === 'browser-return') return {...state, browserStep:null, outbox:null};
    if (message?.type === 'setup-browser-copy') {
      const step=browserStep(state);
      if (!step?.copyKind || message.kind !== step.copyKind || message.operation !== (state.proof?.operation ?? null) ||
          message.request !== (state.pending?.request ?? null)) return {...state,outbox:null};
      return {...state,outbox:message};
    }
    if (message?.type === 'setup-browser-result' || message?.type === 'setup-browser-copy-result') {
      const step=state.browserStep;
      if (!fields(message,{type:oneOf('setup-browser-result','setup-browser-copy-result'),kind:oneOf('model','bank','brain','remote','plan'),
          request:nullable(id),operation:nullable(id),outcome:oneOf('done','failed')}) || !step?.copyKind || step.copyKind !== message.kind ||
          message.request !== (state.pending?.request ?? null) || message.operation !== (state.proof?.operation ?? null)) return state;
      return {...state,outbox:null,browserStep:{...step,...(message.type === 'setup-browser-result' ? {failed:message.outcome === 'failed'} : {copied:message.outcome === 'done'})}};
    }
    if (message?.type === 'bank-browser-opening') {
      return fields(message,{type:oneOf('bank-browser-opening'),operation:id}) &&
        state.bank?.stage === 'saved' && state.bankRequested === message.operation && state.proof?.operation === message.operation ?
        {...state,outbox:null,browserStep:{kind:'bank',copyKind:'bank',startedAt:state.now}} : state;
    }
    if (message?.type === 'local-clients') {
      return fields(message,{type:oneOf('local-clients'),run:id,codexInstalled:bool}) && message.run === state.boot?.run ?
        {...state,codexInstalled:message.codexInstalled,outbox:null} : state;
    }
    let next=reduceCore(state,message);
    if (!next || next === state) return next;
    const type=next.outbox?.type;
    let kind=type === 'cloudflare-upgrade' ? 'plan' : type === 'finish-open-claude-connectors' ? 'remote' :
      type === 'provider-open' && state.view === 'finish' ? 'brain' :
      type === 'reply' && next.outbox.action === 'open' ? ({'google.choice':'google','passkey.start':'passkey'})[state.pending?.key] : null;
    if (kind) next={...next,browserStep:{kind,startedAt:state.now,copyKind:['bank','brain','remote','plan'].includes(kind)?kind:null}};
    if (message.type === 'brain-open-result' || message.type === 'bank-open-result' || message.type === 'claude-connectors-open-result') {
      if (next.error && next.browserStep) next={...next,browserStep:{...next.browserStep,failed:true}};
    }
    if (message.type === 'clock' && next.browserStep?.startedAt === null) next={...next,browserStep:{...next.browserStep,startedAt:message.now}};
    if (message.type === 'prompt' || message.type === 'operation-open') next={...next,browserDone:false};
    if (next.fault || message.type === 'operation-open' || message.type === 'prompt' ||
        message.type === 'bank-keys-later' || message.type === 'operation-result' || message.type === 'finish-reconnect-started' || message.type === 'finish-reconnect-complete' || message.type === 'finish-reconnect-unavailable' || message.type === 'finish-remote-close') next={...next,browserStep:null};
    if (message.type === 'operation-result' && state.operation && !next.operation)
      next={...next,browserDone:message.result === 'verified'};
    return next;
  }

  const reviewLabels = { folder: 'Use this folder and its subfolders', guide: 'Install local Setup guides',
    connection: 'Apply the reviewed local Claude connection', note: 'Use the public test note for the first check' };
  const folderMode = value => value === 'selected' ? 'selected' : value === 'skip' ? 'skip' : null;
  const modelLegend = 'Model for your answers';
  const modelLabels = { 'paid-requested': 'Claude by Anthropic', 'built-in': 'Private built-in model' };
  const shortNameHint = 'Part of your Brain’s web address. Use 2–41 lowercase letters, numbers or hyphens. Start with a letter or number.';
  const scanHint = 'Read text from photos or scans of pages. Extra charges apply per page.';
  const pricing = 'https://www.anthropic.com/pricing';
  const consoleSettings = 'https://platform.claude.com/settings/';
  const guideLink = (label, url) => `<a class="guide-link" href="${url}" target="_blank" rel="noopener">${escape(label)}</a>`;

  function modelBilling() {
    return '<div class="billing-lines">' +
      text('Anthropic bills your account for API tokens. Financial Brain never charges you for Claude or sees your card.') +
      text('A short answer costs an estimated $0.06, or $18–$55 a month at 10–30 questions a day.') +
      text('Set a monthly limit in the Claude Console. You can switch models in Settings.') + '</div>';
  }

  function modelBillingDetails() {
    return details('How is this billed?',
      text('Anthropic typically charges against prepaid API credits. The amount varies with the files and email read, the length of the answer and any extra checks.') +
      guideLink('Anthropic API pricing', pricing) +
      text('In the Claude Console, open Spend limits. Under Workspace limits, select the workspace used by your key and set its monthly limit.') +
      guideLink('Open Spend limits', consoleSettings + 'spend-limits'));
  }

  // QA 12-02 (item 4): the Claude key step is one guided card and one primary action. No collapsed
  // links, no developer words, no second "Save" button competing with the first. The Cloudflare
  // dashboard route is gone from the screen; 'dashboard' stays as the reply for a key saved earlier.
  const keyStored = 'Your key stays hidden. Setup stores your key safely in your own Cloudflare account. It is never saved on this computer or sent to Financial Brain.';
  function modelKeyCard() {
    return '<section class="guide-card key-card" aria-label="How to get your key"><div class="guide-main">' +
      '<h2 class="guide-title">On Anthropic’s key page</h2><ol class="guide-steps">' +
      ['Create key', 'Give it any name', 'Copy', 'Paste here'].map((line,i)=>
        '<li><b aria-hidden="true">'+(i+1)+'</b><span>'+line+'</span></li>').join('') +
      '</ol><p class="guide-note">'+lockIcon+'<span>'+escape(keyStored)+'</span></p></div></section>';
  }
  function modelKeyForm(state, screen) {
    const pending=state.work?.reason === 'awaiting-provider';
    return `<form data-form="prompt" class="model-form" autocomplete="off" novalidate><fieldset${state.sent ? ' disabled' : ''}>
      <legend class="sr-only">${escape(screen.title)}</legend>${promptBody(state,screen)}
      <div class="key-steps"><div class="key-entry"><section class="key-step" aria-labelledby="key-step-one">
      <h2 id="key-step-one">1. Get your key</h2><button class="quiet key-open" data-action="model-open" type="button">Open Anthropic to get your key</button></section>
      <section class="key-step" aria-labelledby="key-step-two"><h2 id="key-step-two">2. Paste your key</h2>
      <label class="field" for="anthropicKeyText">Paste your key here</label>
      <input id="anthropicKeyText" name="anthropicKeyText" type="password" autocomplete="off" spellcheck="false" autocapitalize="none" maxlength="2048" aria-describedby="key-storage-note">
      <button id="anthropic-use-button" type="submit" class="primary" data-action="submit" disabled>Use this key</button>
      <p id="key-storage-note" class="detail">Setup checks the key with Anthropic before it continues.</p>
      <button id="anthropic-copy-button" type="submit" class="quiet" data-action="${pending?'dashboard':'copied'}">${pending?'Check saved key':'Use the key I copied'}</button>
      <p id="anthropic-copy-status" class="detail" role="status" aria-live="polite"></p></section></div>${modelKeyCard()}</div>
      ${text('Claude bills you directly for answers: usually $18–$55 a month for 10–30 questions a day. Financial Brain never sees your card.', 'detail key-cost')}
      <div class="key-later"><p class="detail">Can’t do this today?</p>${button(screen.actions.skip,'skip','quiet','submit')}${button(screen.actions.pause,'pause','quiet','submit')}</div>
      </fieldset></form>`;
  }

  function modelConsoleGuide() {
      return '<section class="handoff-guide key-console" aria-label="Claude Console guide">' +
        '<ol><li>' + guideLink('Open API keys', consoleSettings + 'keys') + '</li>' +
        '<li>Click <strong>Create key</strong>, then <strong>Copy</strong>.</li></ol>' +
        text('If you need API credits, add them in Billing.', 'detail') + guideLink('Open Billing', consoleSettings + 'billing') + '</section>';
  }

  function handoffGuide(key) {
    if (key === 'model.choice' || key === 'model-open' || key === 'model-wait') {
      if (key === 'model.choice') return '';
      return modelConsoleGuide();
    }
    if (['cloudflare', 'cloudflare-open', 'cloudflare-wait', 'cloudflare.refresh', 'cloudflare.adopt'].includes(key)) {
      return '<section class="handoff-guide" aria-label="Cloudflare sign-in guide">' +
        '<h2>In your browser</h2><ol><li>Sign in to the Cloudflare account that will own your Brain.</li>' +
        '<li>On the access page, click <strong>Authorize</strong>, then come back here.</li></ol></section>';
    }
    return '';
  }

  function getDisclosure(state, key) {
    return state.boot.catalogue.disclosures.find(entry => entry.digest === key)?.text ??
      state.disclosures.find(entry => entry.digest === key)?.text;
  }

  function fullFormReview(state, context) {
    const choice = context.choices;
    const rows = [
      ['Brain name', choice.displayName], ['Web address name', choice.slug],
      ['Local files', choice.folderSelection.mode === 'skip' ? 'Add files later' : state.selectedFolder.label + ' and its subfolders'],
      ['Read scanned PDFs', choice.ocr ? 'Yes, with per-page charges' : 'No'], [modelLegend, modelLabels[choice.answerModel]]
    ];
    return facts([...rows, ['Scope', getDisclosure(state, context.scopeDigest)], ['Costs', getDisclosure(state, context.costRevision)]], 'review-facts') +
      details('What Setup will add', list([
      reviewLabels.guide, reviewLabels.connection, reviewLabels.note,
      'Google access covers Drive, Gmail and Calendar if you approve it at Google. Setup asks which files and email to read.',
      'Turn on daily refresh for your chosen sources, including new and changed files in your chosen folder and subfolders. You can turn it off later.'
    ]));
  }

  function review(state, context) {
    if (!state.intent && context.scopeDigest) return fullFormReview(state, context);
    const choice = context.choices;
    const paid = choice.answerModel === 'paid-requested';
    const editable = state.pending?.key === 'choices.review' && !state.collisionApproval;
    const row = (step, label, value, note = '') =>
      '<div><dt>' + label + '</dt><dd>' + escape(value) + '</dd>' +
      (note ? '<dd class="review-note">' + escape(note) + '</dd>' : '') +
      (editable ? '<dd class="change"><button type="button" class="quiet" aria-label="Change ' + label +
        '" data-action="change-' + step + '">Change</button></dd>' : '') + '</div>';
    const skipped = choice.folderSelection.mode === 'skip';
    return '<dl class="review-facts">' +
      row(0, 'Brain name', choice.displayName) +
      row(1, 'Web name', choice.slug, choice.slug === state.generatedSlug ? 'Made for you. No personal details.' : '') +
      row(4, 'Files', skipped ? 'Add files later' : state.selectedFolder.label + ' and its subfolders') +
      row(2, 'Answers', modelLabels[choice.answerModel], paid ?
        'About $18–$55 a month, billed to your Anthropic account. Anthropic receives your question and matching files and email. No training.' :
        'Free. Everything stays in your Cloudflare account. Answers are less accurate.') +
      row(3, 'Scanned pages', choice.ocr ? 'Yes, with per-page charges' : 'No, skip them',
        choice.ocr ? 'Scanned pages cost extra per page.' : 'You can turn this on later.') + '</dl>' +
      '<p class="review-cost"><strong>Cost:</strong> Cloudflare $5 a month plus usage. ' +
      (paid ? 'Claude answers about $18–$55 a month. ' : '') +
      (choice.ocr ? 'Scanned pages cost extra per page. ' : '') + 'You pay them, never us.</p>' +
      details('What Setup will add', (context.scopeDigest ? text(getDisclosure(state,context.scopeDigest)) : '') +
        (context.costRevision ? text(getDisclosure(state,context.costRevision)) : '') + list([
      reviewLabels.guide, reviewLabels.connection, reviewLabels.note,
      'Google access covers Drive, Gmail and Calendar if you approve it at Google. Setup asks which files and email to read.',
      'Turn on daily refresh for your chosen sources, including new and changed files in your chosen folder and subfolders. You can turn it off later.'
    ]));
  }

  function modelOption(value, title, description, selected) {
    const id = `answer-model-${value}`;
    return `<label class="model-option"><input type="radio" name="answerModel" value="${value}"` +
      ` aria-labelledby="${id}-title" aria-describedby="${id}-description"${value === selected ? ' checked' : ''}>` +
      `<span><strong id="${id}-title">${escape(title)}</strong>` +
      `<span id="${id}-description" class="detail">${escape(description)}</span></span></label>`;
  }

  const decisions = [
    ['Name your Brain', 'Pick a name you’ll recognize.', 'displayName', name, 'name'],
    ['Choose a short web name', 'This will be part of your public web address.', 'slug', slug, 'slug'],
    ['Who writes your answers?', 'You can change this later in Settings.', 'answerModel', answerModel, 'model'],
    ['Should your Brain read images and PDFs?', 'Choose whether to read text in photos, receipts and scanned documents.', 'ocr', bool, 'ocr'],
    ['Where are your business files?', 'Pick one folder. Your Brain also reads the folders inside it.']
  ];
  const draftFor = state => {
    const draft = state.collection.draft;
    return {displayName:draft?.displayName ?? 'My Brain', slug:draft?.slug ?? state.generatedSlug ?? 'my-brain',
      answerModel:draft?.answerModel ?? 'paid-requested', ocr:draft?.ocr ?? false,
      folderSelection:draft?.folderSelection ?? {mode:'skip'}};
  };
  function collectDraft(state, draft) {
    const revision = state.collection.revision;
    return {type:'collect', revision, choices:{schema:2, revision, ...draft}};
  }

  function folderAction(state, action, request) {
    const c = state.collection;
    if (state.view !== 'choices' || !c || c.submitted || state.pending || (c.step ?? 4) !== 4) return null;
    const draft = draftFor(state);
    if (action === 'skip-files') return collectDraft(state,{...draft,folderSelection:{mode:'skip'}});
    if (action === 'use-folder') {
      if (draft.folderSelection.mode === 'selected' && state.selectedFolder?.selectionId === draft.folderSelection.selectionId)
        return collectDraft(state,draft);
      // A tile is a starting location, never authority to read a path.
      return {type:'pick-folder', request, revision:c.revision, shortcut:c.shortcut ?? 'Documents'};
    }
    if (action.startsWith('location-')) {
      const shortcut = action.slice('location-'.length);
      if (folderShortcut(shortcut)) return {type:'owner-page',fields:{collection:{...c,shortcut,
        draft:{...draft,folderSelection:{mode:'skip'}}}}};
    }
    return null;
  }
  function decision(state, back, values) {
    const c = state.collection;
    if (!c || c.submitted || state.pending || state.view !== 'choices' || state.folderRequest) return null;
    const draft = draftFor(state);
    if (back) return collectDraft(state, draft);
    const [, , field, valid, error] = decisions[c.step];
    if (!field) return null;
    const raw = values.get(field);
    const value = field !== 'ocr' ? raw : raw === 'true' ? true : raw === 'false' ? false : null;
    if (!valid(value)) return {type:'choice-error', error};
    return collectDraft(state, {...draft, [field]:value});
  }

  const choicesCard = (field, value, title, selected, icon = '') =>
    '<label class="brand-card"><input type="radio" name="'+field+'" value="'+value+'"'+
    (selected ? ' checked' : '')+' required>'+ (icon ? '<span aria-hidden="true">'+icon+'</span>' : '')+
    '<strong>'+escape(title)+'</strong></label>';
  function welcomeCards(intent = 'first_brain') {
    const card = (id, icon, line) => choicesCard('intent',id,line,id===intent,icon);
    return '<dialog id="setup-intent" aria-labelledby="intent-title"><form data-form="intent">' +
      '<h2 id="intent-title">Moving or adding a Brain?</h2>' +
      card('first_brain','＋','Set up my first Brain')+
      card('resume_interrupted','↻','Resume an interrupted setup')+
      card('update_saved','↑','Update this saved Brain')+
      card('existing_this_computer','▣','Use my existing Brain on this PC')+
      card('existing_new_computer','⇥','Use my existing Brain on a new PC')+
      card('unsure','?','I’m unsure') +
      actions(button('Continue','approve','primary','submit'), button('Cancel','intent-close','quiet')) +
      '</form></dialog>';
  }
  function welcomeActions(state) {
    return '<form data-form="intent"><fieldset' + (state.sent ? ' disabled' : '') + '>' +
      '<input type="hidden" name="intent" value="first_brain">' +
      actions(button('Set up my Brain','approve','primary','submit')) +
      button('Moving or adding a Brain?', 'intent-open', 'quiet move-link') + '</fieldset></form>' +
      welcomeCards(state.intent);
  }
  function ownerPage(title, line, body, busy = false, visual = '') {
    return screenFrame('<div class="screen-top"><p id="actor" class="actor">'+(busy?'Working':'Your turn')+'</p></div>'+
      '<h1 id="screen-title" tabindex="-1">'+escape(title)+'</h1>'+
      '<p class="essential" id="screen-instruction">'+escape(line)+'</p>'+
      '<p id="form-error" class="error" role="alert" tabindex="-1" hidden></p>'+body+
      '<p id="submission-status" role="status" class="detail"></p>', visual);
  }
  const actions = (...items) => '<div class="actions">'+items.join('')+'</div>';
  const backButton = (action = 'owner-back') => button('Back',action,'quiet');
  function routePage(state) {
    const routes = {
      resume_interrupted:['Find your saved setup','We couldn’t find a saved step here. Use Get help to pick up where you left off.'],
      update_saved:['Update your saved Brain','Use Get help to check how to update your saved Brain.'],
      existing_this_computer:['Open your saved Brain','Use the Brain you already set up on this PC.'],
      existing_new_computer:['Move your Brain to this computer','Use Get help to move your saved Brain. Keep your old PC available.'],
      unsure:['Let’s find your next step','If you already have a Brain, use Get help before starting another one.']
    };
    const [title,line] = routes[state.intent];
    const move = state.intent === 'existing_new_computer';
    const card = move ? '<section class="move-guide"><figure class="setup-example">' +
      '<div class="shot"><div class="shot-top"><b></b><b></b><b></b><span>dash.cloudflare.com</span></div>' +
      '<div class="shot-body">' + badge('cloudflare') + '<strong>Your Cloudflare account</strong>' +
      '<span>Use the account you used to create your Brain.</span></div></div>' +
      '<figcaption>Keep your password and sign-in codes private. Ask the team to check daily updates on your old PC.</figcaption></figure>' +
      details('After the move', text('Check that you can open the same Brain in Claude on this PC. Ask the team to confirm which PC runs daily updates before retiring the old one.')) + '</section>' : '';
    const saved = state.intent === 'existing_this_computer' ? '<p class="saved-info">Setup checks saved steps on this PC before continuing. Have the Cloudflare account you used for your Brain ready.</p>' : '';
    return ownerPage(title,line,saved + actions(state.intent==='existing_this_computer' && (state.canResume || state.retryDraft) ?
      button('Check saved setup','resume-local','primary') : button('Get help','help-panel','primary'),backButton()),false,card);
  }
  // Restored drafts can contain missing fields. Preserve the editable WININT
  // form until a complete set has been submitted for fresh review.
  const needsFullForm = state => !state.intent || (!state.collection?.editing && !!(state.retryDraft || state.retryWarning));

  function restoredForm(state) {
    const saved = state.collection.draft;
    const busy = !!state.collection.submitted;
    const model = saved ? saved.answerModel : 'paid-requested';
    const folderChoice = saved?.folderSelection?.mode;
    const invalidFolder = state.retryDraft && folderChoice === 'selected' && !state.selectedFolder;
    const missing = saved ? [['displayName', 'Brain name'], ['slug', 'Short name'], ['ocr', 'Read scanned PDFs'],
      ['folderSelection', 'Business files'], ['answerModel', 'Answer model']].filter(([key]) => saved[key] === null).map(([, label]) => label) : [];
    return `${state.retryDraft ? text('Your saved choices are selected below. ' +
      (invalidFolder ? 'Your saved folder is no longer available. Choose your folder again, then review your choices.' :
        'Review your choices to continue.'), 'detail') : ''}${missing.length ? text('Choose again: ' + missing.join(', ') + '.', 'error') : ''}${
      state.retryWarning ? text('Setup could not read all of your saved choices. Check the fields below before continuing.', 'error') : ''}<form data-form="choices" novalidate><fieldset${busy ? ' disabled' : ''}><legend class="sr-only">Setup choices</legend>
      <div class="choice-grid"><div class="choice-fields"><div>${input('displayName', 'Brain name', saved?.displayName, 'required maxlength="256"')}</div>
      <div>${input('slug', 'Short name', saved?.slug, 'required maxlength="41" aria-describedby="slug-hint"')}
      <p id="slug-hint" class="detail">In your web address. Lowercase letters, numbers or hyphens.</p></div>
      ${group('Business files', `<p id="folder-label" class="detail">${escape(state.selectedFolder?.label ?? 'No folder selected')}</p>
      ${option('folderMode', 'selected', 'Use a folder', folderChoice === 'selected')}
      ${option('folderMode', 'skip', 'Add files later', folderChoice === 'skip')}
      ${savedFolderCards(state)}`)}
      ${group('Read scanned PDFs?', text(scanHint, 'detail') + option('ocr', 'true', 'Yes', saved?.ocr === true) + option('ocr', 'false', 'No', saved?.ocr === false))}</div>
      <fieldset class="choice-answers" aria-describedby="answer-model-settings"><legend>${modelLegend}</legend>
      ${modelOption('paid-requested', `${modelLabels['paid-requested']} (recommended)`,
        "Best answers. Your question and the matching files and email go to Anthropic to write the answer; Anthropic doesn't train on them. Billed to your own Anthropic account, about $18-$55 a month.", model)}
      ${modelOption('built-in', modelLabels['built-in'],
        'Everything stays in your own Cloudflare account. Answers are much less accurate. Free.', model)}
      <p id="answer-model-settings" class="detail">You can change this later in Settings.</p></fieldset></div>
      <div class="actions">${button('Review choices', 'collect', 'primary', 'submit')}</div></fieldset></form>`;
  }

  function collectForm(state) {
    if (needsFullForm(state)) return restoredForm(state);
    const c = state.collection, step = c.step ?? 4, draft = draftFor(state);
    const chosen = !!state.selectedFolder && draft.folderSelection?.mode === 'selected';
    const card = (id, label, hint) => '<label class="brand-card"><input type="radio" name="ocr" value="'+id+'"'+
      (id===draft.ocr?' checked':'')+' required><span><strong>'+label+'</strong><small>'+hint+'</small></span></label>';
    const controls = [
      () => input('displayName','Brain name',draft.displayName,'required maxlength="256"'),
      () => input('slug','Short web name',draft.slug,'required maxlength="41" aria-describedby="slug-hint"')+
        '<p id="slug-hint" class="detail">Use 2–41 lowercase letters, numbers or hyphens. Start with a letter or number.</p>',
      () => group('Answers',modelOption('paid-requested','Claude by Anthropic · Recommended',
        'Your question and matching files and email go to Anthropic. They aren’t used for training. About $18–$55 a month.',draft.answerModel)+
        modelOption('built-in','Private built-in answers','Free. Everything stays in your Cloudflare account. Answers are less accurate.',draft.answerModel)),
      () => '<div class="scan-cards" role="radiogroup" aria-label="Read scanned pages">'+card(true,'Yes','Read photos and scans for an extra charge per page.')+
        card(false,'No','Skip pictures and scanned pages. You can turn this on later.')+'</div>',
      () => folderCards(state) +
        (draft.folderSelection.mode==='selected' && !state.selectedFolder ? text('Choose your folder again or add files later.','error') : '') +
        text('Your Brain only reads these files. It can’t change or delete them.', 'detail folder-note')
    ];
    return '<form data-form="choices" novalidate><fieldset'+(c.submitted?' disabled':'')+'><legend class="sr-only">'+
      decisions[step][0]+'</legend>'+(state.retryWarning ? text('Some saved choices couldn’t be read. Please check each answer.','error') : '')+
      '<div class="choice-body" data-choice="'+(step===4?'folder':decisions[step][4])+'">'+controls[step]()+'</div>'+
      (step===4 ? actions(button('Use '+(chosen ? state.selectedFolder.label : c.shortcut ?? 'Documents'),'use-folder','primary','submit'),
        button('Add files later','skip-files','quiet'),backButton('folder-back')) :
        actions(button('Keep','decision-next','primary','submit'),backButton('decision-back'))) +
      lesson(['name','address','answers','scans','folder'][step])+'</fieldset></form>';
  }

  function lesson(key) {
    return stepHelp('<details class="lesson"><summary>Watch how to do this step</summary><div class="example '+key+'">'+({
      name:'<strong>Brain name</strong><span>Cedar Family Brain</span>',
      address:'<strong>Short web name</strong><span>cedar-family</span>',
      answers:'<strong>Claude</strong><span>Choose this for more accurate answers.</span>',
      scans:'<strong>Scanned page</strong><span>Receipt photo → searchable text</span>',
      folder:'<strong>This PC → Documents → Invoices</strong><span>Pick Invoices to share just that folder and its contents.</span>',
      microsoft:'<strong>Microsoft 365</strong><span>Work account → Review access → Accept</span>',
      daily:'<strong>Task Scheduler</strong><span>Sign in to Windows → Keep your PC online → Files update automatically</span>'
    })[key]+'</div></details>');
  }
  function ownerAction(state,action,values,request) {
    const local = fields => ({type:'owner-page', fields});
    const pending = state.pending;
    if (state.sent || state.fault || state.operation || state.folderRequest) return null;
    if (/^change-[0-4]$/.test(action) && pending?.key==='choices.review' && !state.collisionApproval)
      return {type:'review-edit',step:Number(action.slice(-1))};
    if (action==='folder-back' && !pending && state.view==='choices' && !state.collection.submitted)
      return state.collection.editing ? collectDraft(state, {...draftFor(state),folderSelection:state.collection.originalFolder}) :
        local({collection:{...state.collection,step:-1}});
    if (!needsFullForm(state) && (action==='use-folder' || action==='skip-files' || action.startsWith('location-')))
      return folderAction(state,action,request);
    if (state.collection?.editing && (action==='decision-back' || action==='decision-next'))
      return decision(state,action==='decision-back',values);
    if ((action==='approve' && (pending?.key==='setup.welcome' || state.collection?.step===-1)) || action==='resume-local') {
      // Keep the owner's actual radio when two choices use the same saved setup.
      const intent = action==='resume-local' ? state.intent : values.get('intent');
      if (!['first_brain','resume_interrupted','existing_this_computer','existing_new_computer','update_saved','unsure'].includes(intent)) return null;
      const existing = intent==='existing_this_computer' && (action==='resume-local' || state.collection?.step===-1);
      if (intent!=='first_brain' && !((intent==='resume_interrupted' || existing) && (state.canResume || state.retryDraft)))
        return local({ownerPage:'route',intent});
      if (!pending) return local({ownerPage:null,intent,collection:{...state.collection,step:4}});
      return {type:'start-owner',intent,slug:id(request) ? 'brain-' + request.slice(0,10) : undefined};
    }
    if (action==='owner-back') return local({ownerPage:null});
    return null;
  }

  const changeLabels = Object.freeze({ add: 'Add', update: 'Update', replace: 'Replace', unchanged: 'Keep', remove: 'Remove' });
  const formatRange = (from, through) => from && through ? `${from} to ${through}` :
    from ? `From ${from}` : through ? `Through ${through}` : 'Dates will be checked when files and email are read';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const plainDate = value => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
    return match && months[Number(match[2]) - 1] ? `${Number(match[3])}\u00a0${months[Number(match[2]) - 1]}\u00a0${match[1]}` : value;
  };
  const plainRange = (from, through) => formatRange(from && plainDate(from), through && plainDate(through));

  function answerPreview(proof) {
    if (!proof || proof.kind !== 'answer') return text('Setup is waiting for the checked answer and its source.');
    const question = proof.question === 'What does the first-install smoke proof establish?' ?
      'Can your Brain find and answer from the test note?' : proof.question;
    return text(question, 'essential') + facts([
      ['Answer and dates', proof.figurePeriod], ['What it read', proof.coverage], ['What is missing', proof.gaps],
      ['Any estimates', proof.estimates], ['Where to check', proof.sourceCheck]
    ]);
  }

  function sourceSummary(state, address) {
    const statusLabels = { 'not-selected': 'Not selected', 'awaiting-approval': 'Awaiting approval', loading: 'Loading',
      partial: 'Partially loaded', checked: 'Checked', 'needs-help': 'Needs attention' };
    const entries = state.sourceStates.filter(item => !address || item.selected).map(item => {
      const parts = [statusLabels[item.phase]];
      if (item.queryVisible !== null && item.selected) parts.push(`${item.queryVisible} available to ask about`);
      if (item.coverage) parts.push(formatRange(item.coverage.from, item.coverage.through));
      if (item.remaining !== null && item.selected) parts.push(`${item.remaining} remaining`);
      return [sources[item.sourceId], parts.join(' · ')];
    });
    return facts(address ? [['Brain address', address], ...entries] : entries);
  }

  function pendingConnections(state) {
    if (state.view !== 'finish' || state.pending || state.proof?.type !== 'installation-finish') return [];
    return [state.proof.connection === 'loading' ? 'claude' : null, state.proof.google === 'pending' ? 'google' : null].filter(Boolean);
  }

  const finishQuestions = Object.freeze([
    'What did I spend on software last month?',
    'Which clients owe us money?',
    "Summarize this week's emails about <client>"
  ]);
  const onboardingUrl = 'https://financialbrain.ai/onboarding';
  const finishIdle = state => state.view === 'finish' && state.proof?.kind === 'finish' &&
    !state.pending && !state.operation && !state.fault && !state.help?.open && !state.remote && !state.quickbooks;
  function finishItem(key, verified, title, detail = '', action = '') {
    return `<li class="finish-item ${verified ? 'complete' : 'pending'}" data-finish-item="${key}">` +
      `<span class="finish-check" aria-hidden="true">${verified ? checkMark : ''}</span>` +
      `<div><span class="sr-only">${verified ? 'Verified: ' : 'Pending: '}</span>${escape(title)}` +
      (detail ? `<p class="detail">${escape(detail)}</p>` : '') + action + '</div></li>';
  }
  function finishContent(state) {
    const proof = state.proof, busy = !!(state.openRequested || state.reconnect || state.bankRequested);
    const help = button('Review with Get help', 'help-panel', 'quiet', 'button', !state.boot);
    const checked = state.sourceStates.filter(item => item.selected && item.phase === 'checked');
    const countLabels = { gmail: 'emails', calendar: 'events', drive: 'Drive files' };
    const counts = checked.filter(item => Object.hasOwn(countLabels, item.sourceId) && tick(item.queryVisible))
      .map(item => `${item.queryVisible.toLocaleString('en-US')} ${countLabels[item.sourceId]} available`).join(' · ');
    const google = proof.google === 'verified';
    const claude = proof.connection === 'verified';
    const answer = !!proof.answerReceipt && state.verifiedAnswer === proof.answerReceipt;
    const remoteConfirmed = state.remoteDone && state.remoteDoneOperation === proof.operation;
    const fileChecked = proof.files === 'indexed' || checked.some(item => item.sourceId === 'folder');
    const fileCount = proof.files === 'indexed' && tick(proof.fileCount) ? proof.fileCount :
      checked.find(item => item.sourceId === 'folder')?.queryVisible;
    const model = state.modelState === 'deferred' ? 'built-in' :
      state.modelState === 'verified' ? 'paid-requested' : state.approvedChoices?.answerModel;
    const fileLine = fileChecked ? (tick(fileCount) ? `First files loaded: ${fileCount}` : 'First files loaded') :
      ({ skipped: 'Folder loading skipped', empty: 'No files accepted from the chosen folder',
        partial: 'Some first files could not be loaded', unconfirmed: 'First files not confirmed by Setup' }[proof.files] ??
        (proof.checks === 'timeout' ? 'First files not confirmed by Setup' : 'First files are still loading.'));
    const rows = [
      finishItem('brain', true, 'Brain created and reachable'),
      finishItem('passkey', false, 'Passkey sign-in not confirmed by Setup',
        state.passkeyDeferred ? 'Passkey still needed for browser sign-in.' : '', help),
      finishItem('google', google, google ? 'Gmail, Calendar and Drive connected' : 'Google connection not confirmed by Setup',
        google ? counts : '', pendingConnections(state).includes('google') ?
          button('Connect Google', 'finish-connect-google', 'quiet', 'button', busy) : ''),
      finishItem('files', fileChecked, fileLine, '', !fileChecked && proof.checks === 'timeout' ? help : ''),
      ...state.sourceStates.filter(item => item.selected).map(item => finishItem('source-' + item.sourceId,
        item.phase === 'checked', sources[item.sourceId], [
          { checked: 'Ready to ask about', loading: 'Loading on its own', partial: 'Partially loaded',
            'awaiting-approval': 'Awaiting approval', 'needs-help': 'Needs attention', 'not-selected': 'Not selected' }[item.phase],
          tick(item.queryVisible) ? `${item.queryVisible.toLocaleString('en-US')} available to ask about` : ''
        ].filter(Boolean).join(' · '))),
      finishItem('watch', false, 'Folder watch not confirmed by Setup', '', help),
      finishItem('bank', false, 'Bank connection not checked by Setup', '',
        button('Connect or review your bank', 'finish-open-bank', 'quiet', 'button', busy)),
      finishItem('refresh', proof.daily?.state === 'on', proof.daily?.state === 'on' ? 'Daily refresh verified' : 'Daily refresh not confirmed by Setup', '', dailySummary(state)),
      finishItem('claude', claude, claude ? 'Claude on this PC connected' : 'Claude on this PC still needs connecting',
        claude ? 'Claude connection checked.' : '', pendingConnections(state).includes('claude') ?
          button('Connect Claude', 'finish-connect-claude', 'quiet', 'button', busy) : ''),
      finishItem('remote', false, remoteConfirmed ? 'Added to Claude on phone/web, confirmed by you' : 'Claude on your phone and the web',
        remoteConfirmed ? 'Setup cannot check this connection yet.' : '',
        button(remoteConfirmed ? 'Review connection' : 'Connect now · 2 min', 'finish-remote', 'quiet', 'button', busy)),
      finishItem('answer', answer, answer ? 'First answer checked, with sources' : 'First answer still needs checking',
        answer ? '' : !claude ? 'The first answer check is waiting for Claude.' : proof.checks === 'timeout' ?
          'Setup could not confirm the first answer. Automatic checks have stopped. Reopen Setup to check again.' : 'The first answer check is still loading.')
    ].join('');
    const examples = '<h3>Try one</h3><div class="finish-questions">' + finishQuestions.map((question, index) =>
      `<div class="finish-question"><span>${escape(question)}</span>` +
      button('Copy', `finish-copy-question-${index}`, 'quiet', 'button').replace('<button ',
        `<button aria-label="${escape('Copy question: ' + question)}" `) + '</div>').join('') + '</div>';
    const start = state.finishUse ? '<section class="finish-use" aria-labelledby="finish-use-title">' +
      '<h2 id="finish-use-title" tabindex="-1">Ask your first question in Claude</h2>' +
      '<p>Open the Claude app on this PC. Choose the Code tab, then your Financial Brain folder. Paste the first question below and send it.</p>' +
      button('Open your Financial Brain folder', 'setup-open-folder', 'secondary') + '</section>' : '';
    const onboarding = state.finishOnboarding ? '<section class="finish-use" aria-labelledby="finish-onboarding-title">' +
      '<h2 id="finish-onboarding-title" tabindex="-1">Welcome video + onboarding interview</h2>' +
      '<p>Open this address in your browser for the welcome video and onboarding interview prompt.</p>' +
      `<div class="finish-link-box"><input aria-label="Onboarding address" readonly value="${onboardingUrl}">` +
      button('Copy', 'finish-copy-onboarding', 'quiet') + '</div></section>' : '';
    return (state.finishedConnection?.returning ? text('Passkey setup is pausing safely.', 'detail') : '') +
      '<div class="finish-actions">' + button('Start using your Brain in Claude', 'finish-start', 'primary', 'button', busy) + '</div>' +
      (proof.hostname ? '<p class="brain-address">Your Brain’s address <span class="address">https://' + escape(proof.hostname) + '</span></p>' : '') +
      start + onboarding + '<div class="finish-grid">' +
      '<section class="finish-panel" aria-labelledby="finish-ready-title"><h2 id="finish-ready-title">Set up and tested</h2>' +
      '<ul class="finish-checklist">' + rows + '</ul>' +
      button('Connect QuickBooks', 'finish-quickbooks', 'quiet', 'button', busy) +
      '<details class="disclosure chatgpt-note"><summary>Use your Brain in ChatGPT</summary>' +
      text('Setup can’t connect ChatGPT yet. Use Claude on this PC or connect Claude on your phone and the web.', 'detail') + '</details>' +
      (proof.checks === 'checking' ? text('Setup checks again about every 10 seconds. It can keep checking a slow first load for up to 30 minutes. You can close Setup without cancelling background loading; reopen it to check again.', 'detail') : '') +
      (proof.checks === 'timeout' ? text('Automatic checks have stopped. Your setup is saved; you can close Setup. Reopen Setup to check again.', 'detail') : '') +
      (model ? text(`Answers: ${modelLabels[model]}` + (model === 'built-in' ? ' (you can switch to Claude in Settings)' : ''), 'form-support') : '') +
      (google ? text('Your selected Google email, calendar and files are loading in the background.', 'detail') : '') + '</section>' +
      '<div class="finish-guidance"><section class="finish-panel" aria-labelledby="finish-how-title">' +
      '<h2 id="finish-how-title">How to use it in Claude</h2>' +
      '<div class="finish-claude-picture" role="img" aria-label="In the Claude app, choose Code and open your Financial Brain folder">' +
      '<span>Claude app</span><strong>Code</strong><span>Financial Brain folder</span></div>' +
      '<ol class="finish-how"><li>Open Claude. On this PC, use the Claude app’s Code tab in your Financial Brain folder. On phone/web, use any chat with the Financial Brain connector on.</li>' +
      '<li>Ask in plain English. Start with one of these questions.</li><li>Read the answer and its sources. It says what is missing when records are incomplete.</li></ol>' + examples + '</section>' +
      '<section class="finish-panel" aria-labelledby="finish-expect-title"><h2 id="finish-expect-title">What to expect</h2>' +
      '<ul class="finish-expect"><li>It keeps filling in over the next 1–2 weeks as connected email history, files and bank history load in the background.</li>' +
      '<li>When daily refresh is on, it runs every morning. Check its status in the list here.</li>' +
      '<li>Something look wrong? Say <strong>“Help with my Brain”</strong> in Claude on this PC.</li>' +
      '<li>Next: the welcome video and your onboarding interview.</li></ul></section></div></div>' +
      '<div class="finish-actions">' +
      stepHelp(details('Watch how to do this step',button('Welcome video + onboarding interview', 'finish-onboarding', 'quiet'))) +
      (availableOperations(state).length === 1 ? '<form data-form="provider"><input type="hidden" name="operation" value="' +
        escape(proof.operation) + '">' + button('See your Brain in the browser', 'provider', 'quiet', 'submit', busy) + '</form>' : '') + '</div>' +
      '<p class="sr-only">The browser link opens your Brain in your default browser. You can still ask Claude now.</p>' +
      '<p id="finish-copy-status" class="detail" role="status" aria-live="polite"></p>';
  }

  function finishSummary(state) {
    const ready = state.sourceStates.filter(item => item.selected && item.phase === 'checked').map(item =>
      `✓ ${sources[item.sourceId]}${item.queryVisible ? `: ${item.queryVisible.toLocaleString('en-US')} ready to ask about` : ''}`);
    const labels = { loading: 'Loading on its own', partial: 'Partially loaded', 'awaiting-approval': 'Awaiting approval', 'needs-help': 'Needs attention' };
    const loading = state.sourceStates.filter(item => item.selected && Object.hasOwn(labels, item.phase))
      .map(item => `${sources[item.sourceId]}: ${labels[item.phase]}`);
    return list([...ready, ...(state.verifiedAnswer ? ['✓ First answer checked against your files and email'] : []), ...loading]);
  }

  // Founder 12-02 item 16: the Brain's existing bank page, opened directly like Open my Brain.
  const bankLine = 'Add your Plaid keys and connect your bank here, or do this later in Setup.';
  function bankAction(state) {
    if (state.view !== 'finish' || !state.proof?.operation) return '';
    return '<div class="bank-row">' + button('Connect your bank', 'finish-open-bank', 'secondary', 'button',
      !!state.openRequested || !!state.reconnect || !!state.bankRequested) + `<p class="detail">${escape(bankLine)}</p></div>`;
  }

  function bankInputError(clientId, secret, registered) {
    const token = value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 256 && /^[\x21-\x7e]+$/.test(value.trim());
    if (!token(clientId)) return 'Paste your complete Client ID from Plaid Developers > Keys.';
    if (!token(secret)) return 'Paste your complete Secret from Plaid Developers > Keys.';
    if (clientId.trim() === secret.trim()) return 'Client ID and Secret must be two different keys. Copy each one from Plaid.';
    if (!registered) return 'Add the return address in Plaid Developers > API, then check the box below.';
    return null;
  }
  const bankErrors = {
    invalid:'Copy both complete keys from Plaid and confirm the return address below.',
    'invalid-keys':'Plaid did not accept these keys for the selected environment. Copy the matching Sandbox or Production secret and try again.',
    unavailable:'Setup could not check this Brain’s bank settings. Close this step, reopen Setup and try again.',
    'provider-conflict':'This Brain uses a different bank provider. Ask your installer to review its bank setup.',
    'environment-conflict':'This Brain already uses a different Plaid environment. Setup stopped to protect its existing bank connections.',
    'deploy-failed':'Deployment stopped before the keys were sent. Local bank settings were restored when changed; live setup may be incomplete. Try again.',
    'deploy-uncertain':'Deployment stopped and local settings could not be restored safely. Keys were not sent. Ask your installer to check bank setup before continuing.',
    'save-failed':'Setup could not confirm both saved keys. Bank setup is enabled. Paste both keys again to retry; do not connect a bank yet.',
    interrupted:'Setup stopped before it could confirm the result. Bank settings or keys may have changed. Ask your installer to check before continuing.'
  };
  // These optional reading guides share the existing form. Only Plaid can determine eligibility.
  function plaidGuides() {
    const guide = (id, label, title, intro, lines, picture) =>
      '<details class="plaid-guide" name="plaid" id="plaid-' + id + '"><summary>' + label + '</summary>' +
      '<div class="split"><div><h2>' + title + '</h2><p>' + intro + '</p>' + list(lines) + '</div>' + picture + '</div></details>';
    return '<section class="plaid-guides" aria-label="Getting started with Plaid">' +
      guide('account', 'Getting started', 'Do you have a Plaid account?', 'Plaid lets your Brain read the accounts you choose. It cannot move money.', [
        'Already have an account? Find your two keys in the Plaid Dashboard.',
        'New to Plaid? Check the other guides before copying your keys.'
      ], '<div class="bank-path" aria-hidden="true">' + bankLogos + '</div>') +
      guide('signup', 'Make an account', 'Make your Plaid account', 'Use your own account so the bank connection belongs to you.', [
        'Choose Sign up on the Plaid Dashboard.',
        'Use Personal use only if it describes your project.',
        'Check your email for the confirmation link.'
      ], illustrations.signup) +
      guide('trial', 'Enable real banks', 'Turn on real banks', 'Check whether the Trial plan is available in your Plaid Dashboard.', [
        'Review the terms and apply if the plan fits.',
        'If approval takes time, go back to Setup. You can return to this step later.'
      ], illustrations.trial) +
      guide('use', 'Choose a reason', 'Tell Plaid what this is for', 'Plaid explains the connection to your bank.', [
        'Choose the reason that matches how you will use the account.',
        'Review your answers before you publish. Then return here for your keys.'
      ], illustrations.usecase) + '</section>';
  }

  const bankLogos = '<svg width="32" height="32" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 8h14L10 3.5Z M4.5 8.5v6m3.7-6v6m3.6-6v6m3.7-6v6M3 16.5h14" stroke="#17213b" stroke-width="1.3" stroke-linejoin="round"/></svg><span>···</span><svg width="34" height="34" viewBox="0 0 36 36" aria-hidden="true"><rect x="2" y="2" width="32" height="32" rx="10" fill="#2256d8"/><rect x="10" y="19" width="4" height="8" rx="2" fill="#fff" opacity=".6"/><rect x="16" y="15" width="4" height="12" rx="2" fill="#fff" opacity=".8"/><rect x="22" y="10" width="4" height="17" rx="2" fill="#fff"/></svg>';

  function bankPage(state) {
    const bank=state.bank, later=button(bank.stage === 'saved' ? 'Back to Setup' : 'Do this later','bank-keys-later','quiet');
    let body='';
    if (bank.stage === 'loading') body=text('Checking this Brain’s bank settings…')+later;
    else if (bank.stage === 'saving') body='<div role="status" aria-live="polite">'+
      text(({configuring:'Preparing your bank settings…',deploying:'Updating your Brain for bank connections. This can take a minute. Keep Setup open.',saving:'Checking your Plaid keys and saving them securely…'})[bank.progress] || 'Preparing your bank settings…')+'</div>';
    else if (bank.stage === 'saved') body='<div class="done-mark bank-saved" aria-hidden="true">'+checkMark+'</div><h2>Bank keys saved</h2>'+
      text(bank.opened === false ? 'Your keys are saved, but Setup could not open your browser. Open your Brain and choose Access, then Banks.' : 'Continue in your browser to sign in to your Brain and connect your bank. Your bank data is not connected until you finish there.')+later;
    else if (bank.stage === 'stopped') body=text(bankErrors[bank.error],'error')+later;
    else body='<p class="essential">Plaid connects your bank securely. Its keys are the Client ID and Secret from your own Plaid account.</p>'+
      '<a class="guide-link" href="https://dashboard.plaid.com/developers/keys" target="_blank" rel="noopener">Open Plaid to copy your keys</a>'+
      '<p class="detail">In Plaid Dashboard, choose Developers > Keys. Copy the Client ID and the Secret for the environment below.</p>'+
      '<form data-form="bank-keys" autocomplete="off" novalidate><label class="field" for="bankEnvironment">Plaid environment</label>'+
      '<select id="bankEnvironment" name="bankEnvironment"'+(bank.environmentLocked?' disabled':'')+'>'+['sandbox','production'].map(env=>
        '<option value="'+env+'"'+(bank.environment===env?' selected':'')+'>'+(env==='sandbox'?'Sandbox — test banks only':'Production — your real bank')+'</option>').join('')+'</select>'+
      '<div class="bank-key-fields"><div><label class="field" for="bankClientId">Client ID</label><input id="bankClientId" type="text" autocomplete="off" spellcheck="false" autocapitalize="none" maxlength="512"></div>'+
      '<div><label class="field" for="bankSecret">Secret</label><input id="bankSecret" type="password" autocomplete="off" spellcheck="false" autocapitalize="none" maxlength="512"></div></div>'+
      '<p class="detail">In <a class="guide-link" href="https://dashboard.plaid.com/developers/api" target="_blank" rel="noopener">Plaid Developers > API</a>, add this return address:</p>'+
      '<p class="bank-return">'+escape('https://'+state.proof.hostname+'/app/connect/bank')+'</p>'+
      '<label class="check"><input id="bankRegistered" type="checkbox"'+(bank.registered?' checked':'')+'> I added this return address in Plaid.</label>'+
      '<p class="detail">Your keys stay hidden after saving. Setup stores them in your own Brain, never in a file on this computer.</p>'+
      '<p id="bank-error" class="error" role="alert"'+(bank.error?'':' hidden')+'>'+escape(bankErrors[bank.error] || '')+'</p>'+
      '<div class="actions">'+button('Save my bank keys','bank-keys-save','primary','submit')+later+'</div></form>';
    const dailyResult=bank.stage === 'saved' || bank.error ? '<div role="status">'+dailySummary(state,false)+'</div>' : '';
    const entry = !['loading','stopped','saving','saved'].includes(bank.stage);
    const heading = entry ? 'Copy your two Plaid keys.' : bank.stage === 'saving' ? 'Checking your keys with Plaid' :
      bank.stage === 'saved' ? 'Now connect your bank.' : 'Connect your bank';
    const visual = entry ? illustrations.keys : bank.stage === 'saved' ? illustrations.link : '';
    const intro = entry ? '<p class="sr-only">Connect your bank with Plaid</p>' : '';
    const status = bank.stage === 'saving' ? workArt + '<ol class="key-checks">' +
      ['configuring','deploying','saving'].map((stage,i) => '<li' + (stage === bank.progress ? ' aria-current="step"' : '') + '>' +
        ['Prepare your bank settings','Update your Brain for banks','Check and save your Plaid keys'][i] + '</li>').join('') +
      '</ol>' + text('Keep Setup open. This can take a minute.', 'detail') : '';
    return '<div class="bank-page">' + (entry ? plaidGuides() : '') + screenFrame(intro+'<h1 id="screen-title" tabindex="-1">'+heading+'</h1>'+
      status+body+dailyResult, visual) + '</div>';
  }

  // Founder 12-02 item 19 (18s): one guided card for Claude on the phone and the web. The Brain is
  // already a remote connector at <brain>/mcp. Setup copies that link and opens Claude's connector
  // page (https://claude.ai/new#settings/plugins/yours, supplied 12-03 screenshot); the owner approves on the
  // Brain's own passkey page. The Brain lists connected apps only to a signed-in browser, so Setup
  // cannot see the new grant: the owner confirms with one button instead of Setup waiting.
  const remoteTitle = 'Connect Claude on your phone and the web';
  const remoteOfferLine = 'Optional. Ask your Brain from the Claude app, claude.ai and your phone.';
  const remoteDoneLine = 'Added to Claude. Ask it a question on your phone to try it.';
  const remoteLine = 'Read-only to start. Works on the Claude app, claude.ai and your phone.';
  // Claude Help Center (12-02): custom connectors work on every plan; the free plan allows one.
  const remotePlanLine = 'Works with any Claude plan. The free plan allows one custom connector.';
  const remoteOpen = state => state.view === 'finish' && !state.pending && !state.fault && !!state.remote &&
    !!state.proof?.operation && state.remote.operation === state.proof.operation;
  function remoteAction(state) {
    if (state.view !== 'finish' || !state.proof?.operation) return '';
    return '<div class="bank-row remote-row">' + button(remoteTitle, 'finish-remote', 'secondary', 'button',
      !!state.openRequested || !!state.reconnect || !!state.bankRequested) +
      `<p class="detail">${state.remoteDone ? `<span class="remote-done">${checkMark}</span>` : ''}${escape(state.remoteDone ? remoteDoneLine : remoteOfferLine)}</p></div>`;
  }
  // 18s add-on (founder 12-02): Connect QuickBooks. Direct QuickBooks Desktop is held in this release and
  // QuickBooks Online connects only to Intuit's sandbox (brain.mjs: "production connection is not available
  // in this release"), so both editions use reports today. Gmail reads message text but not attachments
  // (connectors/gmail.mjs, cloud-gmail-reader.js), so reports go to Google Drive, which reads PDF and Excel
  // on its daily refresh. Page-only: no host message, nothing opened.
  const quickbooksTitle = 'Connect QuickBooks';
  const quickbooksOfferLine = 'Bring in your QuickBooks reports, from Desktop or Online.';
  const quickbooksEditions = Object.freeze({
    desktop: { title: 'Add your QuickBooks Desktop reports',
      honest: 'Direct QuickBooks Desktop connection is coming; reports work today.',
      steps: ['In QuickBooks Desktop, open the company.',
        'Choose <strong>Reports</strong>, then <strong>Profit &amp; Loss</strong> (then Balance Sheet and General Ledger).',
        'Choose <strong>File</strong> &gt; <strong>Save as PDF</strong>, or <strong>Excel</strong> &gt; <strong>Create New Worksheet</strong> and save it.'] },
    // Founder 12-02: Online shows Coming soon, with no connect button.
    online: { title: 'QuickBooks Online is coming soon', soon: true,
      line: 'A direct QuickBooks Online connection is coming soon. Until then, you can export reports from QuickBooks Online and upload them to your Google Drive.' }
  });
  const quickbooksExample = 'Acme Co - Profit & Loss - Nov 2026';
  const quickbooksOpen = state => state.view === 'finish' && !state.pending && !state.fault && !!state.quickbooks &&
    !!state.proof?.operation && state.quickbooks.operation === state.proof.operation;
  const driveConnected = state => state.proof?.google === 'verified' ||
    state.sourceStates.some(item => item.sourceId === 'drive' && item.selected);
  function quickbooksAction(state) {
    if (state.view !== 'finish' || !state.proof?.operation) return '';
    return '<div class="bank-row quickbooks-row">' + button(quickbooksTitle, 'finish-quickbooks', 'secondary', 'button',
      !!state.openRequested || !!state.reconnect || !!state.bankRequested) + `<p class="detail">${escape(quickbooksOfferLine)}</p></div>`;
  }
  function quickbooksPage(state) {
    const edition = quickbooksEditions[state.quickbooks.edition];
    const top = '<div class="screen-top"><p id="actor" class="actor">Your turn</p>' +
      `<p class="step-time">Optional${edition && !edition.soon ? ' · About 5 minutes per company' : ''}</p></div>`;
    let body;
    if (!edition) {
      body = `<h1 id="screen-title" tabindex="-1">${escape(quickbooksTitle)}</h1>` +
        '<p id="screen-instruction" class="essential">Which QuickBooks do you use?</p>' +
        '<div class="actions quickbooks-choice">' + button('QuickBooks Desktop', 'finish-quickbooks-desktop', 'secondary') +
        button('QuickBooks Online', 'finish-quickbooks-online', 'secondary') + '</div>' +
        `<div class="actions">${button('Not now', 'finish-quickbooks-close', 'quiet')}</div>`;
    } else if (edition.soon) {
      body = `<h1 id="screen-title" tabindex="-1">${escape(edition.title)}</h1>` +
        `<p id="screen-instruction" class="essential">${escape(edition.line)}</p>` +
        '<div class="actions">' + button('Done', 'finish-quickbooks-close', 'primary') +
        button('I use QuickBooks Desktop', 'finish-quickbooks-desktop', 'quiet') + '</div>';
    } else {
      const drive = driveConnected(state);
      const steps = [...edition.steps,
        // The Brain reads only the Drive folders chosen at connect time, and the computer folder works without Google.
        (drive ? 'Save it in that company’s folder in a Google Drive folder your Brain reads, or in the computer folder you loaded.' :
          'Save it in the computer folder you loaded, or connect Google to use Drive.') +
          ` Put the company and month in the name, for example “${escape(quickbooksExample)}”.`,
        'Do this for each company. Your Brain reads them on its next daily refresh.'];
      body = `<h1 id="screen-title" tabindex="-1">${escape(edition.title)}</h1>` +
        '<p id="screen-instruction" class="essential">Save your reports where your Brain reads them every day.</p>' +
        '<section class="guide-card quickbooks-card" aria-label="How to add QuickBooks reports"><div class="guide-main">' +
        '<h2 class="guide-title">How this works</h2><ol class="guide-steps">' + steps.map((line, index) =>
          `<li class="${index ? 'next' : 'now'}"${index ? '' : ' aria-current="step"'}><b aria-hidden="true">${index + 1}</b><span>${line}</span></li>`).join('') +
        `</ol><p class="guide-note">${lockIcon}<span>${escape(edition.honest)}</span></p></div></section>` +
        '<div class="actions">' + button('Done', 'finish-quickbooks-close', 'primary') +
        button(state.quickbooks.edition === 'desktop' ? 'I use QuickBooks Online' : 'I use QuickBooks Desktop',
          state.quickbooks.edition === 'desktop' ? 'finish-quickbooks-online' : 'finish-quickbooks-desktop', 'quiet') + '</div>';
    }
    return '<div class="quickbooks-page">' + screenFrame(top + body +
      '<p id="form-error" class="error" role="alert" tabindex="-1" hidden></p><p id="submission-status" class="detail" role="status"></p>', '') + '</div>';
  }

  const remoteStatus = state => !remoteOpen(state) ? '' : state.remote.opening ? 'Opening Claude in your browser…' :
    state.remote.opened ? 'When Claude lists Financial Brain under Plugins, click I’ve connected it.' : '';
  function remotePage(state) {
    const remote = state.remote, link = `https://${state.proof.hostname}/mcp`;
    const copy = button(remote.copied === true ? 'Copy again' : 'Copy', 'finish-remote-copy', 'quiet', 'button', !!remote.copying);
    const steps = [
      '<span>In your browser, go to <strong>claude.ai &gt; Plugins &gt; Add &gt; custom connector</strong>.</span>',
      '<span>Name it <strong>Financial Brain</strong> and paste this connector link.</span>',
      '<span>Add the connector, then approve with your passkey on your Brain’s page. Turn on Financial Brain in a Claude chat.</span>'];
    const card = '<section class="guide-card remote-card" aria-label="How to connect Claude"><div class="guide-main">' +
      '<h2 class="guide-title">Connect once, use it on your phone and the web</h2>' +
      '<label for="finish-connector-link">Your Brain’s connector link</label>' +
      `<div class="finish-link-box"><input id="finish-connector-link" readonly value="${escape(link)}">${copy}</div>` +
      (remote.copied === true ? text('Connector link copied.', 'detail') : remote.copied === false ?
        text('Copy did not work. Select the link above and copy it yourself.', 'detail') : '') +
      '<ol class="guide-steps">' + steps.map((line, index) =>
        `<li><b aria-hidden="true">${index + 1}</b>${line}</li>`).join('') + '</ol>' +
      `<p class="guide-note">${lockIcon}<span>${escape(remoteLine)}</span></p>` +
      '<p class="detail">When Financial Brain appears in Plugins, choose I’ve connected it. Setup records your confirmation. It cannot check this connection yet.</p>' +
      '</div></section>';
    const picture = illustrations.phone + text(remotePlanLine, 'detail remote-plan') +
      details('If the menus look different', text('Claude’s menus change. Look for Settings, Plugins, Connectors and Add custom connector. If you already have a connector named Financial Brain, use Financial Brain 2.', 'detail'));
    const actions = button('I’ve connected it', 'finish-remote-done', 'primary', 'button', !!remote.copying);
    const status = remoteStatus(state);
    const error = state.error ? errorCopy[state.error] : '';
    return '<div class="remote-page">' + screenFrame('<div class="screen-top"><p id="actor" class="actor">Your turn</p>' +
      '<p class="step-time">Optional · About 2 minutes</p></div>' +
      `<h1 id="screen-title" tabindex="-1">${escape(remoteTitle)}</h1>` +
      '<p id="screen-instruction" class="essential">Add your Brain to Claude once. Then ask it wherever you use Claude.</p>' +
      `<p id="form-error" class="error" role="alert" tabindex="-1"${error ? '' : ' hidden'}>${escape(error)}</p>` +
      card + `<div class="actions remote-actions">${actions}${button('Not now', 'finish-remote-later', 'quiet', 'button')}</div>` +
      `<p id="submission-status" class="detail" role="status">${escape(status)}</p>`, picture) + '</div>';
  }

  function dailySummary(state,repair=true) {
    const daily = state.proof?.daily;
    if (daily?.state === 'on') {
      const time = new Date(daily.nextRun).toLocaleString(undefined, {dateStyle:'medium', timeStyle:'short'});
      return text(`Daily refresh on - next run ${time}`) +
        text('This PC must be on and you must be signed in. Missed runs resume when you sign in.', 'detail');
    }
    return text(daily?.state === 'paused' ? 'Daily refresh is paused.' : daily?.state === 'absent' ? 'Daily refresh is not installed on this PC.' : 'Setup could not verify daily refresh.') +
      (repair ? button('Fix daily refresh', 'finish-fix-daily', 'secondary', 'button', !!state.reconnect) : text('Return to Setup and choose Fix daily refresh.', 'detail'));
  }

  function installationSummary(proof) {
    const ended = proof.checks === 'timeout';
    const files = {
      skipped: 'You can add a folder later.',
      empty: 'No files were accepted from the chosen folder.',
      indexed: proof.fileCount ? `✓ First files loaded: ${proof.fileCount}.` : 'The first files are indexed.',
      loading: ended ? 'Setup could not confirm that the first files are searchable yet.' : 'First files are still loading.',
      partial: 'Some first files could not be loaded.',
      unconfirmed: 'Setup could not confirm the first files. You can check them after opening your Brain.',
    };
    return list([
      files[proof.files],
      proof.answerReceipt ? '✓ First answer checked against the cited public test note.' :
        proof.connection !== 'verified' ? 'The first answer check is waiting for Claude.' :
        ended ? 'Setup could not confirm the first answer. Open your Brain to check it.' : 'The first answer check is still loading.',
      ...(proof.connection === 'verified' ? ['The Claude connection was checked.'] : []),
    ]) + (proof.checks === 'checking' ? text('Setup checks again about every 10 seconds. It can keep checking a slow first load for up to 30 minutes. You can close Setup without cancelling background loading; reopen it to check again.', 'detail') :
      ended ? text('Automatic checks have stopped. Your setup is saved; you can close Setup. Reopen Setup to check again.', 'detail') : '');
  }

  function promptBody(state, screen) {
    const { key, context } = state.pending;
    switch (key) {
      // The welcome page lays out its own details (welcomeBefore); the form holds only the actions.
      case 'setup.welcome': return screen.expect ? text(screen.expect) : '';
      case 'windows.ready': return '';
      case 'choices.review': return review(state, context);
      case 'setup.name': return input('displayName', 'Brain name', context.initial, 'required maxlength="256"');
      case 'setup.slug': case 'slug.collision': return input('slug', 'Short name', context.initial, 'required maxlength="41" aria-describedby="slug-hint"') +
        `<p id="slug-hint" class="detail">${shortNameHint}</p>`;
      case 'setup.ocr': return text(scanHint) + details('Scanning costs', text(getDisclosure(state, context.costRevision))) + group('Read scanned PDFs',
        option('ocr', 'true', 'Yes') + option('ocr', 'false', 'No'));
      case 'folder.select': return `<p id="folder-label">${escape(promptFolder(state)?.label ?? 'No folder selected')}</p>${folderCards(state, true)}`;
      case 'folder.include': return text(state.selectedFolder?.selectionId === context.selectionId ? state.selectedFolder.label : 'Review the folder from the current selection.');
      case 'cloudflare.account': {
        const single = onlyCloudflareAccount(context);
        return group(single ? 'Cloudflare account' : 'Cloudflare accounts', '<div class="account-grid">' +
          context.choices.map(choice => option('account', choice.id, single ? choice.label :
            `${choice.label} (account ending ${choice.accountId.slice(-8)})`, single)).join('') + '</div>') +
          (context.totalPages > 1 ? text(`Page ${context.page} of ${context.totalPages}`, 'detail') : '');
      }
      case 'cloudflare.paid': return facts([['Selected account', context.label], ['Plan and costs', getDisclosure(state, context.costRevision)]]);
      case 'creation.resume': return facts([[state.account?.accountId === context.accountId ? 'Selected account' : 'Saved setup',
        state.account?.accountId === context.accountId ? state.account.label : 'Your saved Cloudflare account and plan will be checked before creation continues.'],
        ['What Setup will create', getDisclosure(state, context.scopeDigest)]]);
      case 'creation.approve': return facts([['Selected account', state.account.label], ['What Setup will create', getDisclosure(state, context.scopeDigest)]], 'review-rows');
      case 'cloudflare.adopt': case 'cloudflare.refresh': return matchesAccount(state, context) ? text(state.account.label) : '';
      case 'smoke.approve': return facts([['Public test note', getDisclosure(state, context.scopeDigest)], ['Usage', getDisclosure(state, context.costRevision)]]);
      case 'host.approve': return facts([['Brain address', context.hostname]]);
      // The bound address stays visible quietly: it is the page the passkey is made for.
      case 'passkey.choice': case 'passkey.start': return text(`Your Brain’s address: ${context.hostname}`, 'detail passkey-address');
      // QA 12-02 (items 8/10): plain words only; the steps and the storage promise live in the guide card.
      case 'model.choice': return state.modelState === 'failed' ?
        text(({'awaiting-provider':'Your key is saved safely. Its check is still pending. Click Check saved key to try again.',invalid:'Claude didn’t accept that key. Make a new key on the key page, copy it and try again.',
          unavailable:'Your Claude account needs credit before it can answer. Add credit on the Claude billing page, then try again.',
          offline:'Setup couldn’t reach Claude to check the key. Check your internet connection and try again.'})[state.work?.reason] ||
          'Setup couldn’t finish checking the key. Try again or use Get help.', 'error') +
          (state.work?.reason === 'unavailable' ? guideLink('Open the billing page', consoleSettings + 'billing') : '') : '';
      case 'doctor.action': return '';
      case 'connection.preview': case 'connection.replace': {
        const shown=context.summary.filter(change=>change.targetLabel !== 'Codex' || state.codexInstalled === true);
        return shown.length ? facts(shown.map(change=>[changeLabels[change.changeKind],change.targetLabel === 'Claude Code' ? 'Claude app' : change.targetLabel])) : text('Setup listed no local changes for this connection.');
      }
      case 'source.review': {
        // QA 12-02: labelled rows, plain dates that never break mid-date, and a cost row only when
        // the engine supplies one that is not just the scope line again.
        const scopeText = getDisclosure(state, context.scopeDigest), costText = getDisclosure(state, context.costRevision);
        const rows = [['Source', sources[context.sourceId]]];
        if (context.count === null) rows.push(['Files and email to read', context.sourceId === 'folder' ?
          `Your chosen folder${state.selectedFolder ? ` ${state.selectedFolder.label}` : ''} and its subfolders` :
          `Your connected ${sources[context.sourceId]} content`]);
        else rows.push(['Items to read', `${context.count.toLocaleString('en-US')} ${context.count === 1 ? 'item' : 'items'}`],
          ['Dates', plainRange(context.from, context.through)]);
        rows.push(['What Setup will do', scopeText]);
        if (costText && costText !== scopeText) rows.push(['Cost', costText]);
        return facts(rows, 'review-rows');
      }
      case 'answer.check': return answerPreview(state.proof);
      default: return '';
    }
  }

  const errorCopy = Object.freeze({ invalid: 'Check the fields and choose an available option.',
    'reconnect-daily': 'Setup could not turn on daily refresh. Try Fix daily refresh again or use Get help.',
    'reconnect-google': 'Google did not finish connecting. Try Connect Google again or use Get help.',
    'reconnect-claude': 'Claude did not finish connecting. Try Connect Claude again or use Get help.',
    brainOpen: 'Setup could not open your Brain. Check that Windows has a default browser, then try again or use Get help.',
    bankOpen: 'Setup could not open your bank page. Open your Brain and choose Access, then Banks, or try again.',
    claudeConnectorsOpen: 'Setup could not open Claude. Go to claude.ai, open Settings, then Plugins and Connectors, or try again.',
    passkeyOpen: 'Setup could not open the passkey page for your Brain. Try again, or choose Get help.',
    stale: 'This choice has changed. Review the current question.', folder: 'Choose one readable business folder or add files later.',
    name: 'Enter a Brain name of 1–128 characters.', slug: 'Enter a short name using 2–41 lowercase letters, digits or hyphens.',
    ocr: 'Choose whether to read scanned PDFs.', model: 'Select a model for your answers.', account: 'Choose an account from the current list.',
    upgrade: 'Setup could not open Cloudflare. Check that Windows has a default browser and try again.' });
  const errorSelectors = Object.freeze({ name: '#displayName', slug: '#slug', ocr: '[name="ocr"]', model: '[name="answerModel"]',
    account: '[name="account"]', folder: '[data-action="pick-folder"], [data-action="select"]' });
  const actionValues = { approve: true, paid: true, matched: true, decline: null, pause: null, free: null, later: null,
    open: null, edit: null, select: null, help: null, switch: null, 'needs-help': null, 'reviewed-continue': true };

  const onlyCloudflareAccount = context => context.totalPages === 1 && context.choices.length === 1;

  function formValue(state, action, values) {
    const { key, context } = state.pending;
    if (action === 'dashboard' && key === 'model.choice') return 'paid-requested';
    if (action === 'skip') return key === 'model.choice' ? 'built-in' : key === 'folder.skip' ? true : null;
    if (action === 'include') return promptFolder(state)?.selectionId ?? null;
    if (action === 'previous' || action === 'next') return context.page + (action === 'next' ? 1 : -1);
    if (action !== 'submit') return Object.hasOwn(actionValues, action) ? actionValues[action] : undefined;
    if (key === 'setup.name') return values.get('displayName');
    if (key === 'setup.slug' || key === 'slug.collision') return values.get('slug');
    if (key === 'cloudflare.account') return onlyCloudflareAccount(context) ? context.choices[0].id : values.get('account');
    if (key === 'model.choice') return 'paid-requested';
    if (key === 'setup.ocr') {
      const selected = values.get('ocr');
      return selected === 'true' ? true : selected === 'false' ? false : null;
    }
    return undefined;
  }

  function actionMessage(state, action, values, request) {
    const local = ownerAction(state,action,values,request);
    if (local) return local;
    if (action === 'model-open') return {type:'external-browser',kind:'model'};
    if (action === 'browser-return') return {type:'browser-return'};
    if (action === 'browser-copy' && browserStep(state)?.copyKind === 'help') return {type:'help-browser-copy',linkId:state.browserStep.linkId};
    if (action === 'browser-copy') return browserStep(state)?.copyKind ? {type:'setup-browser-copy',kind:browserStep(state).copyKind,request:state.pending?.request ?? null,operation:state.proof?.operation ?? null} : null;
    if (action === 'finish-start' || action === 'finish-onboarding')
      return finishIdle(state) ? { type: action } : null;
    if (action === 'finish-passkey-later') {
      if (!finishedPasskeyPrompt(state)) return null;
      action = 'pause';
    }
    if (action === 'claude-defer' && state.operation?.view === 'claude') action = 'cancel';
    if (['copy-link', 'reopen', 'cancel'].includes(action) && state.operation?.mode === 'browser') {
      const { operation, request: activeRequest, binding } = state.operation;
      return { type: 'provider-control', operation, request: activeRequest, binding, action };
    }

    if (action.startsWith('prework-')) {
      const selected = action.slice('prework-'.length);
      return !state.preworkBusy && id(request) && preworkActions(state).includes(selected) ?
        { type: 'prework-action', run: state.boot.run, scope: state.prework.scope, request, action: selected } : null;
    }
    if (action === 'help-panel' || action === 'certificate') return { type: 'show-help', certificate: action === 'certificate' };
    if (action === 'help-close') return { type: 'close-help' };
    if (action === 'copy-help' && state.help?.note) return { type: 'help-copy', requestId: state.help.requestId };
    if (action === 'send-help' && state.help) {
      const replyTo = values.get('replyTo')?.trim();
      return { type: 'help-send', requestId: (replyTo === state.help.replyTo && state.help.requestId) || request,
        replyTo, noteVersion: state.help.noteVersion };
    }
    if (action === 'provider') return { type: 'provider-open', operation: values.get('operation') };
    if (['bank-keys-save','bank-keys-later'].includes(action)) return state.bank && state.proof?.operation ?
      {type:action,operation:state.proof.operation,...(action === 'bank-keys-save' ? {environment:values.get('bankEnvironment'),registered:values.get('bankRegistered') === true} : {})} : null;
    if (action === 'finish-fix-daily') return state.view === 'finish' && !state.pending && state.proof?.operation && !state.reconnect ?
      {type:'finish-reconnect', operation:state.proof.operation, provider:'daily'} : null;
    if (action === 'finish-open-bank') return state.view === 'finish' && state.proof?.operation ?
      { type: 'finish-open-bank', operation: state.proof.operation } : null;
    if (action === 'finish-remote' || action === 'finish-remote-copy') return state.view === 'finish' && state.proof?.operation ?
      { type: 'finish-copy-connector', operation: state.proof.operation } : null;
    if (action === 'finish-remote-open') return remoteOpen(state) ?
      { type: 'finish-open-claude-connectors', operation: state.remote.operation } : null;
    if (action === 'finish-quickbooks') return { type: 'finish-quickbooks', step: 'open' };
    if (['finish-quickbooks-desktop', 'finish-quickbooks-online', 'finish-quickbooks-close'].includes(action))
      return state.quickbooks ? { type: 'finish-quickbooks', step: action.slice('finish-quickbooks-'.length) } : null;
    if (action === 'finish-remote-done' || action === 'finish-remote-later') return state.remote ?
      { type: 'finish-remote-close', outcome: action === 'finish-remote-done' ? 'connected' : 'later' } : null;
    if (action.startsWith('finish-connect-')) {
      const provider = action.slice('finish-connect-'.length);
      return pendingConnections(state).includes(provider) ? { type: 'finish-reconnect', operation: state.proof.operation, provider } : null;
    }
    if (action === 'upgrade' && state.pending?.key === 'cloudflare.paid')
      return { type: 'cloudflare-upgrade', request: state.pending.request };
    if ((action === 'claude-closed' || action === 'claude-retry') && state.claudeAttempt && state.operation)
      return { type: 'claude-action', operation: state.operation.operation, actionId: state.claudeAttempt.actionId, action: action.slice(7) };
    if (action === 'pick-folder' && state.collection) return { type: 'pick-folder', request, revision: state.collection.revision };
    if (action.startsWith('pick-folder-')) {
      const service = action.slice('pick-folder-'.length);
      if (!state.folderServices.includes(service)) return null;
      if (state.pending?.key === 'folder.select')
        return { type: 'pick-folder', request: state.pending.request, revision: state.pending.revision, service };
      if (state.collection) return { type: 'pick-folder', request, revision: state.collection.revision, service };
    }
    if (action === 'collect' && state.collection) {
      const revision = state.collection.revision;
      const mode = folderMode(values.get('folderMode'));
      const scans = values.get('ocr');
      return { type: 'collect', revision, choices: {
        schema: 2, revision, displayName: values.get('displayName'), slug: values.get('slug'),
        ocr: scans === 'true' ? true : scans === 'false' ? false : null,
        folderSelection: mode === 'selected' ? { mode, selectionId: state.selectedFolder?.selectionId } : { mode },
        answerModel: values.get('answerModel')
      } };
    }
    if (!state.pending) return null;
    return submission(state.pending, action === 'dashboard' ? 'submit' : action === 'next' || action === 'previous' ? 'page' : action, formValue(state, action, values));
  }

  function promptForm(state, screen) {
    if (finishedPasskeyPrompt(state) && state.sent) return text('Opening the private passkey page for your Brain.', 'detail');
    if (state.pending.key === 'help.send') return `<div class="actions">${button('Get help', 'help-panel', 'primary')}</div>`;
    const key = state.pending.key;
    if (key === 'model.choice') return modelKeyForm(state, screen);
    const eligible = Object.entries(screen.actions).filter(([action]) => {
      if (key === 'folder.select' && action === 'select') return false;
      if (action === 'previous' && state.pending.context.page <= 1 || action === 'next' &&
          state.pending.context.page >= state.pending.context.totalPages) return false;
      if (action === 'include' && !canAct(state, action, promptFolder(state)?.selectionId) ||
          action === 'reviewed-continue' && !canAct(state, action, true)) return false;
      if (key === 'windows.ready' && action === 'decline') return false;
      return !(action === 'approve' && key === 'windows.ready' && !state.pending.context.publisherVerified);
    });
    const primary = ['passkey.choice', 'google.choice', 'claude.checkup'].includes(key) ? 'open' :
      key === 'model.choice' ? 'submit' :
      key === 'folder.select' ? (eligible.some(([action]) => action === 'include') ? 'include' : 'select') :
      key === 'windows.ready' && !state.pending.context.publisherVerified ? null : eligible[0]?.[0];
    const buttons = eligible.filter(([action]) => key !== 'model.choice' || action !== 'skip').map(([action, title]) => {
      if (action==='edit' && ['choices.review','folder.include','folder.skip'].includes(key))
        return button('Back','edit','quiet','submit');
      const copy = action === 'approve' && key === 'doctor.action' ? doctorCopy(state, state.pending.context).action : title;
      const style = action === primary ? 'primary' : ['pause', 'decline', 'switch', 'free', 'later'].includes(action) ? 'quiet' : 'secondary';
      return button(copy, action, style, 'submit',
        (action === 'matched' && !canAct(state, 'matched', true)) || (action === 'select' && !!state.folderRequest),
        action === 'open' && state.intent && guideGroup(key) === 'passkey' ? 'passkey' : '');
    }).join('') + (finishedPasskeyPrompt(state) ?
      button('Not now - back to the finish screen', 'finish-passkey-later', 'quiet', 'submit') : '') +
      (!primary ? button('Get help', 'help-panel', 'primary') : '');
    const defer = key === 'model.choice' ? '<details class="defer-answers"><summary>I can’t set this up today</summary>' +
      text('Answers are much less accurate with the Private built-in model. You can switch to Claude in Settings.') +
      `<div class="actions">${button(screen.actions.skip, 'skip', 'quiet', 'submit')}</div></details>` : '';
    return `<form data-form="prompt" class="${key === 'model.choice' ? 'model-form' : 'prompt-form'}" novalidate><fieldset${state.sent ? ' disabled' : ''}>
      <legend class="sr-only">${escape(screen.title)}</legend>${promptBody(state, screen)}<div class="actions">${buttons}</div>${defer ?
        `<div class="model-links step-links">${modelBillingDetails()}${defer}</div>` : ''}</fieldset></form>`;
  }

  function viewKey(state) {
    if (state.fault) return 'paused';
    if (state.pending) return state.pending.key;
    if (state.operation?.view === 'claude' && !state.claudeAttempt && !state.openRequested) return 'claude-open';
    if (state.operation?.view === 'claude' && state.claudeAttempt?.step && state.claudeAttempt.step !== 'browser')
      return `claude-${state.claudeAttempt.step}`;
    if (state.operation) return `${state.operation.view}-wait`;
    return state.view;
  }

  function actor(state, screen) {
    if (screen.actor === 'device') return 'On your device';
    if (screen.actor === 'setup') return 'Working';
    return 'Your turn';
  }

  function instructionFor(state, screen) {
    const key = viewKey(state);
    if (key === 'finish' && state.proof.type === 'installation-finish')
      return state.proof.answerReceipt ? celebrateLine :
        'Your Brain is reachable. Some checks are still pending below. You can start with the records already loaded.';
    if (state.fault === 'lost') return 'Setup lost its connection to this step.';
    if (state.fault === 'protocol') return 'Setup could not verify its current question.';
    if (key === 'doctor.action') return doctorCopy(state, state.pending.context).instruction;
    if (key === 'windows.ready') return !state.pending.context.publisherVerified ?
      'Setup could not confirm who made this tool, so it will not ask Windows. Choose Get help.' :
      state.pending.context.tool === 'git' ? 'Click Yes on the Windows box to install Git, the free tool your Brain uses for its files.' :
        'Click Yes on the Windows box to install Node.js, the free tool your Brain runs on.';
    if (state.assisted && /^(?:claude|cloudflare|google|plan-|model[.-]|passkey)/.test(key))
      return 'If you are sharing your screen, type passwords privately. Everything else is fine to share.';
    return screen.now;
  }

  function render(state, catalogue) {
    const key = viewKey(state);
    if (browserStep(state)) {
      const pictures = catalogue[key]?.previewPictures;
      return browserWaitPage(state) + (global.SetupPopupLoops?.walkthrough?.(pictures) ?? '');
    }
    let screen = Object.hasOwn(catalogue, key) ? catalogue[key] : catalogue.paused;
    const activeWork = workScreen(state, catalogue);
    if (activeWork) screen = activeWork;
    if (activeWork && key === 'claude-checking')
      screen = { ...screen, title: 'Checking Claude and your setup tools' };
    if (!state.fault && !state.operation) {
      if (state.ownerPage==='route') return routePage(state);
      if (key==='choices' && state.collection?.step===-1) return welcomePage(state,catalogue);
      if (key==='choices' && !needsFullForm(state)) {
        const [title,now]=decisions[state.collection.step ?? 4];
        screen={...screen,title,now};
      }
    }
    // These pages retain their existing reducer/host actions. No new retry or reconnect policy.
    if (!activeWork && !state.pending && !state.operation && !state.fault && ['network', 'paused', 'native-recovery', 'resume-review'].includes(key)) {
      const network = key === 'network', welcome = key === 'resume-review';
      const eyebrow = network ? 'WAITING FOR YOUR CONNECTION' : welcome ? 'WELCOME BACK' : 'PAUSED';
      const headline = network ? "You're offline for a moment" : welcome ? "Let's pick up where you left off" : "Something didn't go as planned";
      const instruction = network ? 'Check your internet connection and keep Setup open.' : welcome ?
        'Setup is checking where to continue before starting again.' : 'Setup paused. Review a help note with the team to check the next step.';
      const saved = welcome ? 'Saved steps will be checked before Setup continues.' :
        'Setup will check completed steps before continuing. This pause does not confirm that setup is complete.';
      const action = network || welcome ? '<div class="recovery-wait" role="status"><span class="recovery-spinner" aria-hidden="true"></span>' +
        (network ? 'Waiting for your connection…' : 'Checking saved steps…') + '</div>' :
        '<div class="actions">' + button('Send help note to the team', 'help-panel', 'primary', 'button', !state.boot) + '</div>';
      const symbol = network ? calmMark(illustrations.offline) : welcome ? '' : calmMark(illustrations.recheck);
      return '<div class="recovery-page">' + screenFrame(symbol + '<div class="screen-top"><p id="actor" class="actor">' + eyebrow + '</p></div>' +
        '<h1 id="screen-title" tabindex="-1">' + escape(headline) + '</h1><p id="screen-instruction" class="essential">' + instruction + '</p>' +
        '<div class="recovery-saved"><span aria-hidden="true">ⓘ</span><p>' + saved + '</p></div>' + action +
        '<p id="form-error" class="error" role="alert" tabindex="-1" hidden></p><p id="submission-status" class="detail" role="status"></p>', '') + '</div>';
    }
    if (key === 'setup.welcome' && state.pending && Object.hasOwn(catalogue, key)) return welcomePage(state, catalogue);
    // 18s: the optional Claude connector card replaces the finish page until the owner closes it.
    if (key === 'finish' && state.bank) return bankPage(state);
    if (key === 'finish' && remoteOpen(state)) return remotePage(state);
    if (key === 'finish' && quickbooksOpen(state)) return quickbooksPage(state);
    // Honest headline: "ready" only once the first answer is checked.
    // Congratulations only once the first answer is checked (finish-ready always carries it).
    const celebrate = key === 'finish' && !!state.proof?.answerReceipt;
    if (key === 'finish') screen = { ...screen, title: celebrate ? celebrateTitle : 'Your Brain is set up' };
    if (key === 'cloudflare.account' && onlyCloudflareAccount(state.pending.context))
      screen = { ...screen, title: 'Confirm your Cloudflare account', now: 'Confirm that this account should own your Brain.' };
    if (key === 'google.choice' && state.googleCancelled)
      screen = { ...screen, title: 'Google sign-in was cancelled',
        now: 'Try again when you are ready, or connect Google later. Close the cancelled sign-in page in your browser.',
        actions: { ...screen.actions, open: 'Try again', later: 'Connect Google later' } };
    if (key === 'model-wait' && state.modelState === 'verified')
      screen = { ...screen, actor: 'setup', title: 'Claude by Anthropic is ready', now: 'Setup verified that Claude can write and check answers.' };
    let body = '';
    if (activeWork) body = workMarkup(state, screen);
    if (state.pending) body = promptForm(state, screen);
    else if (key === 'choices') body = collectForm(state);
    else if (key === 'source-status' || key === 'background' || key === 'await-answer') body += sourceSummary(state);
    if (key === 'finish') {
      body = finishContent(state);
    }
    if (state.browserDone || key === 'model-wait' && state.modelState === 'verified') body += '<p class="verified" role="status"><span aria-label="Success">✓</span> Done — come back here. Setup is continuing.</p>';
    if (['plan-open', 'plan-wait'].includes(key) && state.account)
      body += text(`Check that the browser shows this same account, ${state.account.label}, and its Workers Paid plan.`, 'form-support');
    if (key === 'provider-paused' && state.reason) body += text(knownReason(state, state.reason)?.text, 'form-support');
    if (key === 'cloudflare-open' && state.cloudflareIssue) body += text(cloudflareRetryCopy[state.cloudflareIssue] ?? cloudflareRetryCopy.failed, 'form-support');
    if (key === 'model-open') body += modelBilling();
    if (key === 'smoke.approve' || activeWork?.taskGroup === 'creation') body = workArt + body;
    if (state.operation && !['claude', 'finish'].includes(state.operation.view)) body += state.operation.mode === 'browser' ? providerWait(state) :
      text('Follow the instructions on the page shown in Setup.');
    if (state.claudeSignedIn && ['claude-signed-in', 'claude-checking', 'claude-check-passed', 'claude-check-failed'].includes(key))
      body += '<p class="verified" role="status"><span aria-hidden="true">&#10003;</span> Claude is signed in</p>';
    const recovery = state.operation?.view === 'claude' ? claudeAction(state) : null;
    if (recovery) {
      body += `<div class="actions">${button(recovery === 'closed' ? 'I closed the browser' : 'Try again', `claude-${recovery}`,
        recovery === 'closed' ? 'quiet' : 'primary', 'button', state.claudeActionSent)}</div>`;
      if (recovery === 'closed')
        body += text('Use the taskbar to switch between Setup and your browser. Keep this window open.', 'detail');
    }
    const operations = availableOperations(state);
    if (state.operation?.view === 'claude' && !state.claudeAttempt && !state.openRequested)
      operations.push(state.operation);
    if (operations.length === 1 && key !== 'finish') {
      const operation = `<form data-form="provider"><input type="hidden" name="operation" value="${escape(operations[0].operation)}">` +
        button(screen.action, 'provider', 'primary', 'submit', !!state.openRequested || !!state.reconnect, guideGroup(key)) + '</form>';
      body += operation;
    }
    if (state.operation?.view === 'claude')
      body += `<div class="actions">${button('Continue without it', 'claude-defer', 'quiet')}</div>`;
    if (key === 'model-open') body += modelBillingDetails();
    const waiting = screen.actor === 'setup' || state.operation || key.endsWith('-wait') || key === 'windows';
    // Browser hand-offs: say exactly what to click, and that Setup carries on by itself.
    const guide = guideCard(key, screen.previewPictures, key.endsWith('-wait') || (!!state.operation && key !== 'claude-open'),
      state.assisted ? '' : screen.next === sharingLine ? sharingLine : '');
    if (guide) body = guide + body;
    if ((!waiting || key === 'claude-check-failed' || key === 'claude-failed') && !/class="primary[ "]/.test(body))
      body += `<div class="actions">${button('Get help', 'help-panel', 'primary', 'button', !state.boot)}</div>`;
    const publisherBlocked = key === 'windows.ready' && !state.pending.context.publisherVerified;
    const modelVerified = key === 'model-wait' && state.modelState === 'verified';
    // windows.ready shows its one still picture inline (promptBody), not as a gallery beside the form.
    // One column on every screen: pictures sit inside the card that uses them, never in an empty side column.
    const pictures = key === 'windows.ready' || key === 'model.choice' || guide || publisherBlocked || modelVerified ? '' :
      global.SetupPopupLoops?.markup(key, screen.previewPictures);
    const extraGuide = key === 'model-open' || key === 'model-wait' ? handoffGuide(key) : '';
    if (pictures || (extraGuide && !modelVerified)) body += `<div class="inline-peek handoff-visual">${pictures}${modelVerified ? '' : extraGuide}</div>`;
    const visual = sideGuide(state, key, activeWork);
    const error = state.error ? errorCopy[state.error] : '';
    const instruction = instructionFor(state, screen);
    // The Windows picture appears right before the real prompt, and only once the publisher is checked.
    const windowsNext = key === 'windows.ready' && state.pending?.context?.publisherVerified ?
      global.SetupPopupLoops?.still?.('windows', windowsNextLine) ?? '' : '';
    // No collapsed "What happens next" / "Browser help" links: the card on screen already says it.
    if (key === 'windows.ready' && !publisherBlocked) body += global.SetupPopupLoops?.walkthrough?.(screen.previewPictures) ?? '';
    const doneMark = key === 'finish' ? finishMark(celebrate) : '';
    const content = screenFrame(`${doneMark}<div class="screen-top"><p id="actor" class="actor">${escape(actor(state, screen))}</p>` +
      `<p class="step-time">${escape(screen.stage)} · ${escape(screen.time)}</p></div>` +
      `<h1 id="screen-title" tabindex="-1">${escape(screen.title)}</h1><p id="screen-instruction" class="essential">${escape(instruction)}</p>${windowsNext}` +
      `<p id="form-error" class="error" role="alert" tabindex="-1"${error ? '' : ' hidden'}>${escape(error)}</p>` +
      `${body}${preworkPanel(state)}` +
      `<p id="submission-status" class="detail" role="status">${escape(submissionStatus(state))}</p>`, visual);
    return activeWork ? `<div class="work-page">${content}</div>` :
      key === 'finish' ? `<div class="finish-page${celebrate ? ' celebrate' : ''}">${content}</div>` : content;
  }

  const workArt = '<div class="work-art" aria-hidden="true"><span><i></i><i></i><i></i></span></div>';
  const calmMark = icon => '<div class="calm-mark" aria-hidden="true">' + icon + '</div>';
  function sideGuide(state, key, work) {
    if (work?.taskGroup === 'preparation')
      return '<div class="device-card">' + workArt +
        '<div class="pc-guide"><strong>What you may see</strong>' +
        '<figure class="permission-example"><figcaption>Windows · Example</figcaption>' +
        badge('passkey') + '<strong>Do you want to allow this app to make changes to your device?</strong>' +
        '<span>Check the app name and publisher</span></figure>' +
        text('If a tool needs permission, Setup will show you what to check before Windows asks.', 'detail') +
        text('Keep this PC plugged in and online.', 'detail') + '</div></div>';
    if (key === 'choices' && state.collection.step === 3)
      return '<section class="scost"><h2>What reading costs</h2><dl>' +
        '<div><dt>Photo or image</dt><dd>About ⅓¢ each</dd></div>' +
        '<div><dt>Scanned PDF</dt><dd>About ⅓¢ a page</dd></div>' +
        '<div><dt>PDF with text</dt><dd>No scan charge</dd></div></dl>' +
        text('For example, 1,000 scanned pages cost about $2 to $4.', 'detail') +
        details('How we got this estimate', text('Allow about $0.0015 to $0.0039 per page. Cloudflare usage depends on how much text each page contains. A photo counts as one page.')) + '</section>';
    if (key === 'creation.approve' && state.approvedChoices &&
        (state.approvedChoices.folderSelection?.mode === 'skip' || (state.selectedFolder &&
         state.selectedFolder.selectionId === state.approvedChoices.folderSelection?.selectionId)))
      return '<section class="review-choice"><h2>What you chose</h2>' + review(state, {choices:state.approvedChoices}) + '</section>';
    if (key === 'retry.record' || key === 'retry.proof') return illustrations.pause;
    return '';
  }

  function screenFrame(content, visual, label = 'What you’ll see') {
    return `<div class="screen-frame"><div class="screen-content">${content}</div>${visual ?
      `<aside class="handoff-visual" aria-label="${label}">${visual}</aside>` : ''}</div>`;
  }

  // Welcome follows the approved v13/v15 first screen: one calm column, a time
  // pill, one clear action and a short plain-language outline beside it.
  const windowsNextLine = 'Click Yes.';
  const clockIcon = '<svg class="welcome-time-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">' +
    '<circle cx="10" cy="10" r="7.25" stroke="currentColor" stroke-width="1.6"/>' +
    '<path d="M10 6v4.2l2.8 1.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function welcomeFrame({ title, time, instruction, instructionRole = '', actions = '', more = '', error = '', status = '', state }) {
    const steps = trustPanel(state, true);
    const footer = '<ul class="trust"><li>' + lock + 'Stored in your own private, secure database. You own your data.</li>' +
      '<li>' + shield + 'We never see your passwords.</li><li>' + fingerprint +
      'Locked with your PIN, face or fingerprint.' + '</li></ul>';
    return '<div class="welcome-page">' + screenFrame('<p id="actor" class="sr-only">Your turn</p>' +
      '<div class="welcome-hero"><div class="welcome-lead">' +
      `<h1 id="screen-title" tabindex="-1">${escape(title)}</h1>` +
      (time ? `<p class="welcome-time">${clockIcon}<span>${escape(time)}</span></p>` : '') +
      (instruction ? `<p id="screen-instruction" class="essential welcome-instruction"${instructionRole ? ` role="${instructionRole}"` : ''}>${escape(instruction)}</p>` : '') +
      `<p id="form-error" class="error" role="alert" tabindex="-1"${error ? '' : ' hidden'}>${escape(error)}</p>` +
      actions + (more ? `<div class="welcome-more">${more}</div>` : '') + `</div>${steps}</div>` + footer +
      `<p id="submission-status" class="detail" role="status">${escape(status)}</p>`, '') + '</div>';
  }

  // Keep per-screen instructions inert until Get help opens.
  const stepHelp = content => content ? '<template data-step-help>' + content + '</template>' : '';
  function welcomeBefore(state, screen) {
    const ready = state.boot.readiness;
    const scope = state.pending?.context.scopeDigest ?? state.welcomeScope;
    return stepHelp(details('Before you start', list([
      'Have your sign-ins, your phone and your Windows PIN handy.',
      'Keep this PC plugged in and online.',
      'Your Brain needs a paid Cloudflare plan. It is $5 a month.',
      'You’ll see every cost before anything is made.'
    ])) + details('What Setup will add', text(screen.now) +
      (scope ? text(getDisclosure(state, scope), 'detail') : '') + ready.welcomeCosts.map(line => text(line)).join('') +
      (screen.preparationNote ? text(screen.preparationNote) : '') +
      text('Have your sign-ins, payment card, verification phone and Windows Hello PIN ready. Use the Cloudflare account that will own your Brain. A paid plan is required.') +
      text('If a Windows warning appears, check the installer source and publisher.') +
      text('You can create accounts during Setup. On a work-managed PC, arrange administrator permission. Bank approval and connection are separate.')));
  }

  function welcomePage(state, catalogue) {
    const screen = catalogue['setup.welcome'];
    const ready = state.boot.readiness;
    // Released only with proved readiness; a visible quiet action, never inside a closed disclosure.
    const certificate = ready.publisherVerified && ready.insuranceVerified && ready.certificateNoteVersion ?
      button('Request certificate', 'certificate', 'quiet') : '';
    return welcomeFrame({ state, title: screen.title, time: screen.time,
      actions: welcomeActions(state), error: state.error ? errorCopy[state.error] : '', status: submissionStatus(state),
      more: certificate }) + welcomeBefore(state, screen);
  }

  const cloudflareRetryCopy = Object.freeze({
    cancelled: 'Sign-in was cancelled. When you are ready, sign in again.',
    'timed-out': 'Sign-in timed out. Open a new sign-in and choose Allow before it expires.',
    'callback-port-in-use': 'Another sign-in may already be open. Close any other Cloudflare sign-in and try again.',
    'wrong-account': 'Sign in again and choose the Cloudflare login that can access the account for your Brain. If your browser keeps using the previous login, switch accounts in Cloudflare.',
    failed: 'Setup could not verify the Cloudflare sign-in. Try again or open the help note.',
  });

  function submissionStatus(state) {
    if (remoteOpen(state)) return remoteStatus(state);
    if (state.sent && state.submitted?.action === 'open' && state.pending?.key === 'passkey.start')
      return "Opening your Brain's sign-in page in your browser... This can take up to 30 seconds the first time.";
    if (state.sent && state.submitted?.action === 'open' && state.pending?.key === 'google.choice' ||
        state.reconnect === 'google' || state.openRequested && state.operations.some(item => item.operation === state.openRequested && item.provider === 'google'))
      return 'Opening Google sign-in in your browser... This can take up to 30 seconds the first time.';
    if (state.providerFeedback?.outcome === 'failed') return 'That action did not finish. Try again or copy the link to a browser on this PC.';
    if (state.providerFeedback?.outcome === 'done') return { open: 'Browser launch requested. Finish sign-in there.',
      'copy-link': 'Link copied. Paste it into a browser on this PC.', reopen: 'Browser launch requested again.', cancel: 'Cancellation requested. Waiting for Setup to confirm.' }[state.providerFeedback.action];
    if (state.reconnect) return state.reconnect === 'claude' ? 'Opening Claude setup…' : "Opening your Brain's sign-in page in your browser... This can take up to 30 seconds the first time.";
    return state.sent ? 'Waiting for Setup to confirm your choice.' : state.collection?.submitted && state.view === 'choices' && !state.pending ?
      'Waiting for the current review.' : state.openRequested ? 'Waiting for Setup to open this step.' : '';
  }

  const helpStates = Object.freeze({ draft: '', sending: 'Sending your help note…',
    accepted: 'Delivery is unconfirmed. Your note is available to copy.', pending: 'Delivery is unconfirmed. Your note is available to copy.',
    delivered: 'Help note sent.', failed: 'Setup could not send your help note.',
    offline: 'Setup could not reach the help service.' });

  function helpButton(state) {
    const help = state.help;
    if (help?.state === 'sending') return 'Sending…';
    if (help?.state === 'delivered') return 'Sent';
    if (['failed', 'offline'].includes(help?.state)) return 'Try again';
    if (['accepted', 'pending'].includes(help?.state)) return 'Delivery unconfirmed';
    return help?.certificate ? 'Send request' : 'Send help note';
  }

  // 18r: "Setup needs attention" only when Setup actually stopped or paused with a problem;
  // Get help opened by the owner at any other time is a plain offer of help.
  const stoppedViews = new Set(['paused', 'native-recovery', 'provider-paused', 'help.send', 'claude-failed', 'claude-check-failed',
    'claude-timeout', 'plan-stop', 'first-files-stop']);
  const helpProblem = state => !!state.fault || stoppedViews.has(viewKey(state));

  function renderHelp(state) {
    const current = state.help;
    if (!current?.open) return '';
    const problem = helpProblem(state);
    const locked = ['sending', 'delivered', 'accepted', 'pending'].includes(current.state);
    const status = current.copied === true ? 'Note copied.' : current.copied === false ?
      'Could not copy the details. Try again or email the reference.' : helpStates[current.state];
    const sent = current.state === 'delivered';
    const team = '<div class="team-contact"><span aria-hidden="true">J</span><span aria-hidden="true">J</span>' +
      '<p><strong>James and Jay</strong><br>The Financial Brain team</p></div>';
    return (sent ? '<div class="done-mark" aria-hidden="true">' + checkMark + '</div>' : calmMark(illustrations.support)) +
      `<h1 id="help-title" tabindex="-1">${sent ? 'Sent!' : current.certificate ? 'Request certificate' : problem ? 'Setup needs attention' : 'How can we help?'}</h1>` +
      (sent ? text('We’ll email you within one business day.') : text(current.certificate ? 'Request the current insurance certificate from the Financial Brain team.' : problem ?
        'The note includes the Setup and Windows versions and where Setup paused.' :
        'Send a note to the Financial Brain team. It includes the Setup and Windows versions and the step you are on.') + team) +
      `<section id="step-help"></section><form data-form="help" novalidate><p id="help-error" role="alert" tabindex="-1"${current.error ? '' : ' hidden'}>` +
      `${current.error ? 'Enter an email address where we can reply.' : ''}</p>` +
      input('replyTo', 'Where should we reply?', current.replyTo,
        `type="email" required maxlength="254" placeholder="name@example.com" aria-describedby="reply-hint"${locked ? ' readonly' : ''}`) +
      `<p id="reply-hint" class="detail">We’ll reply within one business day.</p>` +
      (!sent && !current.certificate ? details('See what we’ll send',list(['The step you’re on', 'Your Setup and Windows versions', 'Your reply address'])) : '') +
      `<div class="actions">${sent ? '' : button(helpButton(state), 'send-help', 'primary', 'submit', locked)}` +
      `${button(sent ? 'Back to Setup' : 'Cancel', 'help-close', sent ? 'primary' : 'quiet', 'button', current.state === 'sending')}</div></form>` +
      `<p id="help-status" role="status" tabindex="-1"${status ? '' : ' hidden'}>${escape(status)}</p>` +
      (current.note ? `<div class="help-note-header">` +
        `<label class="field" for="help-note">Email this note to help@financialbrain.ai</label>` +
        `${button('Copy technical details for support', 'copy-help', 'secondary')}</div><textarea id="help-note" rows="4" readonly>${escape(current.note)}</textarea>` : '') +
      // Support tools (founder 12-02 items 9 and 11): only here, never in the header or footer.
      '<details class="help-team"><summary id="help-team-title">For the Financial Brain team</summary>' +
      '<p class="detail">Use these only if the team asks you to.</p><div class="actions">' +
      (state.trustRows ? trustPanel(state) : '') +
      '<button id="open-folder" class="secondary" type="button" data-action="setup-open-folder">Open Setup folder</button></div></details>';
  }

  function elapsed(milliseconds) {
    const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
    return `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
  }

  function timing(state, catalogue) {
    if (state.now === null || state.stageTick === null || !state.lease) return { elapsed: '', work: '', liveness: '' };
    const screen = workScreen(state, catalogue);
    const started = screen && screen === catalogue?.workScreens?.[state.engineWork?.step] ?
      state.engineWork?.startedAt ?? state.stageTick : state.stageTick;
    const duration = Math.max(0, state.now - started);
    const overdue = !!screen && duration > screen.maxMinutes * 60000;
    const shown = screen ?? (catalogue?.actor ? catalogue : catalogue?.[viewKey(state)] ?? catalogue?.paused);
    const working = shown?.actor === 'setup' || (viewKey(state) === 'model-wait' && state.modelState === 'verified');
    // Heartbeat age stays available internally. Owner copy follows the rendered actor.
    const diagnostic = state.heartbeat === null ? 'Waiting for Setup to respond' : state.now - state.heartbeat.seenAt > 15000 ?
      'Setup status is out of date. Keep this window open.' : 'Setup is responding';

    return { elapsed: `Elapsed ${elapsed(duration)}`,
      work: state.work === null ? 'Waiting for a work update' : `Last work update ${elapsed(state.now - state.work.seenAt)} ago`,
      liveness: !catalogue ? diagnostic : !working ? '' : overdue ?
        'This is taking longer than usual. Keep Setup open and choose Get help.' : screen ?
          (state.heartbeat === null || state.now - state.heartbeat.seenAt > 15000 ?
            'Keep Setup open. Your next step will appear here.' : 'Setup is responding') :
          'Still working. This is normal.', overdue };
  }

  // Item 7: no elapsed timer on short steps (usually two minutes or less). If a short step runs
  // past its usual time, the page still shows "taking longer than usual", just without a clock.
  const shortTime = /^(?:A few|Under a minute|About 1|About 2|Usually 1[–-]2|Takes a few)/;
  function shortStep(state, catalogue) {
    const work = workScreen(state, catalogue);
    if (work) return work.maxMinutes <= 2;
    const shown = catalogue?.[viewKey(state)];
    return !!shown && shortTime.test(shown.time ?? '');
  }

  function suggestSlug(value) {
    if (!name(value)) return '';
    const suggestion = value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41).replace(/-+$/g, '');
    return slug(suggestion) ? suggestion : '';
  }

  const validAnthropicMemoryKey = value => typeof value === 'string' && value.length >= 20 && value.length <= 2048 &&
    /^sk-ant-[\x21-\x7e]+$/.test(value) && !/^sk-ant-(?:admin|oat)/.test(value);
  const api = { needsFullForm, validAnthropicMemoryKey, initial, reduce, render, renderHelp, timing, actionMessage, submission, submissionStatus, viewKey, actor,
    errorCopy, errorSelectors, helpStates, helpButton, helpProblem, instructionFor, suggestSlug, providerStatus, browserStep, browserFallback, screenFrame, handoffGuide, workScreen,
    bankInputError, welcomeFrame, windowsNextLine, guideCard, guideGroup, waitCard, trustLine, bankLine, checkMark, shortStep,
    trustPanel, finishContent, finishQuestions, onboardingUrl, finishMark, celebrateTitle, celebrateLine, remoteTitle, remoteOfferLine, remoteLine, remotePlanLine, quickbooksTitle, quickbooksOfferLine };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (global.document) global.SetupForms = api;
})(typeof window === 'object' ? window : globalThis);
