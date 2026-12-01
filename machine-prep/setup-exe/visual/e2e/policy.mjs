// No browser, account, network or installer bridge access. Decisions consume the
// real UI Automation snapshot; PowerShell invokes only those visible controls.
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const flow = JSON.parse(readFileSync(new URL('../ui/flow.json', import.meta.url), 'utf8'));
const titles = new Set([...Object.values(flow.solo), ...Object.values(flow.screens)].map(s => s.title));
const nativeTitles = ['Choose one folder', 'Setup needs attention', 'Setup is working'];
export function screenTitle(snapshot) {
  const visible = snapshot.elements.filter(e => !e.offscreen);
  if (visible.some(e => e.type === 'Tree' && e.name === 'Folders')) return 'Choose one folder';
  const heading = snapshot.elements.find(e => e.id === 'screen-title');
  return heading?.name || visible.find(e => titles.has(e.name) || nativeTitles.includes(e.name))?.name ||
    snapshot.elements.find(e => titles.has(e.name))?.name ||
    'Waiting for accessible Setup screen';
}

export function decide(snapshot, state) {
  const title = screenTitle(snapshot);
  // Off-screen controls remain actionable through UIA's scroll patterns. They
  // are revealed on the desktop before any click, select or field edit.
  const available = snapshot.elements.map((e, index) => ({ ...e, index })).filter(e => e.enabled);
  const find = (type, name) => available.find(e => e.type === type && e.name === name);
  const click = (name, kind = 'click') => {
    const e = find('Button', name);
    return e ? { kind, name, index: e.index } : { kind: 'wait', reason: 'CONTROL_NOT_AVAILABLE' };
  };
  const select = name => {
    const e = find('RadioButton', name);
    return !e ? { kind: 'wait', reason: 'RADIO_NOT_AVAILABLE' } :
      e.selected ? null : { kind: 'select', name, index: e.index };
  };
  const fill = (id, name, value) => {
    const e = available.find(e => e.type === 'Edit' && (e.id === id || e.name === name));
    return !e ? { kind: 'wait', reason: 'FIELD_NOT_AVAILABLE' } :
      e.value === value ? null : { kind: 'fill', name, value, index: e.index };
  };
  if (title === 'Sign in to Cloudflare') {
    const action = click('Sign in to Cloudflare', 'stop');
    return action.kind === 'stop' && snapshot.elements[action.index].offscreen ? { ...action, kind: 'reveal' } : action;
  }
  if (title === 'Choose one folder') return { kind: 'folder' };
  if (title === 'Choose your options') {
    for (const action of [fill('displayName', 'Brain name', state.brainName), fill('slug', 'Short name', state.slug),
      select('Use a folder'), select('No'), select('Claude by Anthropic (recommended)')]) {
      if (action) return action;
    }
    if (!state.folderPicked) return click('Choose folder');
    if (!snapshot.elements.some(e => !e.offscreen && e.name.includes(state.folderName)))
      return { kind: 'wait', reason: 'SYNTHETIC_FOLDER_NOT_VISIBLE' };
    return click('Review choices');
  }
  const approvals = {
    'Set up your Brain': 'Start setup', 'Review your choices': 'Use these choices',
    'Check the Windows prompt': 'Open Windows prompt', 'Include this folder?': 'Include this folder',
    'Choose your business folder': state.folderPicked ? 'Use this folder' : 'Choose folder',
    'Choose how to sign in': 'Set up later', 'Check Claude': 'Continue',
  };
  if (approvals[title]) return click(approvals[title]);
  if (['Name your Brain', 'Choose a short name'].includes(title)) {
    const name = title === 'Name your Brain';
    return fill(name ? 'displayName' : 'slug', name ? 'Brain name' : 'Short name', name ? state.brainName : state.slug) || click('Use this name');
  }
  if (title === 'Read scanned PDFs?') return select('No') || click('Save choice');
  if (['Claude not connected yet', 'Finish Claude sign-in', 'Claude checkup could not finish', 'Claude sign-in took too long',
    'The sign-in was interrupted'].includes(title)) return click('Continue without it');
  // The rehearsal must never consent to resource creation, key entry, a plan
  // purchase or sign-in. Encountering these before the measured handoff fails.
  if (['Create your Brain here?', 'Choose your Cloudflare account', 'Confirm your Cloudflare account', 'Does this account show Paid?',
    'Check your Cloudflare plan', 'Set up Claude by Anthropic', 'Your Brain is ready'].includes(title))
    return { kind: 'blocked', reason: 'UNEXPECTED_ACCOUNT_OR_POST_AUTH_SCREEN' };
  return { kind: 'wait', reason: 'WAITING_FOR_SCREEN_CHANGE' };
}

