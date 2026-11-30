/* Local illustrations for the browser and device handoffs. */
(() => {
  'use strict';
  const previews = {
  "download-warning": {
    "file": "media/download-warning.webp",
    "poster": "media/download-warning-poster.png",
    "alt": "Browser download warning and download choice",
    "caption": "Check the download source and publisher before choosing to keep the file."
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
  const aliases = {
    welcome: 'download-warning', 'setup.welcome': 'download-warning',
    'claude-closed': 'claude', 'claude-timeout': 'claude',
    'passkey.start': 'passkey-wait'
  };
  const followups = {
    'claude-wait': ['Claude permissions', 'claude-authorize'],
    'google-open': ['Continue after the warning', 'google-warning-continue'],
    google: ['Continue after the warning', 'google-warning-continue']
  };
  const escape = value => value.replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  function figure(key) {
    const { file, poster, alt, caption } = previews[key];
    const tall = key === 'claude-wait' || key === 'claude-authorize';
    return '<figure><picture><source media="(prefers-reduced-motion: reduce)" srcset="' + escape(poster) + '">' +
      '<img alt="' + escape(alt) + '" src="' + escape(file) + '"' + (tall ? ' data-tall' : '') + '></picture>' +
      '<figcaption>' + escape(caption) + '</figcaption></figure>';
  }
  function markup(key) {
    const preview = Object.hasOwn(aliases, key) ? aliases[key] : key;
    if (!Object.hasOwn(previews, preview)) return '';
    const next = Object.hasOwn(followups, key) ? followups[key] : null;
    return '<div class="popup-loops">' + figure(preview) +
      (next ? '<details class="additional-loop step-links"><summary>' + next[0] + '</summary>' + figure(next[1]) + '</details>' : '') +
      '</div>';
  }
  window.SetupPopupLoops = Object.freeze({ markup });
})();
