/** Native owner task page. Its source ships directly, without a generated bundle. */
import { OWNER_PAGE_CSS } from './owner-page-style.js';
export const GOOGLE_PAGE_CSS = OWNER_PAGE_CSS + "\n[hidden]{display:none!important}.task>p{margin-top:1rem}";
// Keep browser code literal: Wrangler keepNames helpers must never leak into it.
export const GOOGLE_PAGE_JS = String.raw`(function mountGoogleConnection(doc, win, request = fetch) {
  const status = doc.getElementById('status');
  const connect = doc.getElementById('connect'), enableButton = doc.getElementById('enable');
  const check = doc.getElementById('check'), disconnect = doc.getElementById('disconnect');
  const link = doc.getElementById('signin-link');
  const marker = 'brain-google-connect';
  const pending = () => { try { return win.sessionStorage.getItem(marker) === '1'; } catch { return false; } };
  const remember = value => { try { if (value) win.sessionStorage.setItem(marker, '1'); else win.sessionStorage.removeItem(marker); } catch { /* Manual enable remains available. */ } };
  let busy = false;
  async function api(action, method = 'GET') {
    const controller = win.AbortController ? new win.AbortController() : null;
    let timer;
    const operation = async () => {
      const response = await request('/api/oauth/google/' + action, { method, credentials:'same-origin', redirect:'manual',
        headers:{ 'X-Brain-App':'1' }, cache:'no-store', ...(controller ? { signal:controller.signal } : {}) });
      if (!response.ok) throw new Error('unverified');
      return response.json();
    };
    try {
      return await Promise.race([operation(), new Promise((_, reject) => {
        timer = win.setTimeout?.(() => { controller?.abort(); reject(new Error('unverified')); }, 8000);
      })]);
    } finally { if (timer !== undefined) win.clearTimeout(timer); }
  }
  function show(value) {
    const enrolled = value.connected === true && value.enrollment?.enrolled === true;
    const selected = Array.isArray(value.enrollment?.sources) ? value.enrollment.sources.map(s => s.kind) : [];
    const names = { gmail:'Gmail', drive:'Drive', calendar:'Calendar' };
    const labels = selected.map(s => names[s]).filter(Boolean);
    const missing = ['gmail', 'drive'].filter(s => !selected.includes(s)).map(s => s === 'gmail' ? 'Gmail' : 'Drive');
    enableButton.hidden = Boolean(value.issue) || value.connected !== true || !['prepared','reconnect_ready'].includes(value.enrollment?.state);
    disconnect.hidden = value.connected !== true;
    connect.textContent = value.calendar_access_update ? 'Update Google access' : value.connected ? 'Reconnect Google' : 'Connect Google';
    status.textContent = value.issue && typeof value.message === 'string' ? value.message : enrolled
      ? 'Google is connected. Cloud refresh is enabled for ' + (labels.join(' and ') || 'the reviewed sources') + '. ' +
        (missing.length && labels.length ? missing.join(' and ') + ' is not enabled. ' : '') +
        'Check Sources for import progress and anything still missing.'
      : value.connected
        ? ['prepared','reconnect_ready'].includes(value.enrollment?.state)
          ? 'Google is connected. The reviewed sources are ready to enable.'
          : 'Google is connected. Cloud refresh is waiting for your installer to prepare the reviewed sources and stop older refresh tasks.'
        : 'Google is not connected. Connect your Google account to continue.';
  }
  async function refresh() {
    const value = await api('status');
    show(value);
    return value;
  }
  async function run(action) {
    if (busy) return;
    busy = true; connect.disabled = enableButton.disabled = check.disabled = disconnect.disabled = true;
    try { return await action(); }
    catch {
      status.textContent = link?.hidden === false
        ? 'Open the sign-in link below to continue. Your saved records are still available.'
        : 'Your Google connection could not be confirmed. Try again or check status. Your saved records are still available; new records may be missing.';
    } finally { busy = false; connect.disabled = enableButton.disabled = check.disabled = disconnect.disabled = false; }
  }
  const enable = () => run(async () => { await api('enroll', 'POST'); await refresh(); remember(false); });
  const start = () => run(async () => {
    status.textContent = 'Opening Google sign-in. A sign-in link will appear here when it is ready.';
    if (link) { link.hidden = true; link.removeAttribute?.('href'); }
    const result = await api('start', 'POST');
    const url = new URL(result.authorization_url);
    if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' || url.username || url.password) throw new Error('unverified');
    if (link) { link.href = url.href; link.hidden = false; }
    remember(true);
    win.location.assign(url.href);
  });
  connect.addEventListener('click', start);
  enableButton.addEventListener('click', enable);
  check.addEventListener('click', () => run(refresh));
  disconnect.addEventListener('click', () => run(async () => {
    await api('disconnect', 'POST'); remember(false); await refresh();
  }));
  const ready = run(async () => {
    const value = await refresh();
    if (pending() && !value.issue && value.connected && ['prepared','reconnect_ready'].includes(value.enrollment?.state)) {
      await api('enroll', 'POST'); await refresh(); remember(false);
    }
  });
  return { ready, start, enable, refresh };
})(document,window);`;
export function googleCloudPage() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Access | Google</title><link rel="stylesheet" href="/app/assets/google.css"><body><main class="task">
<a class="back" href="/app?view=access">Back to Access</a><h1 class="h1">Google</h1>
<p>Connect your Google account to read your approved Gmail, Drive and Calendar sources. Google access is read only. Connecting also enables cloud refresh for the sources you and your installer reviewed.</p>
<p>Existing records stay in your Brain when you disconnect. Connection status does not prove that every message or file has been imported.</p>
<p id="status" role="status" aria-live="polite">Checking Google connection...</p>
<p><a id="signin-link" hidden rel="noreferrer">Sign in to Google</a></p>
<div class="actions"><button id="connect" class="btn btn-primary">Connect Google</button>
<button id="enable" class="btn btn-primary" hidden>Enable reviewed sources</button><button id="check" class="btn btn-secondary">Check status</button>
<button id="disconnect" class="btn btn-secondary" hidden>Disconnect Google</button></div>
<noscript>Enable JavaScript to connect Google. Your installer can help check the connection.</noscript></main>
<script type="module" src="/app/assets/google.js"></script></html>`;
}