export function screenStalled(screen, nowMs) { return nowMs - screen.enteredMs > 120000; }

export function oauthVerdict({ clickAttempted, baseline, samples }) {
  let processesExamined = 0;
  const fresh = [];
  const old = new Set(baseline.map(p => `${p.pid}:${p.created}`));
  for (const sample of samples) for (const p of sample.processes) {
    processesExamined++;
    if (old.has(`${p.pid}:${p.created}`) || !/^(?:msedge|chrome|firefox|brave|opera)\.exe$/i.test(p.name)) continue;
    try {
      const url = new URL(p.oauthUrl);
      if (url.protocol === 'https:' && url.hostname === 'dash.cloudflare.com' && !url.username && !url.password &&
        !url.port && /^\/oauth(?:2)?(?:\/|$)/.test(url.pathname)) fresh.push(p);
    } catch { /* A browser without a command-line OAuth URL is insufficient evidence. */ }
  }
  const observedMs = Math.max(0, ...samples.map(s => s.elapsedMs));
  return { status: clickAttempted && observedMs >= 30000 && fresh.length > 0 ? 'PASS' : 'FAIL',
    clickAttempted: !!clickAttempted, observedMs, samplesObserved: samples.length, processesExamined,
    browser: fresh[0] || null,
    wranglerProcessObserved: samples.some(s => s.processes.some(p => p.wranglerCandidate === true)),
    newLocalhostListenerObserved: samples.some(s => s.listeners.length > 0),
    reason: !clickAttempted ? 'CLICK_NOT_REACHED' : observedMs < 30000 ? 'OBSERVATION_INCOMPLETE' :
      fresh.length ? 'NEW_BROWSER_WITH_CLOUDFLARE_OAUTH_COMMAND_LINE' : 'NO_NEW_BROWSER_WITH_CLOUDFLARE_OAUTH_COMMAND_LINE' };
}

export function resumeVerdict(evidence) {
  return { ...evidence, checked: true, status: evidence.observed && evidence.closed && evidence.newPid > 0 &&
    evidence.newPid !== evidence.oldPid && evidence.expectedTitle === evidence.actualTitle && evidence.actionable ? 'PASS' : 'FAIL' };
}

// Evidence is measured by the standard-user Windows worker, never inferred from
// an administrator-group check or a screenshot file's existence.
export function calibrationVerdict(e) {
  const checked = true;
  const identity = typeof e.expectedSid === 'string' && /^S-1-5-21-/.test(e.expectedSid) &&
    e.sid === e.expectedSid && e.integrityRid === 8192 && e.administrator === false &&
    Number.isInteger(e.session) && e.session > 0 && e.session === e.expectedSession;
  const desktop = String(e.station).toLowerCase() === 'winsta0' &&
    String(e.desktop).toLowerCase() === 'default' && String(e.inputDesktop).toLowerCase() === 'default';
  const uia = typeof e.nonce === 'string' && e.nonce.length > 0 &&
    e.beforeName === `Before ${e.nonce}` && e.afterName === `After ${e.nonce}` &&
    e.invokeCount === 1 && e.readbackCount >= 2 && Number.isInteger(e.driverPid) && e.driverPid > 0 &&
    Number.isInteger(e.windowPid) && e.windowPid > 0 && e.windowPid !== e.driverPid;
  const pixels = /^[a-f0-9]{64}$/.test(e.beforeHash) && /^[a-f0-9]{64}$/.test(e.afterHash) &&
    e.beforeHash !== e.afterHash && e.beforeColor === true && e.afterColor === true &&
    Number.isFinite(e.beforeMs) && e.beforeMs >= 0 && e.invokedMs >= e.beforeMs && e.afterMs > e.invokedMs;
  return { ...e, checked, status: identity && desktop && uia && pixels ? 'PASS' : 'FAIL' };
}

