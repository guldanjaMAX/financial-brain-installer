/** Read-only installation completion contract. No credentials, writes or I/O
 * live in the evaluator. Readers own bounded observations; a failed reader
 * becomes a named gap rather than hiding the other checks or exposing errors.
 */
import { providerNoChangeCheckAt } from '../worker/src/lib/source-receipt.js';
import { dailyTaskReadiness } from './daily-source-coverage.mjs';
import {observeUpdateFinishCheck} from './update-finish-checks.mjs';

const labels = Object.freeze({
  gmail: 'Gmail', drive: 'Google Drive', google_drive: 'Google Drive', calendar: 'Calendar',
  upload: 'your folder', folder: 'your folder', imap: 'Email', outlook: 'Outlook',
  zoom: 'Zoom', quickbooks: 'QuickBooks', quickbooks_desktop: 'QuickBooks Desktop',
  imessage: 'Messages', whatsapp: 'WhatsApp', bank_activity: 'your bank', bank_feed: 'your bank',
  local_folder: 'your folder', chosen_folders: 'your chosen folders', microsoft: 'Outlook', 'iphone-backup': 'Messages',
});
const label = kind => Object.hasOwn(labels, kind) ? labels[kind] : 'a connected source';
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value.replace(/(T\d\d:\d\d:\d\d)Z$/u, '$1.000Z');
// A source whose own full check finished and found nothing counts as loaded.
function loaded(row, asOf) {
  const receipt = row.receipt;
  if (!receipt) return false;
  // Age alone does not undo first load. Proof from a previous registration
  // or after the observation cannot establish it for this source.
  const inScope = value => timestamp(value) &&
    (receipt.registered_at == null || timestamp(receipt.registered_at) && Date.parse(value) >= Date.parse(receipt.registered_at)) &&
    (asOf == null || timestamp(asOf) && Date.parse(value) <= Date.parse(asOf));
  return [receipt.first_stored_ingest_at, receipt.last_stored_ingest_at, receipt.last_successful_run_at].some(inScope) ||
    inScope(providerNoChangeCheckAt(row.kind, receipt.latest_run)) && inScope(receipt.latest_run.started_at);
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function readableConfiguration(manifest) {
  if (!record(manifest) || manifest.corpora !== undefined && !record(manifest.corpora)) return false;
  return Object.entries(manifest.corpora ?? {}).every(([key, config]) => key.startsWith('_') || record(config) &&
    (config.enabled === undefined || typeof config.enabled === 'boolean') &&
    (key !== 'bank_feed' || config.not_wanted === undefined || typeof config.not_wanted === 'boolean') &&
    (key !== 'upload' || config.folders === undefined || Array.isArray(config.folders) &&
      config.folders.every(folder => typeof folder === 'string' || record(folder))) &&
    (key !== 'chosen_folders' || config.version === 1 && Array.isArray(config.roots) &&
      config.roots.every(root => record(root) && typeof root.path === 'string' && root.path.length > 0 &&
        /^chosen-[a-f0-9]{24}$/u.test(root.source) && record(root.binding))));
}

function expectedSources(manifest, planned = []) {
  return Object.entries(manifest.corpora ?? {}).flatMap(([key, config]) => {
    if (key.startsWith('_') || config?.enabled !== true || key === 'bank_feed') return [];
    // Exact source identifiers, with the same fixed names as the load registry.
    const fixed = { google_drive: 'drive', calendar: 'calendar', gmail: 'gmail', iphone_backup: 'iphone-backup',
      imessage: 'imessage', whatsapp: 'whatsapp', quickbooks_desktop: 'quickbooks_desktop', zoom: 'zoom' };
    const plannedNames = planned.find(source => source.key === key)?.source_names;
    const names = Array.isArray(plannedNames) && plannedNames.length ? plannedNames
      : key === 'local_folder' ? [config.source ?? 'documents']
      : key === 'chosen_folders' && Array.isArray(config.roots) && config.roots.length
      ? config.roots.map(root => root.source)
      : key === 'upload' && Array.isArray(config.folders) && config.folders.length
      ? config.folders.map(folder => typeof folder === 'object' ? folder.source || 'upload' : 'upload')
      : [fixed[key] ?? config.source ?? key];
    const kind = { google_drive: 'drive', local_folder: 'upload', chosen_folders: 'upload', iphone_backup: 'iphone-backup' }[key] ?? key;
    return [...new Set(names)].map(name => ({ name, kind }));
  });
}

// Absence is an observation only when both readers agree on the identity
// and the manifest explicitly rules out a scheduled load.
export function verifiedDailyOff(manifest, plan, schedule) {
  return manifest?.operations?.daily_refresh?.enabled === false &&
    plan?.enabled === false && plan.ready === true && Array.isArray(plan.sources) &&
    !plan.sources.some(source => source.enabled && source.class === 'machine-pull') &&
    schedule?.installed === false && schedule.enabled === false && schedule.verified === true &&
    !schedule.error && !schedule.failed && Boolean(plan.identity?.id) &&
    plan.identity.id === schedule.identity?.id;
}

/** Evaluate only observed facts. Output uses a closed code/message vocabulary
 * and source ordinals, never source names, paths, URLs, errors or confidence.
 * First-load proof survives a later failed refresh; connection/registration or
 * a started run alone does not prove that any records ever loaded.
 */
export function evaluateFinishedBrain(manifest, evidence = {}, { verifiedOffBeforeUpdate = false } = {}) {
  if (!readableConfiguration(manifest)) return { contract_version: 1, finished: false, missing: [
    { code: 'manifest_unavailable', message: "This Brain's saved setup could not be read." },
  ] };
  const missing = [];
  const add = (code, message, extra = {}) => missing.push({ code, message, ...extra });
  const daily = evidence.daily;
  if (!daily?.plan || !daily?.schedule) add('daily_unchecked', 'Daily refresh could not be checked.');
  else {
    const { plan, schedule } = daily;
    const readiness = dailyTaskReadiness(plan, schedule);
    if (schedule.installed !== true) {
      if (!verifiedOffBeforeUpdate || !verifiedDailyOff(manifest, plan, schedule)) {
        add('daily_missing', 'Daily refresh is not set up on this computer.');
      }
    }
    else if (schedule.enabled !== true || plan.enabled !== true) add('daily_off', 'Daily refresh is off.');
    else if (readiness || plan.ready !== true || schedule.plan_matches_registered_definition !== true ||
        schedule.registered_runner_usable !== true || schedule.registered_node_usable !== true) {
      add('daily_mismatch', 'Daily refresh needs to match your chosen sources and schedule on this computer.');
    }
  }

  const inventory = evidence.sources;
  if (inventory?.complete !== true || !Array.isArray(inventory.sources) ||
      inventory.sources.some(row => typeof row?.name !== 'string' || !row.name || typeof row.kind !== 'string')) {
    add('sources_unchecked', 'Connected sources could not all be checked.');
  } else {
    const connected = inventory.sources.filter(row => row.registered === true);
    const expected = expectedSources(manifest, daily?.plan?.sources);
    const rows = [...connected, ...expected.filter(wanted => !connected.some(row => row.name === wanted.name &&
      (row.kind === wanted.kind || wanted.kind === 'quickbooks' && row.kind === 'qbo')))];
    rows.forEach((row, index) => {
      if (!loaded(row, inventory.as_of)) add('source_not_loaded', `We could not tell if ${label(row.kind)} has loaded yet.`, { source_index: index + 1 });
    });
    // Older replies without registration evidence cannot certify an empty list.
    if (inventory.sources.some(row => row.registered !== true && row.registered !== false)) {
      add('sources_unchecked', 'Connected sources could not all be checked.');
    }
  }

  const optedOut = manifest.corpora?.bank_feed?.not_wanted === true && manifest.corpora?.bank_feed?.enabled !== true;
  if (!optedOut) {
    if (!Array.isArray(evidence.bank)) add('bank_unchecked', 'Your bank connection could not be checked.');
    else if (!evidence.bank.some(row => row?.state === 'connected' && row.ok === true)) {
      // A failed sync leaves a saved bank in the error state, even when
      // access still opens. A failed access check also cannot prove absence.
      const saved = evidence.bank.filter(row => row?.state !== 'removed');
      if (saved.some(row => !row?.mismatch && ['connected', 'error'].includes(row?.state))) {
        add('bank_check_failed', 'Your bank is connected. Its last check did not finish. Open Connections in your Brain.');
      } else if (saved.some(row => ['reauth_required', 'login_required', 'permission_revoked'].includes(row?.state))) {
        add('bank_attention', 'Your bank needs your help. Open Connections in your Brain.');
      } else if (saved.length || evidence.bank.some(row => row?.mismatch)) {
        add('bank_unchecked', 'Your bank connection could not be checked.');
      } else {
        add('bank_choice_needed', 'Connect your bank, or choose that you do not want a bank connection.');
      }
    }
  }
  if (evidence.claude?.reachable !== true) add('claude_unreachable', 'Claude is not connected to this Brain yet, or its connection could not be checked.');
  return { contract_version: 1, finished: missing.length === 0, missing };
}

/** Run every independent read, even when another fails. This check never
 * repairs a connection, starts a load, changes a task or gates owner answers.
 */
export async function checkFinishedBrain({ manifest, readers = {}, finishOptions }) {
  const keys = ['daily', 'sources', 'bank', 'claude'];
  if (finishOptions) {
    const observed = await Promise.all(keys.map(key => observeUpdateFinishCheck(() => readers[key](), {
      ...finishOptions, ...(finishOptions.retryHandled?.includes(key) ? {retryTransient: false} : {}),
    })));
    const evidence = Object.fromEntries(keys.map((key, index) => [key, observed[index].value]));
    const result = evaluateFinishedBrain(manifest, evidence, {
      verifiedOffBeforeUpdate: finishOptions.verifiedOffBeforeUpdate === true && observed[0].state === 'passed',
    });
    const confirmed = key => observed[keys.indexOf(key)].state === 'passed';
    const contradiction = result.missing.some(row =>
      row.code === 'claude_unreachable' && confirmed('claude') && evidence.claude?.reachable === false ||
      confirmed('daily') && evidence.daily?.plan?.enabled === true &&
        ['daily_missing', 'daily_off', 'daily_mismatch'].includes(row.code));
    return {...result, finish_state: result.finished ? 'passed'
      : contradiction ? 'mismatch' : 'not_finished'};
  }
  const settled = await Promise.allSettled(keys.map(key => Promise.resolve().then(() => readers[key]())));
  return evaluateFinishedBrain(manifest, Object.fromEntries(keys.map((key, index) =>
    [key, settled[index].status === 'fulfilled' ? settled[index].value : null])));
}

/** Render the same result for Setup, update and checkup without technical data. */
export function finishedBrainLines(result) {
  return [`Brain finished: ${result.finished ? 'yes' : 'no'}.`, ...result.missing.map(row => row.message)];
}
