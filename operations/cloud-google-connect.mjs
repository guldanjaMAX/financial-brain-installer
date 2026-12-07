import { randomBytes } from 'node:crypto';
import { googleCloudPlan } from '../worker/src/lib/google-cloud-plan.js';
const KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI', 'GOOGLE_TOKEN_SEAL_KEY'];
const fail = message => { throw new Error(message); };
export function cloudGoogleConfiguration(manifest) {
  if (manifest.operations?.cloud_google_enabled !== true || (manifest.infrastructure?.cloudflare?.storage ?? 'd1') !== 'd1')
    fail('Enable operations.cloud_google_enabled on the reviewed D1 Brain first.');
  if (manifest.operations.cloud_google_observability_reviewed !== true)
    fail('Review callback logging and set operations.cloud_google_observability_reviewed before configuring Google.');
  const domain = manifest.brain?.domain;
  if (typeof domain !== 'string' || !domain || domain !== domain.trim()) fail('The deployed Brain HTTPS hostname is missing.');
  const url = new URL(domain.includes('://') ? domain : `https://${domain}`);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash)
    fail('The deployed Brain address must be one HTTPS hostname.');
  const plan = manifest.operations.cloud_google_sources === undefined ? null : googleCloudPlan(manifest.operations.cloud_google_sources);
  if (plan?.gmail && (manifest.corpora?.gmail?.enabled !== true || (manifest.corpora.gmail.since ?? null) !== plan.gmail.since))
    fail('Gmail source preparation must match the enabled manifest source and its date floor.');
  if (plan?.drive) {
    const { enabled, oauth_secret, ...scope } = manifest.corpora?.google_drive ?? {};
    if (enabled !== true || JSON.stringify(scope) !== JSON.stringify(plan.drive.scope))
      fail('Drive source preparation must match the enabled manifest folder scope exactly.');
  }
  return { origin: url.origin, redirect: `${url.origin}/api/oauth/google/callback`, plan };
}
export function cloudGoogleBindings(manifest) {
  const { plan } = cloudGoogleConfiguration(manifest);
  return [ { type:'plain_text', name:'GOOGLE_OAUTH_OBSERVABILITY_REVIEWED', text:'1' },
    ...(plan ? [{ type:'plain_text', name:'GOOGLE_CLOUD_SOURCES', text:JSON.stringify(plan) }] : []) ];
}
export async function configureCloudGoogle(manifest, {
  env = process.env, listSecrets, readSettings, writeSettings, writeSecrets,
  randomKey = () => randomBytes(32).toString('base64'), write = console.log,
}) {
  const config = cloudGoogleConfiguration(manifest);
  try {
    let settings = await readSettings();
    if (!settings || !Array.isArray(settings.bindings) || settings.bindings.some(b => typeof b?.name !== 'string') ||
        settings.observability?.enabled === true || settings.observability?.logs?.enabled === true ||
        settings.observability?.traces?.enabled === true || settings.logpush === true || settings.tail_consumers?.length)
      fail('logging');
    const inventory = await listSecrets();
    if (!Array.isArray(inventory) || inventory.some(n => typeof n !== 'string')) fail('inventory');
    const names = new Set(inventory), missing = KEYS.filter(k => !names.has(k));
    // Never mix a new OAuth client with an unreadable old key or silently rotate
    // a seal key. Partial writes require explicit custody repair in the dashboard.
    if (missing.length && missing.length !== KEYS.length) fail('partial');
    if (missing.length) {
      if (![env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET].every(v => typeof v === 'string' && v.length > 0 && v.length <= 8192 && !/[\s\u0000-\u001f\u007f]/.test(v))) fail('credentials');
      const seal = randomKey();
      if (Buffer.from(seal, 'base64').length !== 32 || Buffer.from(seal, 'base64').toString('base64') !== seal) fail('key');
      await writeSecrets({ GOOGLE_CLIENT_ID:env.GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET:env.GOOGLE_CLIENT_SECRET,
        GOOGLE_OAUTH_REDIRECT_URI:config.redirect, GOOGLE_TOKEN_SEAL_KEY:seal });
    }
    const after = await listSecrets();
    if (!Array.isArray(after) || !KEYS.every(k => after.includes(k))) fail('readback');
    // Re-read after Wrangler writes. The pinned Wrangler upload path preserves
    // opaque bindings with type=inherit; never replay a redacted secret value.
    // PATCH only bindings, leaving unrelated Worker settings in place.
    settings = await readSettings();
    const wanted = [{ type:'plain_text', name:'CLOUD_GOOGLE_ENABLED', text:'1' }, ...cloudGoogleBindings(manifest)];
    const replaced = new Set([...wanted.map(b => b.name), 'GOOGLE_CLOUD_SOURCES']);
    const retained = new Set([...settings.bindings.filter(b => !replaced.has(b.name)).map(b => b.name), ...after]);
    await writeSettings({ bindings:[...Array.from(retained, name => ({ name, type:'inherit' })), ...wanted] });
    const verified = await readSettings();
    const custody = await listSecrets();
    if (!Array.isArray(custody) || !after.every(name => custody.includes(name)) ||
        !Array.isArray(verified?.bindings) || !wanted.every(b => verified.bindings.some(v => v.name === b.name && v.type === b.type && v.text === b.text))) fail('readback');
    write(`Next: open ${config.origin}/app?view=access and choose Connect Google.`);
    return { configured:true };
  } catch {
    // Wrangler and provider errors may echo request data. Keep their text private.
    fail('Cloud Google configuration is unverified. Check callback logging, the four Worker secret names and secure environment input, then retry. Existing secret values were preserved.');
  }
}
