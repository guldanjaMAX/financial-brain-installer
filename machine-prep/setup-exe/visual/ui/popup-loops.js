/* Optional, local illustrations of Setup handoffs. */
(() => {
  'use strict';
  const previews = {
  "download-warning": {
    "file": "media/download-warning.webp",
    "poster": "media/download-warning-poster.png",
    "alt": "Browser download warning and download choice",
    "caption": "Review the file, then click Download suspicious file."
  },
  "ready": {
    "file": "media/ready.webp",
    "poster": "media/ready-poster.png",
    "alt": "Setup confirmation with Yes highlighted",
    "caption": "Review the Setup message, then click Yes."
  },
  "windows": {
    "file": "media/windows.webp",
    "poster": "media/windows-poster.png",
    "alt": "Windows approval with Yes highlighted",
    "caption": "Check the app and publisher, then click Yes."
  },
  "claude": {
    "file": "media/claude.webp",
    "poster": "media/claude-poster.png",
    "alt": "Claude sign-in options with Google highlighted",
    "caption": "Choose your approved Claude sign-in method."
  },
  "claude-wait": {
    "file": "media/claude-wait.webp",
    "poster": "media/claude-wait-poster.png",
    "alt": "Account chooser with account details blurred",
    "caption": "Choose the account approved for this setup."
  },
  "claude-authorize": {
    "file": "media/claude-authorize.webp",
    "poster": "media/claude-authorize-poster.png",
    "alt": "Claude Code permissions and Authorize button",
    "caption": "Read the permissions, then click Authorize."
  },
  "google": {
    "file": "media/google.webp",
    "poster": "media/google-poster.png",
    "alt": "Google warning with Advanced highlighted",
    "caption": "For the setup app you trust, click Advanced."
  },
  "google-warning-continue": {
    "file": "media/google-warning-continue.webp",
    "poster": "media/google-warning-continue-poster.png",
    "alt": "Google warning with app link highlighted",
    "caption": "For the setup app you trust, choose its link."
  },
  "google-wait": {
    "file": "media/google-wait.webp",
    "poster": "media/google-wait-poster.png",
    "alt": "Google permissions and Continue button",
    "caption": "Review the requested read access, then click Continue."
  },
  "passkey": {
    "file": "media/passkey.webp",
    "poster": "media/passkey-poster.png",
    "alt": "Create owner passkey button highlighted",
    "caption": "Click Create my owner passkey."
  },
  "passkey-wait": {
    "file": "media/passkey-wait.webp",
    "poster": "media/passkey-wait-poster.png",
    "alt": "Device prompt for PIN or fingerprint",
    "caption": "Use your device PIN, face or fingerprint."
  },
  "plan-check": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Check that Paid shows Current plan."
  },
  "plan-upgrade": {
    "file": "media/plan-upgrade.webp",
    "poster": "media/plan-upgrade-poster.png",
    "alt": "Workers Paid card and Upgrade button",
    "caption": "Review Paid and its cost before choosing Upgrade."
  },
  "windows.ready": {
    "file": "media/windows.webp",
    "poster": "media/windows-poster.png",
    "alt": "Windows approval with Yes highlighted",
    "caption": "Check the app and publisher, then click Yes."
  },
  "claude-open": {
    "file": "media/claude.webp",
    "poster": "media/claude-poster.png",
    "alt": "Claude sign-in options with Google highlighted",
    "caption": "Choose your approved Claude sign-in method."
  },
  "google-open": {
    "file": "media/google.webp",
    "poster": "media/google-poster.png",
    "alt": "Google warning with Advanced highlighted",
    "caption": "For the setup app you trust, click Advanced."
  },
  "passkey.start": {
    "file": "media/passkey.webp",
    "poster": "media/passkey-poster.png",
    "alt": "Create owner passkey button highlighted",
    "caption": "Click Create my owner passkey."
  },
  "passkey.choice": {
    "file": "media/passkey.webp",
    "poster": "media/passkey-poster.png",
    "alt": "Create owner passkey button highlighted",
    "caption": "Click Create my owner passkey."
  },
  "plan-open": {
    "file": "media/plan-upgrade.webp",
    "poster": "media/plan-upgrade-poster.png",
    "alt": "Workers Paid card and Upgrade button",
    "caption": "Review Paid and its cost before choosing Upgrade."
  },
  "plan-wait": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Check that Paid shows Current plan."
  },
  "cloudflare.paid": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Check that Paid shows Current plan."
  },
  "plan-stop": {
    "file": "media/plan-check.webp",
    "poster": "media/plan-check-poster.png",
    "alt": "Workers Paid plan showing Current plan",
    "caption": "Check that Paid shows Current plan."
  }
};
  const supplemental = {"setup.welcome":["download-warning"],"claude-wait":["claude-authorize"],"google-open":["google-warning-continue"],"google":["google-warning-continue"]};
  const escape = value => value.replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  function stop(figure) {
    const image = figure.querySelector('img');
    const button = figure.querySelector('button');
    image.src = image.dataset.poster;
    button.textContent = 'Play animation';
    button.setAttribute('aria-pressed', 'false');
  }
  function markup(key) {
    const entries = [key, ...(Object.hasOwn(supplemental, key) ? supplemental[key] : [])]
      .filter(id => Object.hasOwn(previews, id)).map(id => previews[id]);
    if (!entries.length) return '';
    return '<details class="popup-loops"><summary>See a setup example</summary>' +
      entries.map(({ file, poster, alt, caption }) =>
        '<figure><img loading="lazy" alt="' + escape(alt) + '" src="' + escape(poster) +
        '" data-poster="' + escape(poster) + '" data-loop="' + escape(file) + '">' +
        '<figcaption>Example. ' + escape(caption) + '</figcaption>' +
        '<button type="button" class="secondary popup-loop-toggle" aria-pressed="false">Play animation</button></figure>'
      ).join('') + '</details>';
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('.popup-loop-toggle');
    if (!button || motion.matches) return;
    const figure = button.closest('figure');
    const image = figure.querySelector('img');
    if (button.getAttribute('aria-pressed') === 'true') { stop(figure); return; }
    image.src = image.dataset.loop;
    button.textContent = 'Show still image';
    button.setAttribute('aria-pressed', 'true');
  });
  document.addEventListener('toggle', event => {
    const panel = event.target;
    if (panel.matches('.popup-loops') && !panel.open) panel.querySelectorAll('figure').forEach(stop);
  }, true);
  motion.addEventListener('change', event => {
    if (event.matches) document.querySelectorAll('.popup-loops figure').forEach(stop);
  });
  window.SetupPopupLoops = Object.freeze({ markup });
})();