export function summarize(events) {
  const end = events.findLast(e => e.type === 'end')?.atMs ?? events.at(-1)?.atMs ?? 0;
  const entries = events.filter(e => e.type === 'screen');
  const screens = entries.map((s, i) => ({ ...s, seconds: Math.round(((entries[i + 1]?.atMs ?? end) - s.atMs) / 10) / 100 }));
  const cloudflare = events.findLast(e => e.type === 'oauth')?.result ?? { status: 'NOT_REACHED' };
  const resume = events.findLast(e => e.type === 'resume')?.result ?? { status: 'NOT_REACHED' };
  const calibration = calibrationVerdict(events.findLast(e => e.type === 'calibration')?.result ?? {});
  const stop = events.findLast(e => e.type === 'stop')?.result ?? { status: 'NOT_REACHED' };
  const failures = events.filter(e => e.type === 'failure').map(e => e.code);
  const calibrationIndex = events.findLastIndex(e => e.type === 'calibration');
  const launchIndex = events.findIndex(e => e.type === 'launch');
  const calibratedBeforeLaunch = calibrationIndex >= 0 && launchIndex > calibrationIndex;
  const status = events.some(e => e.type === 'complete') && screens.length > 0 && failures.length === 0 &&
    screens.every(s => s.seconds <= 120) && calibratedBeforeLaunch && calibration.status === 'PASS' &&
    stop.status === 'PASS' && stop.title === 'Sign in to Cloudflare' && stop.buttonEnabled === true && stop.buttonVisible === true && stop.clickAttempted === false ? 'PASS' : 'FAIL';
  return { schema: 1, status, automation: 'Windows UI Automation (launcher clears WebView2 debugging environment)',
    screens, calibration, stop, cloudflare, resume, failures, events };
}

