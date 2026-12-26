import { randomToken } from './auth-store.js';
import { OWNER_PAGE_CSS, escapeHtml } from './owner-page-style.js';

// Small dedicated ceremony surface. Fragment capability stays in memory only.
export function recoveryPage(env = {}, hostname = '') {
  const nonce = randomToken(18);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Recover owner access</title><style nonce="${nonce}">${OWNER_PAGE_CSS}</style>
<body><main class="task"><h1 class="h1">Recover owner access</h1>
<p>${escapeHtml(env.BRAIN_NAME || 'Your Brain')} · Brain address <strong id="address">${escapeHtml(hostname)}</strong></p>
<p class="lede">Create a replacement passkey on this device. Completing recovery signs out every previous device and disconnects assistants.</p>
<button class="btn btn-primary" id="recover" type="button">Create replacement passkey</button><p id="status" role="status"></p><a href="/app">Go to sign in</a></main>
<script type="module" src="/auth/recovery/client.js"></script></body></html>`, { headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
  } });
}
export const RECOVERY_JS = `
const ceremony = new URLSearchParams(location.hash.slice(1)).get('ceremony');
history.replaceState(null, '', location.pathname);
const button = document.getElementById('recover'), status = document.getElementById('status');
const decode = s => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/') + '='.repeat((4-s.length%4)%4)), c => c.charCodeAt(0));
const encode = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
async function post(path, body) {
  const opening = path.endsWith('/options');
  let response;
  try {
    response = await fetch(path, { method:'POST', cache:'no-store', credentials:'omit',
      headers:{'Content-Type':'application/json','X-Brain-App':'1'}, body:JSON.stringify(body) });
    if (response.ok) return await response.json();
  } catch { throw new Error(opening ? 'no_answer' : 'retry'); }
  // The last step gives one refusal for a used link and for a passkey that
  // could not be checked, so only the first step can call the link expired.
  if (!opening) throw new Error('retry');
  if (response.status === 403) throw new Error('expired');
  const problem = await response.json().catch(() => null);
  throw new Error(problem?.code === 'recovery_not_ready' ? 'not_ready' : 'no_answer');
}
const nextStep = 'In Claude on this computer, say "I need a new passkey for my Brain".';
if (!ceremony) { button.disabled = true; status.textContent = 'This page was opened without its private link. ' + nextStep; }
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const options = await post('/auth/recovery/options', {ceremony});
    const credential = await navigator.credentials.create({publicKey:{challenge:decode(options.challenge),rp:options.rp,
      user:{id:crypto.getRandomValues(new Uint8Array(32)),name:'owner',displayName:'Owner'},
      pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-257}],timeout:120000,
      authenticatorSelection:{residentKey:'required',userVerification:'required'},attestation:'none'}});
    if (!credential) throw new Error('cancelled');
    await post('/auth/recovery/complete', {ceremony,clientDataJSON:encode(credential.response.clientDataJSON),
      attestationObject:encode(credential.response.attestationObject)});
    status.textContent = 'Recovery completed. Go to sign in with your replacement passkey.';
  } catch (error) {
    status.textContent = error.name === 'NotAllowedError' || error.message === 'cancelled'
      ? 'Passkey creation was cancelled. You can try again while this recovery is valid.'
      : error.message === 'expired' ? 'This recovery has expired or was already completed. Try signing in with the replacement passkey, or start recovery again.'
      : error.message === 'not_ready' ? 'This page cannot replace a lost passkey yet. No passkey was made and nothing changed. ' + nextStep
      : error.message === 'no_answer' ? 'Your Brain did not answer. No passkey was made. Wait a minute, then try again.'
      : 'Recovery could not be confirmed. Try signing in with the replacement passkey first. If it was not saved, you can retry recovery.';
    button.disabled = false;
  }
});
`;
