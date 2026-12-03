// Included only in the SETUP_TEST bundle (build.ps1 -TestBuild); the owner bundle has no such file.
// Robot automation channel. The TEST host injects this after index.html loads, polls snapshot()
// and writes it to a state file, and passes each validated robot command to command(). Screens
// are named by the page's own view key and buttons by their data-action, so the test robot
// keeps working when screen wording or design changes. Everything here is a pass-through: it
// never changes what the owner page does, and every click goes through the page's own buttons.
(function(global) {
  'use strict';
  const ACTION = /^[a-z][a-z0-9.-]{0,47}$/, ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
  const SCREEN = /^[a-z][a-z0-9.-]{0,47}$/, CODE = /^[a-z0-9][a-zA-Z0-9.:_-]{0,119}$/;
  // The only text fields the robot may fill, with the shapes Setup itself accepts. Never a key field.
  const FILL = Object.freeze({displayName: /^[A-Za-z0-9 ._-]{1,64}$/, slug: /^[a-z0-9][a-z0-9-]{1,40}$/});
  // The only radio groups the robot may choose in, and their values.
  const CHOOSE = Object.freeze({folderMode: ['skip', 'selected'], ocr: ['true', 'false'], answerModel: ['built-in', 'paid-requested']});
  const code = value => (typeof value === 'string' && CODE.test(value) ? value : value == null ? null : 'unlisted');

  function install(api = global) {
    if (api.SetupTestChannel?.installed) return api.SetupTestChannel;
    const doc = api.document;
    let seen = null, paints = 0;
    // Learn the current view key from the page's own paint, without changing its result.
    const forms = api.SetupForms;
    if (forms && typeof forms.viewKey === 'function' && !forms.viewKey.testChannel) {
      const original = forms.viewKey;
      const wrapped = function(state) {
        const key = original.call(this, state);
        const choice = key === 'choices.review' ? state?.pending?.context?.choices : null;
        seen = {key, error: state?.error ?? null, fault: state?.fault ?? null, help: !!state?.help?.open,
          review: choice ? {displayName: choice.displayName, slug: choice.slug, folderMode: choice.folderSelection?.mode ?? null,
            ocr: choice.ocr, answerModel: choice.answerModel} : null};
        paints++;
        return key;
      };
      wrapped.testChannel = true;
      forms.viewKey = wrapped;
    }
    const shown = element => !element.closest('[hidden]') &&
      (typeof element.getClientRects !== 'function' || element.getClientRects().length > 0);
    const usable = button => !button.disabled && !button.closest('fieldset[disabled]');
    // Page buttons first, header buttons (Get help) last, so a duplicate name clicks the page's own.
    function buttons(action) {
      const all = [...doc.querySelectorAll('button[data-action]')].filter(button => ACTION.test(button.dataset.action) && shown(button) &&
        (action === undefined || button.dataset.action === action));
      return all.filter(button => !button.closest('header')).concat(all.filter(button => button.closest('header')));
    }
    function actions() {
      const found = new Map();
      for (const button of buttons()) found.set(button.dataset.action, found.get(button.dataset.action) === true || usable(button));
      return [...found].map(([action, enabled]) => ({action, enabled}));
    }
    function fields() {
      const out = {};
      for (const name of Object.keys(FILL)) {
        const input = doc.querySelector('#' + name);
        if (input && shown(input) && typeof input.value === 'string' && input.value.length <= 64) out[name] = input.value;
      }
      const radios = {};
      for (const name of Object.keys(CHOOSE)) {
        const checked = doc.querySelector('input[type="radio"][name="' + name + '"]:checked');
        if (checked && shown(checked) && CHOOSE[name].includes(checked.value)) radios[name] = checked.value;
      }
      out.radios = radios;
      return out;
    }
    function snapshot() {
      const title = doc.querySelector('#screen-title');
      const key = seen?.key ?? (title ? 'opening' : 'unknown');
      return JSON.stringify({schema: 1, screen: SCREEN.test(key) ? key : 'unlisted', paints,
        title: title ? String(title.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160) : null,
        help: !!seen?.help, error: code(seen?.error), fault: code(seen?.fault), actions: actions(), fields: fields(),
        review: seen?.review ?? null});
    }
    function set(input, value) {
      if (input.type === 'radio') input.checked = true; else input.value = value;
      input.dispatchEvent(new api.Event('input', {bubbles: true}));
      input.dispatchEvent(new api.Event('change', {bubbles: true}));
    }
    // One robot command; the answer is the command's result code. The host has already checked
    // the shape, and this re-checks it against the live page at the moment of the click.
    function command(input) {
      const request = input && typeof input === 'object' ? input : {};
      const id = typeof request.id === 'string' && ID.test(request.id) ? request.id : null;
      const answer = result => JSON.stringify({id, result});
      if (!id) return answer('refused:bad-id');
      if (request.op === 'click') {
        if (typeof request.action !== 'string' || !ACTION.test(request.action)) return answer('refused:bad-action');
        const candidates = buttons(request.action);
        if (!candidates.length) return answer('refused:unknown-action');
        const button = candidates.find(usable);
        if (!button) return answer('refused:disabled');
        button.click();
        return answer('clicked');
      }
      if (request.op === 'fill') {
        const shape = Object.hasOwn(FILL, request.field) ? FILL[request.field] : null;
        if (!shape) return answer('refused:unknown-field');
        if (typeof request.value !== 'string' || !shape.test(request.value)) return answer('refused:bad-value');
        const input = doc.querySelector('#' + request.field);
        if (!input || !shown(input) || input.type === 'password' || input.disabled || input.closest('fieldset[disabled]')) return answer('refused:unknown-field');
        set(input, request.value);
        return answer(input.value === request.value ? 'filled' : 'refused:readback');
      }
      if (request.op === 'choose') {
        if (!Object.hasOwn(CHOOSE, request.name)) return answer('refused:unknown-field');
        if (!CHOOSE[request.name].includes(request.value)) return answer('refused:bad-value');
        const input = doc.querySelector('input[type="radio"][name="' + request.name + '"][value="' + request.value + '"]');
        if (!input || !shown(input) || input.disabled || input.closest('fieldset[disabled]')) return answer('refused:unknown-field');
        set(input, true);
        return answer(input.checked ? 'chosen' : 'refused:readback');
      }
      return answer('refused:unknown-op');
    }
    const channel = Object.freeze({installed: true, snapshot, command});
    api.SetupTestChannel = channel;
    return channel;
  }
  if (typeof module === 'object') module.exports = {install, FILL, CHOOSE};
  else install(global);
})(globalThis);