export function finalize(output) {
  const journal = join(output, 'events.ndjson');
  const events = [];
  if (existsSync(journal)) for (const line of readFileSync(journal, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)) {
    try { events.push(JSON.parse(line)); }
    catch { events.push({ type: 'failure', atMs: events.at(-1)?.atMs ?? 0, code: 'E2E_PARTIAL_OR_INVALID_EVENT_RECORD' }); }
  }
  const result = summarize(events);
  const required = ['contact-sheet.png', 'video.mp4', 'video-probe.json', 'build.json', 'logs/inventory.json',
    'oauth-evidence.json', 'resume-evidence.json', 'stop-evidence.json', 'desktop-token.json', 'setup-token.json',
    'calibration.json', 'screenshots/calibration-before-button.png', 'screenshots/calibration-after-button.png'];
  for (const event of events.filter(e => e.type === 'screen' || e.type === 'capture')) {
    if (!event.window || !event.page) result.failures.push('E2E_SCREEN_CAPTURE_PAIR_MISSING');
    else required.push(event.window, event.page);
  }
  for (const name of new Set(required)) {
    if (!/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(name) || name.includes('..')) {
      result.failures.push('E2E_INVALID_ARTIFACT_PATH'); continue;
    }
    const path = join(output, name);
    if (!existsSync(path) || statSync(path).size === 0) {
      result.failures.push(`E2E_MISSING_ARTIFACT:${name}`); continue;
    }
    if (name.endsWith('.png')) {
      const bytes = readFileSync(path);
      if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        bytes.readUInt32BE(16) === 0 || bytes.readUInt32BE(20) === 0) result.failures.push(`E2E_INVALID_PNG:${name}`);
    }
  }
  try {
    const calibration = JSON.parse(readFileSync(join(output, 'calibration.json'), 'utf8').replace(/^\uFEFF/, ''));
    const measured = calibrationVerdict(calibration);
    if (measured.status !== 'PASS' || measured.afterHash !== result.calibration.afterHash ||
      measured.nonce !== result.calibration.nonce) result.failures.push('E2E_CALIBRATION_EVIDENCE_INVALID');
    for (const [name, hash] of [['screenshots/calibration-before-button.png', measured.beforeHash],
      ['screenshots/calibration-after-button.png', measured.afterHash]]) {
      if (createHash('sha256').update(readFileSync(join(output, name))).digest('hex') !== hash)
        result.failures.push('E2E_CALIBRATION_CAPTURE_HASH_MISMATCH');
    }
    const stop = JSON.parse(readFileSync(join(output, 'stop-evidence.json'), 'utf8'));
    if (stop.title !== result.stop.title || stop.buttonEnabled !== true || stop.buttonVisible !== true ||
      stop.clickAttempted !== false || stop.setupPid !== result.stop.setupPid)
      result.failures.push('E2E_STOP_EVIDENCE_MISMATCH');
    const driver = JSON.parse(readFileSync(join(output, 'desktop-token.json'), 'utf8'));
    const setup = JSON.parse(readFileSync(join(output, 'setup-token.json'), 'utf8'));
    if (driver.sid !== measured.sid || setup.sid !== measured.sid || setup.integrityRid !== 8192 ||
      driver.integrityRid !== 8192 || setup.session !== measured.session || setup.pid <= 0 ||
      setup.pid !== result.stop.setupPid) result.failures.push('E2E_TOKEN_EVIDENCE_MISMATCH');
  } catch { result.failures.push('E2E_NATIVE_EVIDENCE_MISSING_OR_INVALID'); }
  if (result.failures.length > 0) result.status = 'FAIL';
  writeFileSync(join(output, 'timings.json'), `${JSON.stringify(result, null, 2)}\n`);
  const cell = value => String(value ?? '').replace(/[|\r\n]/g, ' ');
  const rows = ['# Visual installer rehearsal', '', `Result: **${result.status}**`, '',
    `Standard-user desktop calibration: **${result.calibration.status}**`,
    `Stop at Cloudflare sign-in screen: **${result.stop.status}**`,
    `Cloudflare browser launch (outside this run): **${result.cloudflare.status}**`, `Resume at the same screen: **${result.resume.status}**`, '',
    '[Contact sheet](contact-sheet.png) · [Desktop video](video.mp4) · [Timings and evidence](timings.json)', '',
    '| Screen | Seconds | Window | Visible page or native panel |', '| --- | ---: | --- | --- |',
    ...result.screens.map(s => `| ${cell(s.title)} | ${s.seconds.toFixed(2)} | ${s.window ? `[PNG](${s.window})` : 'missing'} | ${s.page ? `[PNG](${s.page})` : 'missing'} |`), '',
    ...result.failures.map(code => `FAIL: ${cell(code)}`), '',
    'The EXE runs normally, without fixture modes or synthetic bridge messages. Only the local files are synthetic.',
    'This run stops before invoking Cloudflare sign-in. OAuth and resume files are explicit NOT_RUN receipts.',
    'UI Automation captures the visible page area. Calibration requires a UIA label change, red-to-green pixels and different SHA-256 captures.',
    'No account access, consent, deployment, provisioning, ingestion, answer accuracy or release acceptance is proven.',
    'A hosted desktop is not proof of SmartScreen, UAC on a standard-user PC, Hello hardware or an actual owner account.', ''];
  writeFileSync(join(output, 'SUMMARY.md'), rows.join('\n'));
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, a, b] = process.argv.slice(2);
  const read = p => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  if (command === 'decide') {
    const snapshot = read(a);
    const state = read(b);
    const title = screenTitle(snapshot);
    process.stdout.write(JSON.stringify({ title, action: decide(snapshot, state),
      stalled: title === state.lastTitle && screenStalled({ enteredMs: state.enteredMs }, state.nowMs) }));
  } else if (command === 'calibration') {
    process.stdout.write(JSON.stringify(calibrationVerdict(read(a))));
  } else if (command === 'oauth' || command === 'resume') {
    process.stdout.write(JSON.stringify(command === 'oauth' ? oauthVerdict(read(a)) : resumeVerdict(read(a))));
  } else if (command === 'finalize') {
    const result = finalize(a);
    process.stdout.write(`${result.status}\n`);
    process.exitCode = result.status === 'PASS' ? 0 : 1;
  } else throw new Error('EXPECTED_DECIDE_OR_FINALIZE');
}
