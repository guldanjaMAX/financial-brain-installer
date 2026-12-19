/* Version 1 progress validation and the trusted WebView page adapter. */
(function (global) {
  'use strict';

  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

  function stepsFor(flow) {
    return flow.steps.concat(flow.recordSteps);
  }

  function validate(flow, event) {
    if (!flow || !event || !Object.hasOwn(flow.screens, event.step)) return false;
    const fields = ['protocol', 'seq', 'id', 'phase', 'step', 'minutes', 'state', 'message', 'completed', 'actions'];
    if (Object.keys(event).length !== fields.length || Object.keys(event).some(key => !fields.includes(key))) return false;
    const screen = flow.screens[event.step];
    return event.protocol === 1 && Number.isSafeInteger(event.seq) && event.seq > 0 &&
      typeof event.id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(event.id) &&
      event.phase === screen.phase && event.state === screen.state &&
      (event.minutes === null || (Number.isSafeInteger(event.minutes) && event.minutes > 0 && event.minutes <= 240)) &&
      event.message === screen.message && JSON.stringify(event.actions) === JSON.stringify(screen.actions) &&
      Array.isArray(event.completed) && new Set(event.completed).size === event.completed.length &&
      event.completed.every(id => screen.allowedCompleted.includes(id)) &&
      (!screen.requiresAllCompleted || (screen.recordProgress ? stepsFor(flow) : flow.steps)
        .every(step => event.completed.includes(step.id)));
  }

  function reduce(flow, current, next) {
    return validate(flow, next) && next.seq === (current ? current.seq + 1 : 1) &&
      (!current || current.completed.every(id => next.completed.includes(id))) ? next : current;
  }

  function action(event, name) {
    return event && event.actions.includes(name) ? { type: 'action', id: event.id, seq: event.seq, action: name } : null;
  }

  function stepTime(stage, time) {
    return `<p class="step-time"><span class="stage-label sr-only">${escape(stage)}</span>` +
      ` <span class="time-estimate">${escape(time)}</span></p>`;
  }

  function phaseFor(flow, progress, key, prepared, mode) {
    if (mode === 'preview' && Object.hasOwn(flow.screens, key)) return flow.screens[key].phase;
    if (key === 'resume-review' && prepared) return 1;
    return (
      /^(?:source[.-]|background$|await-answer$|answer\.|finish)/.test(key) ? 2 :
      /^(?:opening$|setup\.|choices|slug\.|folder\.|prepare$|windows|reboot-required$)/.test(key) ? 0 :
      /^(?:resume-review|resumed|network|paused|native-recovery|help\.send)$/.test(key) ? (progress?.phase ?? 0) : prepared ? 1 : 0);
  }

  const finishComplete = state => (global.SetupForms ?? require('./setup-forms.js')).finishComplete(state);

  // This is a count of checked milestones, never a clock or a percent of time.
  function journey(flow, progress, key, state, mode = 'joined') {
    const completed = new Set(progress?.completed ?? []);
    const checked = [0, 1].map(index => {
      const required = flow.steps.filter(step => step.phase === index);
      return required.length > 0 && required.every(step => completed.has(step.id));
    });
    let currentPhase = phaseFor(flow, progress, key, checked[0], mode);
    const engineScreen = flow.workScreens?.[state?.engineWork?.step];
    const engineWorking = mode === 'joined' && engineScreen && !state.fault && !state.pending && !state.operation &&
      ['opening', 'working', 'foreground-return', 'prepare', 'create', 'check', 'first-files', 'resume-review',
        'model-wait', 'claude-checking', 'resumed', 'source-status', 'background', 'await-answer'].includes(key);
    if (engineWorking) currentPhase = engineScreen.phase;
    // A real preparation event is still Step 1; a saved opening screen keeps its ticks.
    if (engineWorking && currentPhase === 0) checked[0] = checked[1] = false;
    if (engineWorking && currentPhase === 1 &&
        !flow.steps.filter(step => step.phase === 1).every(step => state.workDone?.includes(step.id)))
      checked[1] = false;
    // Reaching records includes approvals the owner explicitly chose to defer.
    // These are display ticks; final completion still needs the checked answer receipt.
    if (mode === 'joined' && checked[0] && !state?.fault && currentPhase === 2) checked[1] = true;
    if (mode === 'joined' && state?.proof?.type === 'installation-finish' &&
        (state.proof.connection === 'loading' || state.msRequested || state.msBusy ||
          (state.proof.google === 'pending' && state.msOperation!==state.proof.operation)))
      checked[1] = false;
    const final = mode === 'preview' ? !!flow.screens[key]?.requiresAllCompleted &&
      !!flow.screens[key]?.recordProgress && stepsFor(flow).every(step => completed.has(step.id)) :
      finishComplete(state);
    // An accepted Ready receipt supersedes missing or deferred earlier display
    // ticks, including on a cold resume. It never bypasses answer approval.
    if (mode === 'joined' && key === 'finish' && final) checked[0] = checked[1] = true;
    checked.push(!!final);
    const done = checked.filter(Boolean).length;
    const phase = Math.min(done, 2);
    return { phase, checked, done,
      label: `Step ${phase + 1} of 3` };
  }

  // One slim bar replaces the named stages. It moves with checked milestones
  // (weighted by each step's planning estimate), never with a clock, and reads
  // 100% only when the finish receipt is checked.
  function progressPercent(flow, progress, key, state, mode = 'joined') {
    const status = journey(flow, progress, key, state, mode);
    if (status.checked[2]) return 100;
    const completed = new Set([...(progress?.completed ?? []), ...(mode === 'joined' ? state?.workDone ?? [] : [])]);
    const steps = flow.steps ?? [];
    const total = steps.reduce((sum, step) => sum + (step.estimateMinutes || 0), 0) || 1;
    const done = steps.filter(step => completed.has(step.id)).reduce((sum, step) => sum + (step.estimateMinutes || 0), 0);
    const floor = [3, 34, 67][Math.min(status.done, 2)];
    const ceiling = key === 'finish' || /^(?:done|launcher-done)$/.test(key) ? 97 : 94;
    return Math.round(Math.min(ceiling, Math.max(floor, 3 + (done / total) * 88)));
  }

  function phaseMarkup(flow, progress, key, mode = 'joined', state = null) {
    const status = journey(flow, progress, key, state, mode);
    const phase = status.phase;
    return flow.copy.phases.map((label, index) => {
      const completed = status.checked[index];
      return `<li class="phase${index === phase ? ' active' : ''}${completed ? ' complete' : ''}"` +
        `${index === phase ? ' aria-current="step"' : ''}><span class="phase-circle" aria-hidden="true">${completed ? '✓' : index + 1}</span>` +
        `<span>${escape(label)}</span>${completed ? '<span class="sr-only">Completed</span>' : ''}</li>`;
    }).join('');
  }

  // Presentation only. Approval rules and all bridge messages stay in SetupForms.
  function present(html, screen, key) {
    const line = `<p class="step-time">${escape(screen.stage)} · ${escape(screen.time)}</p>`;
    const content = html.replace(line, stepTime(screen.stage, screen.time));
    const status = '<p id="live-work-status" class="detail work-status" aria-live="off" hidden></p>';
    return content.includes('<!--work-status-->') ? content.replace('<!--work-status-->', status) : content + status;
  }

  function presentationCatalogue(flow, progress, key) {
    const current = key === 'prepare' && progress && ['node', 'git', 'tool-claude', 'kit'].includes(progress.step) ?
      flow.screens[progress.step] : null;
    if (!current) return { ...flow.solo, workScreens: flow.workScreens };
    return { ...flow.solo, workScreens: flow.workScreens, prepare: { ...flow.solo.prepare, title: current.title,
      now: flow.solo.prepare.now, time: current.time, next: current.next } };
  }

  function render(flow, event) {
    if (!validate(flow, event)) throw new Error('EVENT_INVALID');
    const screen = flow.screens[event.step];
    const shown = flow.solo[screen.replacementKey];
    const message = shown?.now || event.message;
    const actor = { setup: 'Working', device: 'On your device' }[screen.actor] ?? 'Your turn';
    const actions = event.actions.map((name, index) =>
      `<button type="button" class="${index === 0 ? 'primary' : 'quiet'}" data-action="${escape(name)}">${escape(flow.copy[name])}</button>`).join('');
    // The rehearsal welcome shares the live welcome layout.
    if (event.step === 'welcome' && global.SetupForms?.welcomeFrame) {
      const forms = global.SetupForms;
      // Same button label as the live first screen ("Start setup"); the action names do not change.
      const start = flow.solo?.['setup.welcome']?.actions?.approve;
      const welcomeActions = event.actions.map((name, index) =>
        `<button type="button" class="${index === 0 ? 'primary' : 'quiet'}" data-action="${escape(name)}">${escape(index === 0 && start ? start : flow.copy[name])}</button>`).join('');
      return forms.welcomeFrame({ title: screen.title, time: screen.time, instruction: shown?.now ?? message, instructionRole: 'status',
        actions: welcomeActions ? `<div class="actions">${welcomeActions}</div>` : '',
        more: forms.welcomeMore(
          shown?.preparationNote ? `<details class="disclosure"><summary>Before you start</summary><p>${escape(shown.preparationNote)}</p></details>` : '') });
    }
    // The rehearsal "Check the Windows prompt" step shows the same still picture and line as the live one.
    const windowsNext = event.step === 'ready' ? global.SetupPopupLoops?.still?.('windows', global.SetupForms?.windowsNextLine ?? '') ?? '' : '';
    const forms = global.SetupForms;
    const waitCard = screen.actor === 'setup' && forms?.waitCard ? forms.waitCard({ time: screen.time,
      now: 'Setup is working. Nothing is needed from you.', away: !/^(?:A few|About 1|About 2)/.test(screen.time),
      rows: (() => {
        const rows = stepsFor(flow).filter(step => step.phase === event.phase);
        const current = rows.find(step => !event.completed.includes(step.id))?.id;
        return '<ul class="work-tasks" aria-label="Setup progress">' + rows.map(step => {
          const done = event.completed.includes(step.id), now = step.id === current;
          return `<li class="work-task${done ? ' complete' : now ? ' now' : ''}"${now ? ' aria-current="step"' : ''}>` +
            `<span class="work-dot" aria-hidden="true">${done ? forms.checkMark : ''}</span><span>${escape(step.label)}</span></li>`;
        }).join('') + '</ul>';
      })() }) : '';
    const guide = forms?.guideCard?.(event.step, screen.previewPictures, /-wait$/.test(event.step)) ?? '';
    const peek = windowsNext || guide || waitCard ? '' : global.SetupPopupLoops?.markup(event.step, screen.previewPictures) || forms?.handoffGuide(event.step) || '';
    const finish = event.step === 'done' && forms?.checkMark;
    // Rehearsal uses the same finish UI. Synthetic evidence stays local to preview mode.
    if (finish && forms.finishContent) {
      const operation = '0'.repeat(32), receipt = '1'.repeat(32);
      const fixture = { ...forms.initial(), view: 'finish', boot: {}, verifiedAnswer: receipt,
        operations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
        proof: { kind: 'finish', type: 'installation-finish', operation, hostname: 'cedar-family.example.com',
          files: 'indexed', fileCount: null, connection: 'verified', google: 'verified', answerReceipt: receipt } };
      return forms.render(fixture, flow.solo).replace(/data-action="([^"]+)"/g,
        'data-action="$1" data-preview="finish"');
    }
    const finishMarkup = '';
    const content = `<div class="screen-top"><p class="actor">${escape(actor)}</p>${stepTime(flow.copy.phases[event.phase], screen.time)}</div>` +
      `<h1 id="screen-title" tabindex="-1">${escape(screen.title)}</h1><p class="essential" role="status">${escape(message)}</p>` +
      `${windowsNext}${guide}${waitCard}${shown?.expect ? `<p class="welcome-expect detail">${escape(shown.expect)}</p>` : ''}${actions ? `<div class="actions">${actions}</div>` : ''}` +
      `${finishMarkup}${peek ? `<div class="inline-peek handoff-visual">${peek}</div>` : ''}`;
    // The rehearsal done screen only appears with every step complete, so it celebrates like the live finish.
    const page = forms?.screenFrame((finish ? forms.finishMark?.(true) ?? `<div class="done-mark" aria-hidden="true">${forms.checkMark}</div>` : '') +
      content, '') ?? content;
    return waitCard ? `<div class="work-page">${page}</div>` : finish ? `<div class="finish-page celebrate">${page}</div>` : page;
  }

  const hostTypes = new Set(['trust-status', 'setup-signature', 'claude-desktop', 'boot', 'event', 'hello-ack', 'prompt', 'consumed', 'lease-ready', 'status', 'heartbeat', 'claude-preparation',
    'provider-feedback', 'operation-open', 'operation-result', 'operations', 'disclosures', 'folder-services', 'folder-result', 'view', 'sources', 'source-receipts', 'answer-preview', 'finish-ready',
    'finish-local-claude-opened', 'finish-live-status', 'installation-finish', 'creation-restored', 'brain-open-result', 'bank-open-result', 'bank-keys-ready', 'bank-keys-progress', 'bank-keys-result', 'daily-repair-result', 'bank-browser-opening', 'connector-copy-result', 'claude-connectors-open-result', 'finish-reconnect-started', 'finish-reconnect-unavailable', 'finish-reconnect-complete', 'creation-timing',
    'help-browser', 'help-browser-copy-result', 'setup-browser-result', 'setup-browser-copy-result', 'local-clients', 'browser-launch', 'claude-attempt', 'help-result', 'help-copy-result', 'host-lost', 'prework-offer', 'cloudflare-upgrade-unavailable', 'retry-draft', 'saved-choices-warning', 'saved-progress', 'setup-update-progress', 'microsoft-result', 'daily-folder-result']);

  function flowValid(flow, catalogue) {
    return flow?.schema === 1 && flow.screens && flow.solo?.paused && Array.isArray(flow.engineEmits) &&
      Array.isArray(flow.steps) && Array.isArray(flow.recordSteps) &&
      flow.steps.every(step => typeof step?.id === 'string' && typeof step.label === 'string') &&
      flow.engineEmits.every(key => Object.hasOwn(flow.screens, key) && Array.isArray(flow.screens[key].allowedCompleted)) &&
      Object.values(flow.solo).every(screen => screen && ['client', 'ordinary', 'setup', 'device'].includes(screen.actor) &&
        ['title', 'stage', 'time', 'now', 'next'].every(key => typeof screen[key] === 'string')) &&
      Array.isArray(catalogue?.promptKeys) && catalogue.promptKeys.every(key => Object.hasOwn(flow.solo, key) &&
        flow.solo[key].actions && typeof flow.solo[key].actions === 'object' && !Array.isArray(flow.solo[key].actions));
  }

  function bindPage({ document: doc, webview, forms, crypto, clock, interval, FormData: Data = global.FormData, clipboard = global.navigator?.clipboard }) {
    global.SetupPopupLoops?.bind(doc);
    let flow = null;
    let progress = null;
    let savedCompleted = [];
    let reconnectProgress = false;
    let state = forms.initial();
    let display = '';
    let displayedTask = '';
    let preview = false;
    let finishPoll = null;
    let download = null;
    function downloadView() {
      return state.desktopInstalled === false && forms.viewKey(state) === 'finish' && !state.ownerPage;
    }
    function showDownload() {
      const open = screen.querySelector('[data-action="finish-open-download"]');
      if (!open || !download) return;
      open.disabled = download.outcome === 'opening' || !!(state.openRequested || state.reconnect || state.bankRequested);
      setText('download-status', {
        opening: 'Opening the download page in your browser…',
        done: 'After installing Claude, return to this window.',
        failed: 'Open https://claude.com/download in your browser.'
      }[download.outcome]);
    }
    const screen = doc.getElementById('screen');
    const helpPanel = doc.getElementById('help-panel');
    const lookup = id => doc.getElementById(id);
    const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const setText = (id, value) => {
      const node = lookup(id);
      if (node && node.textContent !== value) node.textContent = value;
    };
    const focus = id => {
      // A new screen starts at its header, even after a long form was scrolled.
      // Keep keyboard/screen-reader focus without scrolling the heading to the top.
      if (id === 'screen-title' && doc.scrollingElement) doc.scrollingElement.scrollTop = 0;
      lookup(id)?.focus(id === 'screen-title' ? { preventScroll: true } : undefined);
    };

    function errors(previousError) {
      const error = lookup('form-error');
      if (!error) return;
      const previousField = forms.errorSelectors[previousError];
      if (previousField) screen.querySelector(previousField)?.removeAttribute('aria-invalid');
      error.hidden = !state.error;
      if (state.error !== previousError) error.textContent = state.error ? forms.errorCopy[state.error] : '';
      const selector = forms.errorSelectors[state.error];
      if (selector) screen.querySelector(selector)?.setAttribute('aria-invalid', 'true');
    }

    function timing() {
      const times = forms.timing(state, flow ? { ...flow.solo, workScreens: flow.workScreens } : null);
      setText('provider-live', forms.providerStatus(state));
      setText('provider-elapsed', times.elapsed);
      const box = lookup('timing');
      box.hidden = !times.elapsed;
      for (const [id, time] of Object.entries(times)) if (typeof time === 'string') setText(id, time);
      const status = lookup('live-work-status');
      if (status) {
        const key = forms.viewKey(state);
        const paused = state.fault || ['paused', 'plan-stop', 'first-files-stop', 'native-recovery', 'provider-paused'].includes(key);
        const catalogue = flow ? { ...flow.solo, workScreens: flow.workScreens } : null;
        const waiting = !!(catalogue && (forms.workScreen(state, catalogue) || (!state.pending && !state.operation && catalogue[key]?.actor === 'setup')));
        // Item 7: short steps show no timer; only an overdue short step says it is taking longer.
        const short = waiting && !!forms.shortStep?.(state, catalogue);
        status.hidden = !!paused || !times.elapsed || !waiting || (short && !times.overdue);
        setText('live-work-status', short ? times.liveness : [times.elapsed, times.liveness].filter(Boolean).join(' · '));
      }
    }

    // Saved markers affect presentation only, never the engine event reducer.
    function displayProgress() {
      return { ...progress, completed: [...new Set([...savedCompleted, ...(progress?.completed ?? [])])] };
    }

    function showJourney(key, mode = 'joined', shownProgress = displayProgress()) {
      const status = journey(flow, shownProgress, key, state, mode);
      const step = mode === 'joined' ? forms.workScreen(state, {...flow.solo, workScreens: flow.workScreens})?.step : key;
      const stage = key === 'finish' && state.bank ? 'Connect your bank' : ['finish','setup.welcome','welcome','done','opening'].includes(key) ? '' :
        ['answer.check','smoke.approve','await-answer','answer'].includes(key) || step === 'answer' ? 'Test your Brain' :
        ['source-status','background','source.review','first-files'].includes(key) || ['sources','first-files'].includes(step) ?
          'Load your Brain' : 'Set up your Brain';
      setText('stage', state.help?.open ? '' : stage);
      setText('journey-label', status.label);
      setText('journey-count', `${status.done} of 3 steps done`);
      const meter = lookup('journey-meter');
      if (meter) meter.value = status.done;
      const percent = progressPercent(flow, shownProgress, key, state, mode);
      const bar = lookup('setup-bar');
      if (bar?.setAttribute) {
        bar.setAttribute('aria-valuenow', String(percent));
        bar.setAttribute('aria-valuetext', percent === 100 ? 'Setup complete' : `About ${percent}% done`);
      }
      const fill = lookup('setup-bar-fill');
      if (fill?.style) {
        // Rehearsal fixtures jump between unrelated screens; only live progress animates.
        fill.style.transition = mode === 'preview' ? 'none' : '';
        fill.style.inlineSize = `${percent}%`;
      }
    }

    function showProgress() {
      // Some accepted engine events do not change the current form or view.
      const key = forms.viewKey(state);
      const shown = displayProgress();
      showJourney(key);
      if (state.help?.open || state.fault) {
        for (const id of ['bankClientId','bankSecret']) if (lookup(id)) lookup(id).value = '';
      }
      const phases = lookup('phases');
      if (phases) phases.innerHTML = phaseMarkup(flow, shown, key, 'joined', state);
      lookup('progress-details').hidden = !progress && !savedCompleted.length;
      if (progress || savedCompleted.length) {
        const completed = flow.steps.filter(step => shown.completed.includes(step.id)).map(step => step.label);
        setText('progress-summary', completed.length ? completed.join(' · ') : 'Setup is checking the first stage.');
      }
    }

    let keyScreen = null, copiedKeyFound = false;
    function paint(previous, userAction) {
      if (!flow) {
        if (state.fault) {
          setText('screen-title', 'Setup paused');
          setText('opening-message', 'Setup could not open its questions. Return to the Financial Brain Setup window for help.');
        }
        return;
      }
      const key = forms.viewKey(state);
      const changed = key !== display || previous.collection?.step !== state.collection?.step ||
        previous.ownerPage !== state.ownerPage || previous.dailyFolder !== state.dailyFolder || previous.dailyRequest !== state.dailyRequest || (!state.pending && previous.msBusy!==state.msBusy) ||
        previous.backgroundOperation !== state.backgroundOperation;
      const taskChanged = key === 'prepare' && progress?.step !== displayedTask;
      // Keep transient paste boxes in place while late Finish receipts arrive.
      const bankUnchanged = key === 'finish' && previous.bank && previous.bank === state.bank &&
        previous.proof?.hostname === state.proof?.hostname && previous.browserStep === state.browserStep;
      if (!downloadView() || previous.proof?.operation !== state.proof?.operation) download = null;
      if (key === 'setup.welcome' && !changed && (previous.trustRows !== state.trustRows || previous.setupSignature !== state.setupSignature)) {
        const panel = screen.querySelector('.tpanel');
        if (panel) panel.outerHTML = forms.trustPanel(state);
      }
      const replace = !bankUnchanged && (changed || (key === 'finish' && !state.ownerPage && previous.desktopInstalled !== state.desktopInstalled) || taskChanged || previous.browserStep !== state.browserStep || previous.codexInstalled !== state.codexInstalled || previous.browserLaunch !== state.browserLaunch || forms.browserFallback(previous) !== forms.browserFallback(state) || previous.modelState !== state.modelState ||
        ((previous.engineWork !== state.engineWork || previous.workDone !== state.workDone || previous.creationTiming !== state.creationTiming) && !!forms.workScreen(state, { ...flow.solo, workScreens: flow.workScreens })) ||
        previous.prework !== state.prework || previous.preworkBusy !== state.preworkBusy || previous.pending?.request !== state.pending?.request || previous.collection?.revision !== state.collection?.revision ||
        (previous.finishLive !== state.finishLive && !state.ownerPage && !state.bank) ||
        (previous.proof !== state.proof && !(state.ownerPage && key==="finish" && previous.proof?.operation===state.proof?.operation)) || previous.operation?.request !== state.operation?.request ||
        previous.operations !== state.operations || previous.folderServices !== state.folderServices || previous.claudeAttempt !== state.claudeAttempt ||
        (!state.pending && (previous.sourceStates !== state.sourceStates || previous.loads !== state.loads) &&
          ['source-status', 'background', 'await-answer', 'finish'].includes(key)) ||
        ((state.pending?.key === 'folder.select' || key==='choices') && previous.selectedFolder !== state.selectedFolder) ||
        // 18s: the optional Claude connector and QuickBooks steps are sub-pages of the finish.
        previous.bank !== state.bank || previous.remote !== state.remote || previous.remoteDone !== state.remoteDone || previous.quickbooks !== state.quickbooks || previous.finishUse !== state.finishUse || previous.finishLocalOpened !== state.finishLocalOpened || previous.finishOnboarding !== state.finishOnboarding);
      const subpage = value => value.bank ? 'bank-' + value.bank.stage : value.remote ? 'remote' : value.quickbooks ? 'quickbooks-' + (value.quickbooks.edition ?? '') : '';
      if (replace) {
        const catalogue = presentationCatalogue(flow, progress, key);
        screen.innerHTML = present(forms.render(state, catalogue), catalogue[key] ?? catalogue.paused, key);
        if (download) showDownload();
        displayedTask = progress?.step ?? '';
        if (!state.help?.open && (changed || previous.pending?.binding !== state.pending?.binding ||
          subpage(previous) !== subpage(state))) focus('screen-title');
      }
      if (userAction && previous.finishUse !== state.finishUse && state.finishUse) focus('finish-use-title');
      if (userAction && previous.finishOnboarding !== state.finishOnboarding && state.finishOnboarding) focus('finish-onboarding-title');
      display = key;
      const keyVisible = key === 'model.choice' && state.ownerPage!=='answer-choice' && !state.help?.open && !state.sent && !state.fault;
      const keyScope = keyVisible ? state.pending.request : null;
      if (keyScope !== keyScreen) {
        if (lookup('anthropicKeyText')) lookup('anthropicKeyText').value = '';
        copiedKeyFound = false;
        webview.postMessage({type:'anthropic-screen', request: keyScope ?? keyScreen, shown:keyVisible});
        keyScreen = keyScope;
      }
      const phases = lookup('phases');
      const phaseHtml = phaseMarkup(flow, displayProgress(), key, 'joined', state);
      showJourney(key);
      if (phases && phases.innerHTML !== phaseHtml) phases.innerHTML = phaseHtml;
      if (previous.assisted !== state.assisted) setText('screen-instruction', forms.instructionFor(state, flow.solo[key] ?? flow.solo.paused));
      if (previous.assisted !== state.assisted) setText('actor', forms.actor(state, flow.solo[key] ?? flow.solo.paused));
      if (state.view === 'choices' && !state.pending) {
        setText('folder-label', state.selectedFolder?.label ?? 'No folder selected');
        if (previous.selectedFolder !== state.selectedFolder && state.selectedFolder) {
          const choice = screen.querySelector('[name="folderMode"][value="selected"]');
          if (choice) choice.checked = true;
        }
      }
      screen.querySelectorAll('.folder-card').forEach(button => { button.disabled = !!state.folderRequest; });
      const fields = screen.querySelector('form[data-form] > fieldset');
      if (fields) fields.disabled = !!(state.sent || (state.view === 'choices' && !state.pending && state.collection.submitted));
      const provider = screen.querySelector('[data-action="provider"]');
      if (provider) provider.disabled = !!state.openRequested || !!state.reconnect;
      screen.querySelectorAll('[data-action^="finish-connect-"]').forEach(button => { button.disabled = !!state.reconnect; });
      const claudeAction = screen.querySelector('[data-action="claude-closed"],[data-action="claude-retry"]');
      if (claudeAction) claudeAction.disabled = !!state.claudeActionSent;
      setText('submission-status', forms.submissionStatus(state));
      if (replace || previous.error !== state.error) errors(previous.error);
      if (state.error && (userAction || previous.error !== state.error)) focus('form-error');
      if (previous.help !== state.help) {
        const opening = state.help?.open && (!previous.help?.open || previous.help.noteVersion !== state.help.noteVersion);
        const returning = previous.help?.open && !state.help?.open;
        helpPanel.hidden = !state.help?.open;
        const tools = lookup('help-tools');
        if (tools) tools.hidden = !state.help?.open;
        screen.hidden = !!state.help?.open;
        if (opening || returning || state.help?.open) {
          const draft = lookup('replyTo')?.value;
          helpPanel.innerHTML = forms.renderHelp(state);
          if (state.help?.error && draft != null) lookup('replyTo').value = draft;
        }
        if (opening) focus('help-title');
        else if (state.help?.error) focus('help-error');
        else if (state.help?.copied === false) { lookup('help-note')?.focus(); lookup('help-note')?.select(); }
        else if (state.help?.copied === true || (state.help?.open && previous.help?.state === 'sending')) focus('help-status');
        else if (returning) focus('help-entry');
      }
      timing();
    }

    function checkFinish(onFocus = false) {
      if (preview || state.view !== 'finish' || state.fault || state.pending || state.proof?.kind !== 'finish') return;
      const now = clock(), operation = state.proof.operation;
      if (finishPoll?.operation !== operation) finishPoll={operation,started:now,next:now,request:null};
      if (now - finishPoll.started >= 600000) {
        if (!state.finishLive?.expired) dispatch({type:'finish-live-expired',operation});
        return;
      }
      // A lost host reply must not strand the remaining status checks. Native
      // reads stop within 20s, before the next 30s request can be issued.
      if (now < finishPoll.next && (finishPoll.request || !onFocus)) return;
      finishPoll.request = newId(); finishPoll.next = now + 30000;
      webview.postMessage({type:'finish-live-check',operation,request:finishPoll.request});
    }

    function dispatch(message, userAction = false, transient = null) {
      if (!message) return;
      const previous = state;
      state = forms.reduce(state, message);
      const outbound = state.outbox;
      if (previous === state) return;
      // Let the host stop safely and offer its proof-checked continuation. A
      // rejected question must not strand the owner on a page with only help.
      if (state.fault === 'protocol' && previous.fault !== 'protocol' && state.boot)
        webview.postMessage({ type: 'question-unverified', run: state.boot.run });
      if (message.type === 'finish-reconnect-started' && ['resume-review', 'connect-claude', 'google-open'].includes(state.view)) {
        savedCompleted = [...new Set([...savedCompleted, ...(progress?.completed ?? [])])];
        reconnectProgress = true;
      }
      if (outbound) {
        // Secrets never enter the reducer, saved state, help or status. Only this
        // one transport frame receives the transient value, after the field clears.
        const wire = transient ? {...outbound, ...transient} : outbound;
        try { webview.postMessage(wire); }
        finally { if (transient) { wire.value = null; transient.value = null; wire.clientId = wire.secret = null; transient.clientId = transient.secret = null; } }
      }
      paint(previous, userAction);
      checkFinish();
    }

    webview.addEventListener('message', ({ data }) => {
      if (data?.type === 'finish-live-focus') {
        if (data.operation === state.proof?.operation) checkFinish(true);
        return;
      }
      if (data?.type === 'finish-live-status') {
        if (!finishPoll || data.operation !== finishPoll.operation || data.request !== finishPoll.request) return;
        finishPoll.request = null;
      }
      if (data?.type === 'boot' && data.preview === true && !flow && data.flow?.schema === 1) {
        preview = true;
        flow = data.flow;
        webview.postMessage({ type: 'ready' });
        return;
      }
      if (preview) {
        if (data?.type === 'fixture-reset') return;
        if (data?.type === 'event' && validate(flow, data.event)) {
          screen.innerHTML = render(flow, data.event);
          const phases = lookup('phases');
          if (phases) phases.innerHTML = phaseMarkup(flow, data.event, data.event.step, 'preview');
          showJourney(data.event.step, 'preview', data.event);
          global.requestAnimationFrame(() => global.requestAnimationFrame(() =>
            webview.postMessage({ type: 'rendered', id: data.event.id, seq: data.event.seq, step: data.event.step })));
        }
        return;
      }
      if (['anthropic-clipboard', 'anthropic-key-missing'].includes(data?.type)) {
        if (state.pending?.key !== 'model.choice' || data.request !== state.pending.request || state.help?.open) return;
        if (state.work?.reason === 'awaiting-provider') return;
        copiedKeyFound = data.type === 'anthropic-clipboard' && data.found === true;
        if (data.type === 'anthropic-key-missing') dispatch({type:'anthropic-entry-retry'});
        // Clipboard feedback stays separate from the primary paste action.
        setText('anthropic-copy-button', 'Use the key I copied');
        setText('anthropic-copy-status', copiedKeyFound ? 'We found your key. It stays hidden.' : data.type === 'anthropic-key-missing' ?
          'We didn’t find a copied key. Click Copy next to your new key on the key page, then come back.' : '');
        return;
      }
      // The private TEST values frame belongs only to its continuation listener.
      // Keep its transient keys out of the owner reducer and host-loss handling.
      if (data?.type === 'setup-test-bank-values' && global.SetupTestJourney) return;
      if (data?.type === 'desktop-download-result') {
        if (downloadView() && download?.outcome === 'opening' &&
            data.request === download.request && data.operation === state.proof?.operation &&
            Object.keys(data).length === 4 && ['done','failed'].includes(data.outcome)) {
          download.outcome = data.outcome;
          showDownload();
        }
        return;
      }
      if (!data || !hostTypes.has(data.type)) return dispatch({ type: 'host-lost' });
      if (data.type === 'saved-progress') {
        if (!flow || !state.boot || data.run !== state.boot.run ||
            Object.keys(data).length !== 3 || !Array.isArray(data.completed) ||
            new Set(data.completed).size !== data.completed.length ||
            data.completed.some(id => !flow.steps.some(step => step.id === id)))
          return dispatch({ type: 'host-lost' });
        savedCompleted = data.completed.slice();
        state = {...state,canResume:savedCompleted.length>0};
        progress = null; // The host has cleared the prior engine; its new event sequence starts at one.
        reconnectProgress = false;
        showProgress();
        return;
      }
      if (data.type === 'event') {
        if (!flow || !data.event || !flow.engineEmits.includes(data.event.step)) return;
        const current = reconnectProgress ? null : progress;
        const next = reduce(flow, current, data.event);
        if (next !== current) {
          reconnectProgress = false;
          progress = next;
          const workSteps = { 'first-check-wait': 'first-files', 'tool-claude': 'tool-claude',
            'connect-claude': 'connect-claude' };
          const workStep = workSteps[data.event.step] ?? data.event.step;
          if (flow.workSteps?.includes(workStep)) dispatch({ type: 'engine-progress', step: workStep,
            completed: data.event.completed });
          showProgress();
          const views = { node: 'prepare', git: 'prepare', 'tool-claude': 'prepare', kit: 'prepare',
            create: 'create', 'first-check-wait': 'first-files', 'first-check-stop': 'first-files-stop',
            check: 'check', 'resume-review': 'resume-review', preflight: 'prepare',
            'creation-plan': 'working', 'warm-runtime': 'working', doctor: 'working', sources: 'working', stop: 'paused' };
          const key = views[data.event.step];
          // Keep counting progress while the provider owns the sign-in screen.
          const signingIn = ['cloudflare', 'claude', 'google'].some(provider =>
            state.view === `${provider}-open` || state.operation?.view === provider);
          if (key && (key === 'paused' || (!state.pending && !signingIn))) dispatch({ type: 'view', run: state.boot.run, key,
            workTick: data.event.seq });
        }
        return;
      }
      if (data.type === 'boot' && !flow) {
        const { flow: deliveredFlow, ...boot } = data;
        if (!flowValid(deliveredFlow, boot.catalogue)) return dispatch({ type: 'host-lost' });
        flow = deliveredFlow;
        dispatch(boot);
        lookup('help-entry').disabled = !state.boot;
        return;
      }
      dispatch(data);
    });

    function act(button, form) {
      if (!button || button.disabled) return;
      const name = button.dataset.action;
      if (preview && button.dataset?.preview === 'finish') return;
      if (name === 'finish-open-download') {
        if (preview || !downloadView() || forms.viewKey(state) !== 'finish' ||
            !state.proof?.operation || state.proof.kind !== 'finish' || state.pending || state.operation || state.fault ||
            state.remote || state.quickbooks || state.help?.open || state.reconnect || state.openRequested ||
            state.bank || state.bankRequested || state.browserStep || download?.outcome === 'opening') return;
        download = { request: newId(), outcome: 'opening' };
        showDownload();
        webview.postMessage({type:name, operation:state.proof.operation, request:download.request});
        return;
      }
      if (name === 'bank-copy-address') {
        if (preview || forms.viewKey(state) !== 'finish' || state.bank?.stage !== 'entry' ||
            state.pending || state.fault || state.help?.open) return;
        const status = lookup('bank-copy-status');
        const announce = text => { if (status) status.textContent = text; };
        const fallback = 'Select the address above and copy it yourself.';
        announce('');
        try {
          if (!clipboard?.writeText) { announce(fallback); return; }
          Promise.resolve(clipboard.writeText(forms.bankReturnAddress(state))).then(
            () => announce('Copied. Paste it in Plaid under Allowed redirect URIs.'), () => announce(fallback));
        } catch (_) { announce(fallback); }
        return;
      }
      if (/^finish-copy-(?:question-[0-2]|onboarding)$/.test(name)) {
        if (preview || forms.viewKey(state) !== 'finish' || state.pending || state.fault || state.remote || state.quickbooks || state.help?.open) return;
        const value = name === 'finish-copy-onboarding' ? forms.onboardingUrl : forms.finishQuestions[Number(name.slice(-1))];
        const status = lookup('finish-copy-status');
        const fallback = name === 'finish-copy-onboarding' ? 'Select the address above and copy it yourself.' : 'Select the question above and copy it yourself.';
        const announce = text => { if (status) status.textContent = text; };
        announce('');
        try {
          if (!clipboard?.writeText) { announce(fallback); return; }
          Promise.resolve(clipboard.writeText(value)).then(() => announce('Copied. Paste it in ' +
            (name === 'finish-copy-onboarding' ? 'your browser.' : 'Claude.')), () => announce(fallback));
        } catch (_) { announce(fallback); }
        return;
      }
      if (name === 'setup-open-folder') {
        if (preview || !state.boot) return;
        webview.postMessage({ type: 'setup-open-folder' });
        return;
      }
      if (state.bank) {
        const client = lookup('bankClientId'), secretField = lookup('bankSecret');
        let clientId = client?.value ?? '', secret = secretField?.value ?? '';
        if (client) client.value = ''; if (secretField) secretField.value = '';
        if (state.help?.open || state.fault || state.bank.stage === 'saving') { clientId=secret=null; return; }
        if (name === 'bank-keys-save') {
          if (state.bank.stage !== 'entry') { clientId=secret=null; return; }
          const registered = lookup('bankRegistered')?.checked === true;
          const error = forms.bankInputError(clientId,secret,registered) ||
            (state.bank.environment === 'production' && !lookup('bankReal')?.checked ? 'Confirm that you want to connect your real bank.' : null);
          if (error) {
            clientId=secret=null; setText('bank-error',error); lookup('bank-error').hidden=false; return;
          }
          const values = new Map([['bankRegistered',registered]]);
          const message = forms.actionMessage(state,name,values);
          const transient = {clientId,secret}; clientId=secret=null;
          dispatch(message,true,transient); return;
        }
        clientId=secret=null;
        if (name === 'bank-keys-later') {
          const answers = new Map([['bankRegistered',lookup('bankRegistered')?.checked === true],
            ['bankReal',lookup('bankReal')?.checked === true]]);
          dispatch(forms.actionMessage(state,name,answers),true); return;
        }
      }
      if (['model-open','browser-return','browser-copy'].includes(name)) { dispatch(forms.actionMessage(state,name,new Data(),null),true); return; }
      if (state.pending?.key === 'model.choice') {
        const field = lookup('anthropicKeyText');
        let secret = field?.value ?? '';
        if (field) field.value = '';
        if (state.sent || state.help?.open || state.fault) { secret = null; return; }
        if (name === 'submit' && !forms.validAnthropicMemoryKey(secret)) {
          secret = null;
          setText('form-error', 'Paste the complete key you copied from Anthropic. It stays hidden.');
          lookup('form-error').hidden = false;
          return;
        }
        const message = forms.actionMessage(state, name === 'copied' ? 'submit' : name, new Data(), null);
        const transient = name === 'submit' ? {value:secret} : name === 'copied' ?
          {type:'anthropic-copy', value:copiedKeyFound ? 'detected' : 'copied'} : null;
        secret = null;
        dispatch(message, true, transient);
        return;
      }
      const values = form ? new Data(form) : new Data();
      dispatch(forms.actionMessage(state, name, values, name.startsWith('pick-folder') || name === 'daily-pick' || name === 'ms-open' || name === 'send-help' || name.startsWith('prework-') ? newId() : null), true);
    }

    doc.addEventListener('submit', event => {
      const form = event.target.closest('form[data-form]');
      if (!form) return;
      event.preventDefault();
      act(event.submitter ?? form.querySelector('button[type="submit"]'), form);
    });
    doc.addEventListener('click', event => {
      const button = event.target.closest('button[data-action]');
      if (button?.type === 'button') {
        if (button.dataset.action === 'help-panel' && state.help?.open) return focus('help-title');
        act(button, button.form);
      }
    });
    doc.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target.id === 'anthropicKeyText' && state.pending?.key === 'model.choice') {
        event.preventDefault();
        act({disabled:false, dataset:{action:'submit'}}, event.target.form);
      }
    });
    doc.addEventListener('input', event => {
      if (event.target.id === 'anthropicKeyText' && state.pending?.key === 'model.choice') {
        const button=lookup('anthropic-use-button');
        if (button) button.disabled=state.sent || !forms.validAnthropicMemoryKey(event.target.value);
        return;
      }
      if (event.target.id !== 'displayName' || forms.viewKey(state) !== 'choices') return;
      const field = lookup('slug');
      if (field && (!field.value || field.value === field.dataset.suggestion)) {
        field.value = forms.suggestSlug(event.target.value);
        field.dataset.suggestion = field.value;
      }
    });
    lookup('assisted').addEventListener('change', event => dispatch({ type: 'assisted', value: event.target.checked }));
    interval(() => dispatch({ type: 'clock', now: clock() }), 1000);
  }

  const api = { escape, validate, render, reduce, action, stepsFor, bindPage, stepTime, present, presentationCatalogue, phaseMarkup, journey, progressPercent };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (global.location?.origin === 'https://setup.invalid' && global.chrome?.webview && global.SetupForms) {
    bindPage({ document: global.document, webview: global.chrome.webview, forms: global.SetupForms, crypto: global.crypto,
      clock: () => Math.trunc(global.performance.now()), interval: global.setInterval.bind(global) });
  }
})(typeof window === 'object' ? window : globalThis);
