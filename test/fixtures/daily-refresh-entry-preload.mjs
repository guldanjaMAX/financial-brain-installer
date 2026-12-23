import { register, syncBuiltinESMExports } from "node:module";
import { isMainThread } from "node:worker_threads";
import child from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";

// The real entry point runs with synthetic plan and scheduler dependencies.
// Native scheduling, credentials and network access remain forbidden.
if (isMainThread) {
  if (process.env.DAILY_ENTRY_PLATFORM) {
    Object.defineProperty(process, "platform", { value: process.env.DAILY_ENTRY_PLATFORM });
  }
  const NativeDate = Date;
  const fixed = NativeDate.parse("2026-11-02T18:05:06.789Z");
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [fixed])); }
    static now() { return fixed; }
  };
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]) {
    child[name] = () => { throw new Error("unexpected host command in daily fixture"); };
  }
  child.spawnSync = (file, args) => {
    if (/[\\/]whoami\.exe$/iu.test(String(file)) && JSON.stringify(args) === JSON.stringify(["/user", "/fo", "csv", "/nh"])) {
      return { status: 0, stdout: '"fixture-user","S-1-5-21-1000"' };
    }
    throw new Error("unexpected host command in daily fixture");
  };
  const fixture = JSON.parse(readFileSync(process.env.DAILY_ENTRY_FIXTURE, "utf8"));
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://financialbrain.ai/api/help-intake");
    assert.equal(fixture.mode, "current");
    const body = JSON.parse(init.body);
    assert.equal(body.synthetic, true);
    assert.equal(body.reply_to, "help-probe@example.invalid");
    appendFileSync(fixture.events, "help-probe\n");
    return Response.json({ ok: true, reference_id: body.reference_id, synthetic: true });
  };
  syncBuiltinESMExports();
  register(import.meta.url);
}

export async function load(url, context, nextLoad) {
  if (url === new URL("../../operations/brain-lifecycle-lock.mjs", import.meta.url).href) {
    return { format: "module", shortCircuit: true, source: `
      import { acquireBrainLifecycleLock, withBrainLifecycleLockWait as wait } from ${JSON.stringify(`${url}?fixture-real`)};
      export * from ${JSON.stringify(`${url}?fixture-real`)};
      import { appendFileSync, readFileSync } from 'node:fs';
      const fixture = JSON.parse(readFileSync(process.env.DAILY_ENTRY_FIXTURE, 'utf8'));
      export async function withBrainLifecycleLockWait(options, task) {
        if (!fixture.mode.startsWith('update-')) return wait(options, task);
        // The updater keeps its lease through finish checks, even after
        // clearing the transaction. Exercise the real timeout without sleeping.
        const updater = acquireBrainLifecycleLock(options);
        try {
          appendFileSync(fixture.events, 'update-locked\\n');
          return await wait({ ...options, waitMs: 0 }, task);
        } finally { updater.release(); }
      }
    ` };
  }
  if (url === new URL("../../operations/current-user-file.mjs", import.meta.url).href) {
    return { format: "module", shortCircuit: true, source: `
      import assert from 'node:assert/strict';
      import { realpathSync } from 'node:fs';
      import { dirname, isAbsolute, relative, sep } from 'node:path';
      import { restrictWindowsFileToCurrentUser as file, restrictWindowsDirectoryToCurrentUser as directory, ensureWindowsBrainDirectoryAccess as repair } from ${JSON.stringify(`${url}?fixture-real`)};
      export * from ${JSON.stringify(`${url}?fixture-real`)};
      function settings(path, options) {
        const root = realpathSync(dirname(process.env.DAILY_ENTRY_FIXTURE));
        const suffix = relative(root, realpathSync(path));
        assert.ok(suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
        return { ...options, username: 'fixture-user', environment: { SystemRoot: 'C:/Windows' },
          runAcl(_file, args) { assert.equal(args[0], path); return { status: 0 }; } };
      }
      // The synthetic Windows entry still reaches the real DACL decision,
      // while its already-healthy ACL read stays inside this scratch fixture.
      export function ensureWindowsBrainDirectoryAccess(options = {}) {
        return repair({ ...options, environment: { SystemRoot: 'C:/Windows' },
          runProbe(_file, _args, native) {
            settings(native.env.BRAIN_ACL_DIRECTORY, options);
            return { status: 0, stdout: Buffer.from(JSON.stringify({ sid: 'S-1-5-21-1000', protected: false, inheritable: false })) };
          },
          runAcl() { assert.fail('healthy daily fixture unexpectedly requested ACL repair'); },
        });
      }
      export function restrictWindowsFileToCurrentUser(path, options) { return file(path, settings(path, options)); }
      export function restrictWindowsDirectoryToCurrentUser(path, options) { return directory(path, settings(path, options)); }
    ` };
  }
  if (url === new URL("../../brain.mjs", import.meta.url).href) {
    return { format: "module", shortCircuit: true, source: `
      import { readFileSync, appendFileSync } from 'node:fs';
      const fixture = JSON.parse(readFileSync(process.env.DAILY_ENTRY_FIXTURE, 'utf8'));
      export async function buildConfiguredDailyPlan() { return fixture.plan; }
      let reads = 0;
      export async function readSourceFreshness() {
        return { sources: [{ name: 'second', receipt: { last_successful_run_at: ++reads === 1 ? '2026-11-01T18:05:06.789Z' : '2026-11-02T18:05:06.789Z' } }] };
      }
      export async function cmdLoad() {
        appendFileSync(fixture.events, 'source-run\\n');
        return { status: 'complete' };
      }
      export async function cmdIngestRemote(_manifest, _path, flags) {
        appendFileSync(fixture.events, JSON.stringify(flags) + '\\n');
        return { created: 1, updated: 0 };
      }
    ` };
  }
  if (url === new URL("../../operations/daily-refresh-scheduler.mjs", import.meta.url).href) {
    return { format: "module", shortCircuit: true, source: `
      import { readFileSync, appendFileSync } from 'node:fs';
      export { buildDailyRefreshDefinition } from ${JSON.stringify(`${url}?fixture-real`)};
      // Post-run capture repair imports the scheduler's other pure helpers.
      // Preserve those exports while substituting only this fixture's reads.
      export * from ${JSON.stringify(`${url}?fixture-real`)};
      const fixture = JSON.parse(readFileSync(process.env.DAILY_ENTRY_FIXTURE, 'utf8'));
      let detected = false;
      export function readDailyRefreshUpdateTransaction() {
        if (!fixture.mode.startsWith('update-')) return null;
        if (detected && fixture.mode === 'update-cleared') return null;
        detected = true;
        appendFileSync(fixture.events, 'transaction-open\\n');
        return { phase: 'recovery_required', snapshot: { definition: fixture.registered } };
      }
      export function statusDailyRefreshSchedule() {
        appendFileSync(fixture.events, 'schedule-read\\n');
        if (fixture.mode === 'generic') throw new Error(fixture.privateError);
        return { installed: true, enabled: true, state: { definition: fixture.registered },
          plan_matches_registered_definition: fixture.mode === 'current' };
      }
    ` };
  }
  return nextLoad(url, context);
}
