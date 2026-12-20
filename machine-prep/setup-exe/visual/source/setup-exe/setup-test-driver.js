// Included only in the SETUP_TEST bundle. All actions use the ordinary DOM forms and
// buttons, once per leased prompt. Default mode stops at the first card. The explicit
// continuation has its own TEST-only host, folder, bank and owner-session probe.
(function(global) {
  'use strict';
  const FIELDS = ['figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck'];
  // Prompt key -> the one action an owner would choose for an unattended first install.
  // Anything else (collisions, resumes, retries, Claude check-up, help) stops the run
  // with the prompt key as its reason, so the fleet report says where Setup went.
  const ALLOWED = Object.freeze({
    'setup.welcome': 'approve', 'choices.review': 'approve', 'windows.ready': 'approve',
    'cloudflare.paid': 'paid', 'creation.approve': 'approve', 'smoke.approve': 'approve',
    'host.approve': 'approve', 'doctor.action': 'approve', 'connection.preview': 'approve',
    'passkey.choice': 'later', 'google.choice': 'later', 'folder.skip': 'skip', 'model.choice': 'skip',
  });
  const CODE = /^[a-z0-9][a-z0-9.:_-]{0,119}$/;
  const code = value => (typeof value === 'string' && CODE.test(value) ? value : 'unlisted');
  // Setup can observe a proven slow background load for up to 30 minutes and
  // still raise answer.check. A final health call can take 142 s including
  // its one transport retry, so allow a 3-minute margin. Only the actual
  // bound five-part card can pass this test.
  const FINISH_CHECK_WAIT_MS = 33 * 60 * 1000;

  function start({accountId, slug, continuation}, api = global) {
    const journey = continuation === true ? api.SetupTestJourney?.create(api) : null;
    if (continuation === true && !journey) throw Error('SETUP_TEST_JOURNEY_MISSING');
    let pending = null, preview = null, done = false, collected = false, lastStep = 'none', waitingSince = 0;
    let finishWaitUntil = 0, finishState = '';
    // The owner flow collects the folder first. Use the normal Change controls
    // and wait for each replacement review before accepting the test choices.
    const edits = [
      ['displayName', 'Robot install', '#displayName'],
      ['slug', slug, '#slug'],
      ['answerModel', 'built-in', '[name="answerModel"][value="built-in"]'],
      ['ocr', false, '[name="ocr"][value="false"]']
    ];
    let editing = null;
    const sent = new Set(), actions = [];
    const doc = api.document, bridge = api.chrome.webview;
    function finish(pass, reason, cardText = '') {
      if (done) return; done = true;
      if (journey) journey.cleanup();
      api.clearInterval(timer);
      doc.addEventListener('click', event => { event.preventDefault(); event.stopImmediatePropagation(); }, true);
      doc.querySelectorAll('button').forEach(button => { button.disabled = true; });
      bridge.postMessage({type: 'setup-test-result', pass, cardText: pass ? cardText : '',
        reason: pass ? null : code(reason) + (lastStep === 'none' ? '' : ':at:' + code(lastStep))});
    }
    function click(action, identity) {
      if (sent.has(identity)) return;
      const button = doc.querySelector('button[data-action="' + action + '"]');
      if (!button || button.disabled || button.closest('fieldset[disabled]')) {
        // An owner would see no usable button (for example an unverified Windows publisher).
        if (!waitingSince) waitingSince = api.Date.now();
        else if (api.Date.now() - waitingSince > 120000) finish(false, 'button-unavailable:' + code(pending?.key ?? action));
        return;
      }
      waitingSince = 0;
      sent.add(identity); actions.push(action); button.click();
    }
    function set(selector, value) {
      const input = doc.querySelector(selector); if (!input) return false;
      if (input.type === 'radio') input.checked = true; else input.value = value;
      input.dispatchEvent(new api.Event('input', {bubbles: true}));
      input.dispatchEvent(new api.Event('change', {bubbles: true})); return true;
    }
    function tick() {
      if (done) return;
      if (finishWaitUntil && !pending && api.Date.now() > finishWaitUntil) return finish(false, 'finish-checks-overdue:' + finishState);
      if (pending?.key === 'answer.check') {
        // The actual prompt, presentation binding and visible five-part card must all agree.
        if (!preview || preview.run !== pending.run || preview.binding !== pending.binding ||
          preview.answerReceipt !== pending.context.answerReceipt || preview.sourceReceipt !== pending.context.sourceReceipt) return;
        const text = doc.querySelector('#screen')?.innerText ?? '';
        const button = doc.querySelector('button[data-action="matched"]');
        if (!button || button.disabled || FIELDS.some(field => typeof preview[field] !== 'string' || !preview[field] || !text.includes(preview[field]))) return;
        if (/\b(?:high|medium|low) confidence\b/i.test(text)) return finish(false, 'card-shows-confidence');
        if (journey) {
          if (!journey.card(preview, text)) return finish(false, 'card-shows-confidence');
          click('matched', pending.request); return;
        }
        return finish(true, null, text);
      }
      const form = !pending && doc.querySelector('form[data-form="choices"]');
      if (form && editing) {
        const [, value, selector] = edits[editing.index];
        if (set(selector, value)) click('decision-next', 'save-' + editing.request);
        return;
      }
      if (form && !collected) {
        if (journey && !journey.folderReady) { click('pick-folder', 'journey-folder'); return; }
        if (form.querySelector?.('[data-action="use-folder"]')) {
          click(journey ? 'use-folder' : 'skip-files', 'collect');
          collected = sent.has('collect');
          return;
        }
        if (!set('#displayName', 'Robot install') || !set('#slug', slug) ||
            !set('[name="folderMode"][value="' + (journey ? 'selected' : 'skip') + '"]', true) || !set('[name="ocr"][value="false"]', true) ||
            !set('[name="answerModel"][value="built-in"]', true)) return;
        click('collect', 'collect'); collected = sent.has('collect'); return;
      }
      if (!pending) { if (journey) journey.tick(click); return; }
      const key = pending.key, context = pending.context, identity = pending.request;
      if (key === 'choices.review' && context.choices && !sent.has(identity)) {
        const choices = context.choices;
        if (choices.folderSelection?.mode !== (journey ? 'selected' : 'skip'))
          return finish(false, 'unexpected-folder-choice');
        if (editing && choices[edits[editing.index][0]] !== edits[editing.index][1])
          return finish(false, 'review-edit-not-applied');
        editing = null;
        const index = edits.findIndex(([field, value]) => choices[field] !== value);
        if (index !== -1) {
          editing = {index, request: identity};
          click('change-' + index, identity);
          return;
        }
      }
      if (journey && key === 'source.review' && context.sourceId === 'folder') {click('approve', identity); return;}
      if (journey && key === 'folder.select') {click(context.selectionId ? 'include' : 'select', identity); return;}
      if (journey && key === 'folder.skip') return finish(false, 'journey-folder-missing');
      if (journey && ['passkey.choice', 'passkey.start', 'folder.include'].includes(key)) {
        click(key === 'folder.include' ? 'approve' : 'open', identity); return;
      }
      if (key === 'cloudflare.account') {
        const choices = context.choices.filter(choice => choice.accountId === accountId);
        if (choices.length !== 1 || context.choices.length !== 1) return finish(false, 'cloudflare-account-not-exact');
        if (set('[name="account"][value="' + choices[0].id + '"]', true)) click('submit', identity); return;
      }
      if (['cloudflare.paid', 'creation.approve', 'creation.resume', 'host.approve'].includes(key) &&
          context.accountId !== accountId) return finish(false, 'account-mismatch:' + key);
      if (!Object.hasOwn(ALLOWED, key)) return finish(false, 'prompt:' + key);
      click(ALLOWED[key], identity);
    }
    bridge.addEventListener('message', event => {
      if (done) return;
      const message = event.data;
      if (journey) journey.receive(message);
      if (message?.type === 'prompt') { pending = message; waitingSince = 0; }
      else if (message?.type === 'consumed' && pending?.request === message.request) pending = null;
      else if (message?.type === 'answer-preview') preview = message;
      else if (message?.type === 'event' && message.event) {
        lastStep = message.event.step;
        if (['stop', 'first-check-stop'].includes(message.event.step)) finish(false, 'engine-stop');
      } else if (message?.type === 'operation-open' && ['cloudflare', 'claude'].includes(message.provider ?? message.view))
        finish(false, 'browser-sign-in-requested:' + (message.provider ?? message.view)); // test mode must not need a person
      else if (message?.type === 'installation-finish') {
        if (journey && journey.matched) { journey.finish(message); return; }
        finishState = 'connection-' + code(message.connection) + ':files-' + code(message.files);
        // "Setup saved; checks remain": Setup is still checking and may still show the answer card.
        if (message.checks === 'checking' && !message.answerReceipt) {
          if (!finishWaitUntil) finishWaitUntil = api.Date.now() + FINISH_CHECK_WAIT_MS;
        } else if (message.checks === 'timeout') finish(false, 'finish-checks-timeout:' + finishState); // Setup gave up
        else finish(false, 'finish-without-answer:' + finishState);
      }
      else if (message?.type === 'host-lost') finish(false, 'host-lost');
    });
    const timer = api.setInterval(tick, 100);
    return {tick, actions, get done() { return done; }};
  }
  if (typeof module === 'object') module.exports = {start, ALLOWED}; else global.SetupTestDriver = {start};
})(globalThis);
