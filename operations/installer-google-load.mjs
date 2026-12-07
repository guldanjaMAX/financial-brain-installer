/** Detached, bounded starter. Ordinary daily imports own continuation. */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { setupGoogleScopes, GOOGLE_CORPORA } from './installer-google-sources.mjs';

export async function runSetupGoogleLoad(manifest, requested, options = {}) {
  const scopes = setupGoogleScopes(requested);
  const brain = options.brain ?? await import('../brain.mjs');
  // Re-read owner intent in the child, after the Setup lifecycle lock ended.
  const m = JSON.parse(readFileSync(manifest,'utf8'));
  const keys = scopes.map(scope => GOOGLE_CORPORA[scope]).filter(key => m.corpora?.[key]?.enabled === true &&
    m.operations?.daily_refresh?.sources?.[key]?.state !== 'held');
  if (!keys.length) return;
  return brain.runCliCommandWithCredentialBoundary('load', () => brain.cmdLoad(manifest, {
    flags:{only:keys.join(','),limit:'3'}, installerGoogleSample:true,
  }), {manifestPath:manifest});
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runSetupGoogleLoad(process.argv[2],process.argv[3]); }
  catch { console.error('Google starter load is incomplete. Check source status; daily imports will retry.'); process.exitCode=1; }
}
