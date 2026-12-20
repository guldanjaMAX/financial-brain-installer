/* Local pictures only. No provider actions or bridge messages. */
(function (global) {
  'use strict';
  const previews = {
  "download-warning": {
    "file": "media/download-warning.webp",
    "poster": "media/download-warning-poster.png",
    "alt": "Browser download warning and download choice",
    "caption": "Check the publisher, then keep the file."
  },
  "ready": {
    "file": "media/ready.webp",
    "poster": "media/ready-poster.png",
    "alt": "Setup confirmation with Yes highlighted",
    "caption": "Click Yes."
  },
  "windows": {
    "file": "media/windows.webp",
    "poster": "media/windows-poster.png",
    "alt": "Windows approval with Yes highlighted",
    "caption": "Click Yes."
  },
  "claude": {
    "file": "media/claude.webp",
    "poster": "media/claude-poster.png",
    "alt": "Claude sign-in options with Google highlighted",
    "caption": "Choose how you sign in to Claude."
  },
  "claude-wait": {
    "file": "media/claude-wait.webp",
    "poster": "media/claude-wait-poster.png",
    "alt": "Account chooser with account details blurred",
    "caption": "Choose your account."
  },
  "claude-authorize": {
    "file": "media/claude-authorize.webp",
    "poster": "media/claude-authorize-poster.png",
    "alt": "Claude Code permissions and Authorize button",
    "caption": "Click Authorize."
  },
  "google": {
    "file": "media/google.webp",
    "poster": "media/google-poster.png",
    "alt": "Google warning with Advanced highlighted",
    "caption": "If you see this warning, click Advanced."
  },
  "google-warning-continue": {
    "file": "media/google-warning-continue.webp",
    "poster": "media/google-warning-continue-poster.png",
    "alt": "Google warning with app link highlighted",
    "caption": "Then click the Financial Brain link."
  },
  "google-wait": {
    "file": "media/google-wait.webp",
    "poster": "media/google-wait-poster.png",
    "alt": "Google permissions and Continue button",
    "caption": "Tick every box, then click Continue."
  },
  "passkey": {
    "file": "media/passkey.webp",
    "poster": "media/passkey-poster.png",
    "alt": "Create owner passkey button highlighted",
    "caption": "Click Create my passkey."
  },
  "passkey-wait": {
    "file": "media/passkey-wait.webp",
    "poster": "media/passkey-wait-poster.png",
    "alt": "Device prompt for PIN or fingerprint",
    "caption": "Use your PIN, face or fingerprint."
  },
  "plan-check": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Workers Paid should say Current plan."
  },
  "plan-upgrade": {
    "file": "media/plan-upgrade.webp",
    "poster": "media/plan-upgrade-poster.png",
    "alt": "Workers Paid card and Upgrade button",
    "caption": "If it does not, click Upgrade."
  },
  "plan-stop": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Workers Paid should say Current plan."
  },
  "cloudflare-signin": {
    "file": "media/cloudflare-signin.png",
    "poster": "media/cloudflare-signin-poster.png",
    "alt": "Cloudflare sign-in form with the available sign-in options",
    "caption": "Sign in to the account that will own your Brain."
  },
  "cloudflare-account": {
    "file": "media/cloudflare-account.png",
    "poster": "media/cloudflare-account-poster.png",
    "alt": "Setup account picker with the Use this account button; account details are covered",
    "caption": "Choose the account that should own your Brain."
  },
  "anthropic-billing": {
    "file": "media/anthropic-billing.png",
    "poster": "media/anthropic-billing-poster.png",
    "alt": "Anthropic Console Billing page with the Buy credits button visible",
    "caption": "Add credits here if your account needs them."
  },
  "anthropic-api-keys": {
    "file": "media/anthropic-api-keys.png",
    "poster": "media/anthropic-api-keys-poster.png",
    "alt": "Anthropic Console API keys page with the Create key button visible",
    "caption": "Click Create key, then Copy."
  },
  "cloudflare-consent": {
    "file": "media/cloudflare-consent.png",
    "poster": "media/cloudflare-consent-poster.png",
    "alt": "Wrangler requests Cloudflare account access; identity details are covered and the Authorize button is visible",
    "caption": "Click Authorize."
  }
};
  const escape = value => String(value).replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const bound = new WeakSet();
  function figure(key, index) {
    const { file, poster, alt, caption } = previews[key];
    if (key === 'cloudflare-consent') {
      return '<figure data-preview-page' + (index ? ' hidden' : '') + '>' +
        '<img src="media/cloudflare-consent-poster.png" alt="Example of Cloudflare asking you to review Wrangler permissions" decoding="async">' +
        '<p>Review your account and the permissions listed on the page. If you agree, click <strong>Authorize</strong>.</p>' +
        '<figcaption>' + escape(caption) + '</figcaption></figure>';
    }
    const moving = file.endsWith('.webp');
    const image = '<img alt="' + escape(alt) + '" src="' + escape(poster) + '" decoding="async">';
    const content = moving ? '<button type="button" class="preview-picture" data-preview-toggle' +
      ' data-preview-poster="' + escape(poster) + '" data-preview-motion="' + escape(file) + '"' +
      ' aria-pressed="false" aria-label="Play or pause example: ' + escape(alt) + '">' + image + '</button>' : image;
    return '<figure data-preview-page' + (index ? ' hidden' : '') + '>' + content +
      '<figcaption>' + escape(caption) + '</figcaption></figure>';
  }
  function walkthrough(pictures) {
    const selected = [...new Set(pictures ?? [])].filter(id => Object.hasOwn(previews, id));
    if (!selected.length) return '';
    return '<template data-step-help><details class="lesson"><summary>Watch how to do this step</summary>' +
      '<div class="popup-loops">' + selected.map(id => figure(id,0)).join('') + '</div></details></template>';
  }
  function markup(key, pictures) {
    // Flow owns screen selection; only this pinned local catalogue may supply paths.
    if (!Array.isArray(pictures)) return '';
    const selected = [...new Set(pictures)].filter(id => Object.hasOwn(previews, id));
    if (!selected.length) return '';
    // Only the still illustration belongs beside the prompt. Keep all the
    // keyboard-operable walkthroughs in the current step's Help template.
    if (selected.some(id => previews[id].file?.endsWith('.webp'))) {
      const {poster,alt,caption} = previews[selected[0]];
      return '<section class="popup-loops"><h2 class="sr-only">What you’ll see</h2><figure>' +
        '<img alt="' + escape(alt) + '" src="' + escape(poster) + '" decoding="async">' +
        '<figcaption>' + escape(caption) + '</figcaption></figure></section>' +
        walkthrough(selected);
    }
    return '<section class="popup-loops" data-preview-gallery><h2 class="sr-only">What you’ll see</h2>' +
      selected.map(figure).join('') + (selected.length > 1 ?
        '<p class="preview-dots" aria-hidden="true">' + selected.map((_, index) => '<i' + (index ? '' : ' class="on"') + '></i>').join('') + '</p>' : '') +
      '</section>';
  }
  function bind(doc) {
    if (!doc || bound.has(doc)) return;
    bound.add(doc);
    const media = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: true };
    const hovered = new WeakSet(), focused = new WeakSet(), pinned = new WeakMap(), failed = new WeakSet();
    function show(button, play) {
      if (!button?.dataset.previewMotion) return;
      const active = !!play && !media.matches && !failed.has(button);
      const source = active ? button.dataset.previewMotion : button.dataset.previewPoster;
      const image = button.querySelector('img');
      if (image && image.getAttribute?.('src') !== source) image.src = source;
      button.setAttribute('aria-pressed', String(active));
    }
    function update(button) {
      show(button, pinned.has(button) ? pinned.get(button) : hovered.has(button) || focused.has(button));
    }
    function target(event) { return event.target.closest?.('[data-preview-toggle]'); }
    function leave(button, set) {
      set.delete(button); pinned.delete(button); update(button);
    }
    doc.addEventListener('pointerover', event => {
      const button = target(event);
      if (button && !button.contains(event.relatedTarget)) { hovered.add(button); update(button); }
    });
    doc.addEventListener('pointerout', event => {
      const button = target(event);
      if (button && !button.contains(event.relatedTarget)) leave(button, hovered);
    });
    doc.addEventListener('focusin', event => {
      const button = target(event);
      if (button) { focused.add(button); update(button); }
    });
    doc.addEventListener('focusout', event => {
      const button = target(event);
      if (button && !button.contains(event.relatedTarget)) leave(button, focused);
    });
    doc.addEventListener('click', event => {
      const button = target(event);
      if (button) { pinned.set(button, pinned.has(button) ? !pinned.get(button) : true); update(button); return; }
      const navigation = event.target.closest?.('[data-preview-step]');
      if (!navigation || navigation.disabled) return;
      const gallery = navigation.closest('[data-preview-gallery]');
      const pages = [...gallery.querySelectorAll('[data-preview-page]')];
      const current = pages.findIndex(page => !page.hidden);
      const next = current + Number(navigation.dataset.previewStep);
      if (!Number.isInteger(next) || next < 0 || next >= pages.length) return;
      gallery.querySelectorAll('[data-preview-toggle]').forEach(picture => {
        hovered.delete(picture); focused.delete(picture); pinned.delete(picture); show(picture, false);
      });
      pages.forEach((page, index) => { page.hidden = index !== next; });
      gallery.querySelector('[data-preview-count]').textContent = (next + 1) + ' of ' + pages.length;
      gallery.querySelectorAll('[data-preview-step]').forEach(control => {
        control.disabled = Number(control.dataset.previewStep) < 0 ? next === 0 : next === pages.length - 1;
      });
      // Keep keyboard focus on an available control at either end of the gallery.
      if (navigation.disabled) gallery.querySelector('[data-preview-step]:not(:disabled)')?.focus();
    });
    doc.addEventListener('error', event => {
      const button = target(event);
      if (button && !failed.has(button)) { failed.add(button); show(button, false); }
    }, true);
    // Galleries advance by themselves (never while pointed at, focused or with reduced motion).
    const cycle = typeof setInterval === 'function' && doc.querySelectorAll ? setInterval(() => {
      if (media.matches) return;
      doc.querySelectorAll('[data-preview-gallery]').forEach(gallery => {
        const pages = [...gallery.querySelectorAll('[data-preview-page]')];
        if (pages.length < 2 || gallery.matches?.(':hover, :focus-within')) return;
        const current = Math.max(0, pages.findIndex(page => !page.hidden));
        const next = (current + 1) % pages.length;
        pages.forEach((page, index) => { page.hidden = index !== next; });
        gallery.querySelectorAll('.preview-dots i').forEach((dot, index) => dot.classList.toggle('on', index === next));
      });
    }, 4500) : null;
    cycle?.unref?.();
    media.addEventListener?.('change', () => doc.querySelectorAll('[data-preview-toggle]').forEach(button => {
      pinned.delete(button); hovered.delete(button); focused.delete(button); show(button, false);
    }));
  }
  // One still picture beside one calm line, shown on the screen just before the real prompt.
  function still(id, line) {
    if (!Object.hasOwn(previews, id)) return '';
    const { poster, alt } = previews[id];
    return '<figure class="prompt-next" data-preview-gallery><img alt="' + escape(alt) + '" src="' + escape(poster) +
      '" decoding="async"><figcaption>' + escape(line) + '</figcaption></figure>';
  }
  const api = Object.freeze({ markup, bind, still, walkthrough });
  global.SetupPopupLoops = api;
})(typeof window === 'object' ? window : globalThis);
