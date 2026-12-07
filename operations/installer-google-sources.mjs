/** Setup owns activation; OAuth alone must never imply a complete import. */
import { readFileSync, existsSync, writeFileSync, renameSync, rmSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { safeIngestEnvironment } from './drive-scheduler.mjs';

export const GOOGLE_CORPORA = Object.freeze({drive:'google_drive', gmail:'gmail', calendar:'calendar'});
export function setupGoogleScopes(value = 'drive,gmail,calendar') {
  const scopes = typeof value === 'string' ? value.split(',') : [];
  if (!scopes.length || new Set(scopes).size !== scopes.length || scopes.some(key => !Object.hasOwn(GOOGLE_CORPORA,key))) {
    throw new Error('INSTALLER_GOOGLE_SCOPES_MISSING');
  }
  return scopes;
}
function save(path, value) {
  const temporary = `${path}.${randomBytes(16).toString('hex')}`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {flag:'wx',mode:0o600,flush:true});
    renameSync(temporary,path);
  } finally { rmSync(temporary,{force:true}); }
}

export function setupGoogleLoadEnvironment(environment = process.env) {
  const clean = safeIngestEnvironment(environment);
  // CurrentUser DPAPI and Windows helper resolution need these OS locators.
  // Do not inherit Setup pipes, proxy secrets, API keys or Node preload hooks.
  for (const key of ['SystemRoot','SYSTEMROOT','WINDIR','USERPROFILE','HOMEDRIVE','HOMEPATH',
    'APPDATA','LOCALAPPDATA','USERNAME','USERDOMAIN','ComSpec','BRAIN_NO_WRANGLER_LOGIN']) {
    if (typeof environment[key] === 'string') clean[key] = environment[key];
  }
  return clean;
}
export async function startSetupGoogleLoad(manifest, scopes, options = {}) {
  const fd = openSync(join(dirname(manifest),'SETUP-GOOGLE-LOAD.log'), 'a', 0o600);
  try {
    const child = (options.spawn ?? spawn)(process.execPath,
      [fileURLToPath(new URL('./installer-google-load.mjs',import.meta.url)),manifest,scopes.join(',')],
      {detached:true,windowsHide:true,stdio:['ignore',fd,fd],env:setupGoogleLoadEnvironment(options.environment ?? process.env)});
    await new Promise((resolve,reject) => { child.once('error',reject); child.once('spawn',resolve); });
    child.unref();
    return {started:true};
  } finally { closeSync(fd); }
}

function configurationKey(m, scopes) {
  return createHash('sha256').update(JSON.stringify({scopes,corpora:m.corpora,daily:m.operations?.daily_refresh})).digest('hex');
}

export async function activateSetupGoogleSources(manifest, scopes, identity, options) {
  const path = join(dirname(manifest),'SETUP-GOOGLE-SOURCES.json');
  options.assertSameBrain();
  const observed = JSON.parse(readFileSync(manifest,'utf8'));
  const saved = existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : null;
  // Finish may run while the starter holds the lifecycle lock. A completed
  // activation with unchanged source intent must be a read-only check.
  if (saved?.manifestIdentity === identity && saved.configured === configurationKey(observed,scopes) &&
      scopes.every(scope => saved.started?.includes(scope) || observed.corpora?.[GOOGLE_CORPORA[scope]]?.enabled !== true ||
        observed.operations?.daily_refresh?.sources?.[GOOGLE_CORPORA[scope]]?.state === 'held')) return {started:true};
  let sources;
  await options.withLock(async ({assertOwned = () => {}} = {}) => {
    const original = readFileSync(manifest,'utf8');
    const m = JSON.parse(original);
    options.assertSameBrain();
    const prior = existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : null;
    const same = prior?.manifestIdentity === identity;
    sources = scopes.filter(scope => {
      const key = GOOGLE_CORPORA[scope];
      // A later owner disable and an explicit daily hold always win over a retry.
      return m.operations?.daily_refresh?.sources?.[key]?.state !== 'held' &&
        !(same && prior.activated?.includes(scope) && m.corpora?.[key]?.enabled !== true);
    });
    m.corpora ??= {};
    for (const scope of sources) {
      const key = GOOGLE_CORPORA[scope];
      m.corpora[key] = {...m.corpora[key],enabled:true};
      if (scope === 'drive') {
        m.corpora[key].root_folder_ids ??= [];
        // Default Setup selects My Drive, including subfolders. Never enumerate
        // every shared drive the OAuth grant can see. Preserve reviewed roots,
        // shallow-root selection and exclusions.
        if (!m.corpora[key].root_folder_ids.length && m.corpora[key].include_my_drive_root_files !== true) {
          m.corpora[key].root_folder_ids = ["root"];
        }
      }
      if (m.operations?.daily_refresh?.sources) m.operations.daily_refresh.sources[key] = {state:'selected'};
    }
    if (!sources.length) return;
    if (readFileSync(manifest,'utf8') !== original) throw new Error('INSTALLER_RECORD_CHANGED');
    assertOwned();
    if (JSON.stringify(m) !== JSON.stringify(JSON.parse(original))) options.writeManifest(manifest,m,{
      expectedOriginalBytes:Buffer.from(original),backupLabel:`setup-google-${randomBytes(8).toString('hex')}`,
    });
    // Persist the activation before any fallible host work. A subsequent owner
    // disable must survive a retry even if task registration failed.
    save(path,{manifestIdentity:identity,activated:[...new Set([...(same ? prior.activated : []),...sources])],
      started:same ? prior.started ?? [] : []});
    const result = await options.installDaily(manifest);
    assertOwned();
    options.assertSameBrain();
    if (result?.schedule?.installed !== true || result.schedule.enabled !== true || result.schedule.verified !== true) {
      throw new Error('INSTALLER_GOOGLE_UNFINISHED');
    }
    save(path,{...JSON.parse(readFileSync(path,'utf8')),
      configured:configurationKey(JSON.parse(readFileSync(manifest,'utf8')),scopes)});
  });
  if (!sources.length) return {started:false};
  const prior = JSON.parse(readFileSync(path,'utf8'));
  const pending = sources.filter(scope => !prior.started.includes(scope));
  if (pending.length) {
    const result = await (options.startLoad ?? startSetupGoogleLoad)(manifest,pending);
    if (result?.started !== true) throw new Error('INSTALLER_GOOGLE_UNFINISHED');
    save(path,{...prior,started:[...new Set([...prior.started,...pending])]});
  }
  return {started:true};
}
