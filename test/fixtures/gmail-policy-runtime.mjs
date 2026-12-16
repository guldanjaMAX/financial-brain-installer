// This CLI fixture models provider and D1 state, not an installed dependency
// closure. Inject the existing runtime seam for this synthetic mailbox only.
// Production runtime hashing and its link refusal remain unchanged.
import { registerHooks } from 'node:module';
if (!process.env.BRAIN_GMAIL_POLICY_MODE || process.env.BRAIN_GOOGLE_TOKEN_STORE !== 'file') {
  throw new Error('Synthetic Gmail runtime fixture is not configured');
}
const googleAuth = new URL('../../connectors/google-auth.mjs', import.meta.url).href;
registerHooks({ load(url, context, nextLoad) {
  // A plaintext file would trigger Windows DPAPI migration. Supply only the
  // synthetic store here, keeping the real scope check and token provider.
  if (url === googleAuth) return {
    format: 'module', shortCircuit: true,
    source: `export * from ${JSON.stringify(googleAuth + '?gmail-policy')};
      export const loadTokens = () => ({ google: {
        client_id: "fixture-client", client_secret: null, refresh_token: "fixture-refresh", scopes: ["gmail"],
      } });`,
  };
  const result = nextLoad(url, context);
  if (!url.endsWith('/operations/ingest-removal-plan.mjs')) return result;
  const source = String(result.source);
  const target = 'request = requestIngestRemovalPlan, runtime = ingestRemovalRuntime,';
  if (source.split(target).length !== 2) throw new Error('Synthetic runtime seam missing or ambiguous');
  return { ...result, source: source.replace(target,
    'request = requestIngestRemovalPlan, runtime = () => "synthetic-gmail-runtime",') };
} });
