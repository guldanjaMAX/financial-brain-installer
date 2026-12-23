// OWNERWORDS R1. An owner who lost every passkey runs `brain recover-passkey`.
// On an installed Brain nothing turns the audit log on and nothing stores the owner's
// address, so the last step always refuses. The page must say so BEFORE the device makes
// a passkey that this Brain can never accept, and it must name a way back that works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { recoveryAuthorization } from '../../operations/passkey-recovery.mjs';
import { RECOVERY_JS, recoveryPage } from '../src/lib/passkey-recovery-page.js';

const ORIGIN = 'https://brain.invalid';
const HEADERS = { Origin: ORIGIN, 'X-Brain-App': '1' };

// Exactly what Setup and an update leave behind: a Brain, no audit settings, no address row.
async function installedBrain() {
  const f = await createProductFixture();
  const marker = f.first('SELECT instance FROM ingest_removal_generation WHERE id=1');
  const generation = f.first('SELECT session_generation FROM install_state WHERE id=1').session_generation;
  const a = recoveryAuthorization({ installation: marker.instance, origin: ORIGIN, generation, now: Date.now() });
  await f.DB.prepare(a.statement.sql).bind(...a.statement.params).run();
  return { f, ceremony: a.ceremony };
}

// Runs the real page script with made-up browser parts.
async function openPage(f, ceremony, answer) {
  const nodes = { recover: { disabled: false, on: {}, addEventListener(k, fn) { this.on[k] = fn; } }, status: { textContent: '' } };
  let passkeysMade = 0;
  const browser = {
    location: { hash: ceremony ? '#ceremony=' + ceremony : '', pathname: '/auth/recovery' }, history: { replaceState() {} },
    document: { getElementById: (id) => nodes[id] },
    navigator: { credentials: { create: async () => { passkeysMade++; const e = new Error('no device here'); e.name = 'NotAllowedError'; throw e; } } },
    fetch: answer ?? ((path, options) => f.post(path, JSON.parse(options.body), { ...HEADERS })),
  };
  new Function(...Object.keys(browser), RECOVERY_JS)(...Object.values(browser));
  if (!nodes.recover.disabled) await nodes.recover.on.click();
  return { status: nodes.status.textContent, passkeysMade };
}

test('a Brain that cannot finish recovery says so before the device makes a passkey', async () => {
  const { f, ceremony } = await installedBrain();
  try {
    const seen = await openPage(f, ceremony);
    assert.equal(seen.passkeysMade, 0, 'no passkey may be made that this Brain can never accept');
    assert.match(seen.status, /No passkey was made and nothing changed\./);
    assert.match(seen.status, /In Claude on this computer, say "I need a new passkey for my Brain"\./, 'one next step');
    assert.doesNotMatch(seen.status, /expired|cancelled|replacement passkey first/);
  } finally { f.close(); }
});

test('the next step on that page works: this same Brain gives a new sign-in link and accepts it', async () => {
  const { f, ceremony } = await installedBrain();
  try {
    assert.match((await openPage(f, ceremony)).status, /new passkey for my Brain/);
    const invite = await f.post('/api/admin/auth/invite', {}, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(invite.status, 200);
    const code = new URL((await invite.json()).url).hash.replace('#enroll=', '');
    const options = await f.post('/auth/register/options', { code }, HEADERS);
    assert.equal(options.status, 200, 'the link opens the ordinary passkey step');
    assert.ok((await options.json()).challenge);
  } finally { f.close(); }
});

test('a Brain that did not answer is not called one that cannot do it', async () => {
  const { f, ceremony } = await installedBrain();
  try {
    const seen = await openPage(f, ceremony, async () => Response.json({ code: 'recovery_unavailable' }, { status: 503 }));
    assert.equal(seen.passkeysMade, 0);
    assert.match(seen.status, /did not answer\. No passkey was made\./);
    assert.doesNotMatch(seen.status, /cannot replace|replacement passkey first/);
    const offline = await openPage(f, ceremony, async () => { throw new TypeError("offline"); });
    assert.equal(offline.passkeysMade, 0);
    assert.equal(offline.status, seen.status);
  } finally { f.close(); }
});

test('a page opened without its link names the next step, not an installer', async () => {
  const { f } = await installedBrain();
  try {
    const seen = await openPage(f, '');
    assert.match(seen.status, /say "I need a new passkey for my Brain"\./);
    assert.doesNotMatch(seen.status, /installer/);
  } finally { f.close(); }
});

test('the page never says a notice was or will be sent, because nothing sends it', async () => {
  const words = (await recoveryPage().text()) + RECOVERY_JS;
  assert.doesNotMatch(words, /notices? (will be|are) queued/i);
});
