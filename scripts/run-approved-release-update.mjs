#!/usr/bin/env node
import { lstatSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localToolEnvironment } from '../doctor.mjs';
import { withManifestSettingsLock } from '../operations/manifest-settings-lock.mjs';
import { runApprovedReleaseUpdate } from '../operations/approved-release-update.mjs';
import {
  readApprovedUpdateOwner, readActiveRuntimeState, publishActiveRuntimeState,
  applyEvidencePrefix, approvedReleaseError, isSetupOwnedManifest, resolveInstalledActiveRuntime,
  writeApprovedReleaseIncomplete,
} from '../operations/installed-active-runtime.mjs';
import { resolveWindowsPowerShellPath } from '../operations/npm-cli-runtime.mjs';
import { verifyWindowsRuntime } from '../operations/windows-runtime-context.mjs';
import { publicBytes } from './check-install-page-version.mjs';

function exec(executable, args, options) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}
const here = fileURLToPath(import.meta.url);
const helper = join(dirname(here), 'invoke-public-npm-install.ps1');
// From the exact legacy Setup runtime-package-pin.json. A new Setup passes its
// own embedded pin. A folder name or the installed package cannot supply it.
const legacyBase = Object.freeze({ runDirectory: '0436', version: '0.4.36',
  runtimeSha256: '017fc594fb66d70633231e4f71ef76fe968dc024dbf2992e4e575e32af4639da' });
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

function context(options) {
  return { platform: process.platform, arch: process.arch, environment: process.env, ...options };
}

async function assetFetch(input, init) {
  let url = new URL(input);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetch(url, { ...init, redirect: 'manual', credentials: 'omit' });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || init.redirect !== 'follow') break;
    url = new URL(location, url);
    if (url.protocol !== 'https:' || !assetHosts.has(url.hostname) || url.port || url.username || url.password) break;
  }
  throw approvedReleaseError('APPROVED_RELEASE_REDIRECT');
}

function windowsDependencies({ environment, observeApplyGuard, observeChildFailure }, report) {
  const node = process.execPath;
  const env = localToolEnvironment(environment, {
    PATH: [dirname(node), environment.PATH ?? environment.Path].filter(Boolean).join(';'),
    NPM_CONFIG_OFFLINE: environment.NPM_CONFIG_OFFLINE ?? environment.npm_config_offline,
    BRAIN_NO_WRANGLER_LOGIN: environment.BRAIN_NO_WRANGLER_LOGIN,
  });
  const child = { env, windowsHide: true, maxBuffer: 256 * 1024 };
  const read = (url, limit) => publicBytes(url, limit, { fetchImpl: assetFetch });
  const dispatch = (verifyDispatch, executable, args, options = child) => {
    verifyDispatch();
    return exec(executable, args, options);
  };
  const dispatchChild = async (mode, verifyDispatch, args, options) => {
    verifyDispatch();
    try { return await exec(node, args, options); }
    catch (error) {
      observeChildFailure?.({ mode, error });
      throw error;
    }
  };
  return {
    read,
    async readHealth(owner) {
      return JSON.parse(await read('https://' + owner.domain + '/health', 64 * 1024));
    },
    stage: ({ owner, target, archivePath, verifyDispatch }) =>
      dispatch(verifyDispatch, resolveWindowsPowerShellPath({ environment }), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', helper,
        '-OutsidePackage', '-Version', target.release, '-Archive', archivePath,
        '-ExpectedSha256', target.installer.sha256, '-ManifestPath', owner.manifestPath, '-StageOnly',
      ]),
    // StageOnly holds the helper's npm install lock when it publishes tools.
    // Dispatch the same ordinary update here so no PowerShell subprocess can
    // resolve the target again or launch it after our proof has expired.
    async apply({ owner, runtime, verifyDispatch, setupBeforeLoads }) {
      const args = [runtime.cli, 'update', owner.manifestPath];
      const recordGuard = setupBeforeLoads && observeApplyGuard;
      if (setupBeforeLoads) args.push('--setup-before-first-load');
      try {
        return await dispatchChild('apply', verifyDispatch, args, recordGuard
          ? { ...child, env: { ...env, BRAIN_SETUP_UPDATE_APPLY_RECEIPT: '1' } }
          : child);
      } catch (error) {
        if (recordGuard && typeof error?.stderr === 'string') {
          const line = error.stderr.split(/\r?\n/u).find(value => value.startsWith(applyEvidencePrefix));
          if (line && line.length <= 256) {
            try {
              const observation = JSON.parse(line.slice(applyEvidencePrefix.length));
              if (observation && Object.hasOwn(observation, 'pendingPhase') &&
                  Object.hasOwn(observation, 'ownerVersion') && Object.hasOwn(observation, 'activeRuntimeVersion')) {
                observeApplyGuard(observation);
              }
            }
            catch { /* Keep the original apply failure. */ }
          }
        }
        throw error;
      }
    },
    async readback({ owner, runtime, requireCompletion, verifyDispatch, setupBeforeLoads }) {
      const script = join(runtime.packageRoot, 'scripts', 'run-approved-release-update.mjs');
      const version = await dispatchChild('readback', verifyDispatch, [runtime.cli, '--version'], { ...child, timeout: 30_000 });
      const { stdout } = await dispatchChild('readback', verifyDispatch, [script, '--target-readback', owner.manifestPath,
        (requireCompletion ? 'completed' : 'initial') + (setupBeforeLoads ? '-setup' : '')],
        { ...child, timeout: 120_000 });
      return { ...JSON.parse(stdout), cliVersion: version.stdout.trim() };
    },
    afterCheckpoint: phase => report?.({ schemaVersion: 1, phase }),
  };
}

