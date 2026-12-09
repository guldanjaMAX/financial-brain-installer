import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const apply = process.env.CODE24_TEST_APPLY === '1';
const child = fileURLToPath(new URL('./code24-evidence-apply.mjs', import.meta.url));

globalThis.fetch = () => { throw new Error('Unexpected network request'); };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/scripts/run-approved-release-update.mjs')) {
      const applySources = {
        '../doctor.mjs': 'export function localToolEnvironment(environment) { return environment; }',
        '../operations/windows-runtime-context.mjs': 'export function verifyWindowsRuntime() { return "verified"; }',
        '../operations/approved-release-update.mjs': `export async function runApprovedReleaseUpdate(options, deps) {
          deps.afterCheckpoint('applying');
          try {
            await deps.apply({ owner: options, runtime: { cli: ${JSON.stringify(child)} },
              verifyDispatch() {}, setupBeforeLoads: true });
          } catch {
            throw Object.assign(new Error('fixture apply child failed'), { code: 'APPROVED_RELEASE_APPLY' });
          }
        }`,
      };
      const source = (apply && applySources[specifier]) || {
        '../doctor.mjs': 'export function localToolEnvironment() { throw new Error("Unexpected launcher"); }',
        '../brain.mjs': 'export function readApprovedReleaseUpdateCompletion() { throw new Error("synthetic-secret at host.example.invalid"); }',
      }[specifier];
      if (source) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
