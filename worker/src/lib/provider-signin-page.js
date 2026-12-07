import { reconnectUrl, signInCopy } from './provider-signin.js';

export function signInNotices(states) {
  const providers = new Set([...states.values()].filter(s => s.needsYou).map(s => s.detail.provider));
  return [...providers].sort().map(provider => `<aside role="status" class="mx-auto max-w-6xl px-4 py-3 sm:px-6 lg:px-8">
<p class="font-semibold">${signInCopy(provider)}</p><p>Your saved records are still available. New records may be missing.</p>
<a class="inline-flex min-h-11 items-center text-accent underline" href="${reconnectUrl(provider).replaceAll('&', '&amp;')}">Sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again</a></aside>`).join('');
}

// Local Microsoft and local Google credentials belong to the owner's computer.
// A Worker page cannot read or replace them. Keep that custody boundary explicit.
export function localSignInPage(provider) {
  const label = provider === 'google' ? 'Google' : 'Microsoft';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to ${label} again</title><link rel="stylesheet" href="/app/assets/google.css"><body><main class="task">
<a class="back" href="/app?view=sources">Back to Sources</a><h1 class="h1">Sign in to ${label} again</h1>
<p>Your saved records are still available. New records may be missing until sign-in is restored.</p>
<p>This source refreshes from your computer. In your connected assistant on that computer, say:</p>
<blockquote>Reconnect ${label} to my Brain.</blockquote><p>Your assistant starts the sign-in. It shows the sign-in link immediately, so you can open it if the browser does not open.</p>
<p>After sign-in, ask your assistant to refresh this source. The next successful refresh clears the sign-in notice.</p>
</main></body></html>`;
}