function run(options, dependencies) {
  const input = context(options);
  if (!dependencies && input.platform === 'win32' &&
      verifyWindowsRuntime([process.execPath, here], input.environment) !== 'verified') {
    throw approvedReleaseError('APPROVED_RELEASE_WINDOWS_CONTEXT');
  }
  return runApprovedReleaseUpdate(input, dependencies ?? windowsDependencies(input, options.report));
}

export function runSetupApprovedReleaseUpdate(options, dependencies) {
  return run(options, dependencies);
}

// Only the verified kit supplies this pin. Never infer it from the installed files.
export function seedSetupActiveRuntime(options) {
  const input = context({ ...options, setupWindowsOwner: true });
  if (input.base?.runDirectory !== '0436' || input.base.version !== '0.4.48') {
    throw approvedReleaseError('APPROVED_RELEASE_OWNER');
  }
  const owner = readApprovedUpdateOwner(input);
  return withManifestSettingsLock(owner.statePath, () => {
    const observe = () => {
      const current = readApprovedUpdateOwner(input);
      if (current.identity !== owner.identity || current.manifestSha256 !== owner.manifestSha256 ||
          current.setupProof !== owner.setupProof) throw approvedReleaseError('APPROVED_RELEASE_OWNER');
      return readActiveRuntimeState(input, current);
    };
    const { stored, state } = observe();
    if (stored) return; // Includes an active newer release or an interrupted update.
    if (owner.version !== state.base.version) throw approvedReleaseError('APPROVED_RELEASE_OWNER');
    publishActiveRuntimeState(owner, state, () => {
      if (observe().stored) throw approvedReleaseError('APPROVED_RELEASE_STATE');
    });
    const saved = observe();
    if (!saved.stored || JSON.stringify(saved.state) !== JSON.stringify(state)) {
      throw approvedReleaseError('APPROVED_RELEASE_STATE');
    }
  });
}

export async function runOwnerApprovedReleaseUpdate(options, dependencies) {
  const { manifestPath, environment } = context(options);
  const local = environment.LOCALAPPDATA;
  const legacyManifest = local && join(local, 'FinancialBrainClient', '0436', 'brain.manifest.json');
  const base = legacyManifest && resolve(manifestPath).toLowerCase() === legacyManifest.toLowerCase() ? legacyBase : undefined;
  if (base && !Object.hasOwn(options, 'base')) {
    const input = context(options);
    const owner = readApprovedUpdateOwner(input);
    if (lstatSync(owner.statePath, { throwIfNoEntry: false })) {
      const { state } = readActiveRuntimeState(input, owner);
      if (state.base.runDirectory === '0436' && state.base.version === '0.4.48') {
        return run({ ...options, base: state.base, setupWindowsOwner: true }, dependencies);
      }
    }
  }
  return run({ base, ...options }, dependencies);
}

export function isSetupApprovedReleasePath(manifestPath, environment = process.env) {
  return isSetupOwnedManifest(context({ manifestPath, environment }));
}

async function main([mode, manifestPath, directory, version, runtimeSha256, ...extra], evidence) {
  const [expectedArchiveSha256] = extra;
  if (!manifestPath || !isAbsolute(manifestPath) || (extra.length &&
      (mode !== '--finish' || extra.length !== 1 || !/^[a-f0-9]{64}$/u.test(expectedArchiveSha256)))) {
    throw approvedReleaseError('APPROVED_RELEASE_ARGUMENTS');
  }
  if (mode === '--target-readback' && ['completed', 'initial', 'completed-setup', 'initial-setup'].includes(directory) &&
      version === undefined) {
    const { readApprovedReleaseUpdateCompletion, readFinishedBrain, readSetupUpdateReadiness } = await import('../brain.mjs');
    const before = readApprovedReleaseUpdateCompletion(manifestPath);
    const mayFinish = before === 'verified' || (directory.startsWith('initial') && before === 'unverified');
    const beforeLoads = directory.endsWith('-setup');
    const ready = mayFinish && (beforeLoads ? await readSetupUpdateReadiness(manifestPath)
      : (await readFinishedBrain(manifestPath)).finished === true);
    const completion = readApprovedReleaseUpdateCompletion(manifestPath);
    return { completion, [beforeLoads ? 'prepared' : 'finished']: ready && before === completion };
  }
  if (mode === '--seed-finish' && directory === '0436' && version === '0.4.48' && /^[a-f0-9]{64}$/u.test(runtimeSha256)) {
    return seedSetupActiveRuntime({ manifestPath, base: { runDirectory: directory, version, runtimeSha256 } });
  }
  if (mode === '--owner' && directory === undefined) return runOwnerApprovedReleaseUpdate({ manifestPath });
  if (['--finish', '--finish-before-first-load', '--resolve'].includes(mode) && directory && version && runtimeSha256) {
    const options = context({ ...evidence.options, base: { runDirectory: directory, version, runtimeSha256 },
      setupBeforeLoads: mode === '--finish-before-first-load', expectedArchiveSha256,
      observeApplyGuard: observation => { evidence.applyGuard = observation; },
      observeChildFailure: child => { evidence.child = child; },
      report(event) {
        evidence.options.lastCheckpoint = event.phase;
        console.error(JSON.stringify(event));
      },
    });
    if (mode === '--resolve') return resolveInstalledActiveRuntime(options);
    await runSetupApprovedReleaseUpdate({ ...options, writeFinish: result => console.log(JSON.stringify(result)) });
    return;
  }
  throw approvedReleaseError('APPROVED_RELEASE_ARGUMENTS');
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  const args = process.argv.slice(2);
  const [mode, manifestPath, runDirectory, version, runtimeSha256] = args;
  const setupStep = process.env.BRAIN_SETUP_UPDATE_STEP === 'update-before-finish' || mode === '--finish-before-first-load'
    ? 'update-before-finish' : null;
  const evidence = { options: context({ manifestPath, setupStep, lastCheckpoint: process.env.BRAIN_SETUP_UPDATE_CHECKPOINT,
    base: runDirectory && version && runtimeSha256 ? { runDirectory, version, runtimeSha256 } : undefined }) };
  try {
    const result = await main(args, evidence);
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    const fallback = !/^APPROVED_RELEASE_[A-Z_]+$/u.test(error?.code);
    const code = fallback ? 'APPROVED_RELEASE_INCOMPLETE' : error.code;
    // The Setup bridge promotes every adapter failure except CONTRACT to diagnostic 24.
    if (!error?.releaseIncompleteSite && (code === 'APPROVED_RELEASE_INCOMPLETE' ||
        (setupStep && code !== 'APPROVED_RELEASE_CONTRACT'))) {
      const adapterMode = fallback ? 'fallback' : mode === '--resolve' ? mode : 'apply';
      const site = fallback ? 'cli-fallback' : evidence.applyGuard ? 'apply-check' : null;
      writeApprovedReleaseIncomplete(evidence.options, adapterMode, site, evidence.applyGuard, evidence.child);
    }
    console.log(JSON.stringify({ schemaVersion: 1, status: 'incomplete', code }));
    process.exitCode = 1;
  }
}
