import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dailyRefreshIdentity } from '../operations/daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition } from '../operations/daily-refresh-scheduler.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { refreshDailyBankFeed } from '../operations/bank-feed-daily.mjs';

// What an owner reads after each kind of morning. Every name and count is made up.
const YESTERDAY = '2026-12-21T12:00:00.000Z', FIVE = '2026-12-22T12:00:00.000Z', LATE = '2026-12-22T18:40:00.000Z';
const KINDS = { gmail: 'gmail', drive: 'drive', calendar: 'calendar', documents: 'upload', bank_activity: 'bank_activity' };

function finished(name, at, change = {}) {
  return { kind: KINDS[name], status: 'ready', state: 'ok', last_check_at: at, last_successful_run_at: at,
    latest_run: { run_id: `${name}-${at}`, outcome: 'completed', metrics_version: 1, started_at: at, finished_at: at, walk_complete: true,
      files_seen: 2, docs_added: 2, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, docs_withheld: 0, ...change } };
}

async function morning(t, { at = FIVE, loads = {}, bank = { complete: true }, offline = false, platform = 'darwin' } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-morning-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.manifest.json'), manifest = { brain: { domain: 'fixture.invalid' } };
  const windows = platform === 'win32', principal = windows ? 'sid:S-1-5-21-101' : 'uid:501';
  writeFileSync(path, JSON.stringify(manifest));
  const ready = (key, name) => ({ key, run_key: key, source_names: [name], class: 'machine-pull', owner: 'daily-task', status: 'ready' });
  const plan = { identity: dailyRefreshIdentity(manifest, principal), manifest_path: path, manifest_path_hash: `sha256:${'a'.repeat(64)}`,
    manifest_content_hash: `sha256:${'b'.repeat(64)}`, source_plan_hash: `sha256:${'c'.repeat(64)}`, cron: '0 5 * * *',
    timezone: 'America/Phoenix', max_runtime_minutes: 45, enabled: true, ready: true,
    sources: [{ key: 'bank_feed', enabled: true, class: 'server-managed' }, ready('gmail', 'gmail'), ready('google_drive', 'drive'),
      ready('calendar', 'calendar'), ready('upload', 'documents')] };
  const definitionOptions = { platform, nodePath: windows ? 'C:\\fixture\\node.exe' : '/fixture/node' };
  const hash = buildDailyRefreshDefinition(plan, { ...definitionOptions, includeOwnerLogon: true }).definition_hash;
  const inventory = Object.fromEntries(Object.keys(KINDS).map(name => [name, finished(name, YESTERDAY)]));
  const lines = [], runs = [];
  let ledger = null, turns = null;
  const result = await runDailyRefreshCli(path, {
    home, principal, platform, definitionOptions, ...(windows ? { environment: { USERNAME: 'fixture', SystemRoot: 'C:\\Windows' }, runAcl: () => ({ status: 0 }) } : {}),
    expectedDefinitionHash: hash, brainModule: {}, buildPlan: async () => plan,
    inspectSchedule: () => ({ installed: true, enabled: true, plan_matches_registered_definition: true,
      registered_node_usable: true, registered_runner_usable: true, state: { owned: true, definition: { definition_hash: hash } } }),
    acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null, now: () => new Date(at),
    catchupAttemptStore: { read: () => null, write() {} }, writeReceipt() {}, writeFailureLog() {}, imessageRepair: { repair: async () => null },
    progressStore: { read: () => ledger, write: value => { ledger = structuredClone(value); } },
    turnStore: { read: () => turns, write: value => { turns = structuredClone(value); } },
    readCheckpoint: () => ({ checkpoint_revision: 'fixture', phase: 'recent', queued_work: null }),
    readFreshness: async () => {
      if (offline) throw Object.assign(new Error('fetch failed'), { code: 'NETWORK_UNREACHABLE' });
      return structuredClone(inventory);
    },
    runBankFeed: async () => {
      if (offline) throw new Error('fetch failed');
      const checked = typeof bank === 'function' ? await bank(at) : bank;
      if (checked.complete && !checked.read_before) inventory.bank_activity = finished('bank_activity', at);
      return checked;
    },
    runSource: async source => {
      runs.push(source.key);
      if (offline) throw Object.assign(new Error('fetch failed'), { code: 'NETWORK_UNREACHABLE' });
      const name = source.source_names[0], load = loads[source.key]?.(at);
      if (load instanceof Error) throw load;
      inventory[name] = load?.row ?? finished(name, at);
      return { status: 'complete', loaded: 1, partial: 0, ...load?.result,
        entries: [{ key: source.key, manifestKey: source.key, status: 'loaded', counts: [{ created: 2, updated: 0, unchanged: 0 }], ...load?.entry }] };
    },
    log: line => lines.push(String(line)),
  });
  assert.ok(runs.length >= 4, 'every planned source was asked');
  return { status: result.status, lines, result };
}

const clock = at => at === LATE ? '11:40 AM' : '5:00 AM';
const unreadable = { upload: at => ({
  row: { ...finished('documents', at, { outcome: 'failed', docs_failed: 22,
    unread_inputs: { version: 1, count: 22, reasons: { extraction_failed: 22 }, retrying: 0, review: 22 } }),
  status: 'error', state: 'broken', last_successful_run_at: YESTERDAY },
  result: { status: 'partial', partial: 1 },
  entry: { status: 'partial', local_checks: [{ source: 'documents', run_id: `documents-${at}`, failedReads: 22 }] } }) };
const setAside = { upload: at => ({
  row: finished('documents', at, { outcome: 'partial', provider_check_complete: true, docs_refused: 22, docs_withheld: 22,
    withheld_reasons: { local_file_unsupported: 22 } }),
  result: { status: 'partial', partial: 1 },
  entry: { status: 'partial', local_checks: [{ source: 'documents', run_id: `documents-${at}`, reasons: { local_file_unsupported: 22 } }] } }) };
const attachments = { gmail: at => ({
  row: finished('gmail', at, { provider_check_complete: true, unread_inputs: { version: 1, count: 8057, reasons: { attachment: 8057 }, retrying: 0, review: 8057 } }),
  entry: { gmail_set_aside_count: 9312, gmail_set_aside_reasons: { unsupported_attachment: 9312 } } }) };
const mailLeft = () => {
  let window = 0;
  const step = () => ({ checkpoint_revision: `r${Math.min(window, 1)}`, phase: 'history', queued_work: window ? 120 : 140 });
  return { gmail: () => { const progress_before = step(); window++; return { result: { more_history: true, status: 'partial', partial: 1, progress_before, progress_checkpoint: step() },
    entry: { status: 'partial', gmail_budget_state: 'progress', gmail_run_id: `sync_${'d'.repeat(32)}` } }; } };
};
// The real check of the banks, asked of a Brain that holds these made-up banks.
const banks = (...connections) => at => refreshDailyBankFeed({ base: 'https://fixture.invalid', adminKey: 'fixture', now: () => Date.parse(at),
  request: async url => Response.json(url.endsWith('/health') ? { status: 'ok' } : url.endsWith('/sync') ? { ran: 0, items: [] }
    : { configured: true, connections: connections.map(({ health, ...bank }) => ({ institution_label: 'Example Bank', status: 'connected',
      connected_at: YESTERDAY, ...bank, health: { last_attempt_at: at, last_successful_sync_at: at, ...health } })) }) });
const signIn = { status: 'reauth_required', health: { last_successful_sync_at: YESTERDAY, last_error_code: 'simplefin_login_required' } };
const silent = { status: 'error', health: { last_successful_sync_at: '2026-12-19T12:00:00.000Z', last_error_code: 'BANK_SYNC_FAILED' } };
const LOOK = 'a look. Open Access, then Banks, to see what to do. Your saved records are still available.';
const UNFINISHED = 'Catching up: Bank activity: The bank check did not finish. The next update will try again. Your saved records are still available.';
const backlog = { google_drive: () => ({ result: { more_history: true }, entry: { status: 'partial',
  drive_backlog: { read: 3, waiting: 346, retries: 82, feed_caught_up: true, file_errors: false } } }) };

for (const { name, options = {}, status, headline, line, on = ['darwin', 'win32'] } of [
  { name: 'everything is fine', options: { bank: banks({}, {}) }, status: 'complete', headline: 'OK' },
  { name: 'Drive still has files waiting', options: { loads: backlog }, status: 'partial', headline: 'Catching up',
    line: 'Catching up: Google Drive is partly loaded. 3 files came in. 346 more are still waiting and will be tried again at the next update.' },
  { name: '22 files could not be read', options: { loads: unreadable }, status: 'partial', headline: 'Needs you',
    line: 'Needs you: Saved files: 22 files could not be read. All other files were checked. Open each one and save it again, ' +
      'or take it out of the folder. The next update will try again.' },
  { name: '22 files of a kind the Brain cannot read', options: { loads: setAside }, status: 'complete', headline: 'OK',
    line: 'OK: Saved files is up to date. 22 files set aside (22 unsupported file type); nothing you need to do. Checked Dec 22, 5:00 AM.' },
  { name: 'email attachments could not be read', options: { loads: attachments }, status: 'complete', headline: 'OK',
    line: 'OK: Gmail is up to date. Some email attachments could not be read; nothing you need to do. Checked Dec 22, 5:00 AM.' },
  { name: 'mail is not finished', options: { loads: mailLeft() }, status: 'partial', headline: 'Catching up',
    line: 'Catching up: Gmail is catching up with 120 messages left in this batch for the next scheduled update.' },
  { name: 'a bank wants a new sign-in', options: { bank: banks({}, signIn) }, status: 'partial', headline: 'Needs you',
    line: `Needs you: Bank activity: One bank needs ${LOOK}` },
  { name: 'one bank wants a new sign-in and one is silent for three days', options: { bank: banks(signIn, silent) }, status: 'partial', headline: 'Needs you',
    line: `Needs you: Bank activity: 2 banks need ${LOOK}` },
  { name: 'an account waits for the choice of its owner', options: { bank: banks({ accounts_needing_owner: 1, health: { last_successful_sync_at: null } }) },
    status: 'partial', headline: 'Needs you', line: `Needs you: Bank activity: One bank needs ${LOOK}` },
  { name: 'one bank needs its owner and one is asked again by itself', status: 'partial', headline: 'Needs you',
    options: { bank: { complete: false, bank_status: { connections: [{ needs_attention: true }, { needs_attention: true, try_again: 'today' }] } } },
    line: `Needs you: Bank activity: One bank needs ${LOOK}` },
  { name: 'a new bank still loads for the first time', options: { bank: banks({}, { health: { last_successful_sync_at: null } }) },
    status: 'partial', headline: 'Catching up', line: UNFINISHED },
  { name: 'the bank check did not finish', options: { bank: { complete: false } }, status: 'partial', headline: 'Catching up', line: UNFINISHED },
  // Only the Windows daily asks for a bank read of the same morning and comes back for it.
  { name: 'the bank was read just before the update', options: { bank: { complete: true, read_before: true } }, on: ['win32'],
    status: 'partial', headline: 'Catching up', line: UNFINISHED },
  { name: 'the computer slept until late morning', options: { at: LATE }, status: 'complete', headline: 'OK' },
]) for (const platform of on) test(`the owner words after a morning when ${name} (${platform})`, async t => {
  const { status: word, lines } = await morning(t, { ...options, platform });
  assert.equal(word, status);
  assert.equal(lines[0], `Daily update: ${headline}.`);
  const others = lines.slice(1).filter(value => value !== line);
  assert.equal(lines.length, 6, lines.join('\n'));
  assert.equal(others.length, line ? 4 : 5, lines.join('\n'));
  for (const other of others) assert.match(other, new RegExp(`^OK: .* is up to date\\. Checked Dec 22, ${clock(options.at)}\\.$`, 'u'));
});

test('failed is the word only when nothing at all worked', async t => {
  const offline = await morning(t, { at: LATE, offline: true });
  assert.equal(offline.status, 'failed');
  assert.equal(offline.lines[0], 'Daily update: Needs you.');
  assert.equal(offline.lines[1], UNFINISHED);
  assert.ok(offline.lines.slice(2).every(line => line.startsWith('Needs you: ')), offline.lines.join('\n'));
  const stopped = () => Object.assign(new Error('synthetic stop'), { code: 'NETWORK_UNREACHABLE' });
  const loads = { gmail: stopped, calendar: stopped, upload: stopped, google_drive: stopped };
  assert.equal((await morning(t, { loads, bank: { complete: false } })).status, 'failed', 'a bank that needs a look proves no work');
  const partly = await morning(t, { loads: { ...loads, ...backlog }, bank: { complete: false } });
  assert.equal(partly.status, 'partial', 'three files came in, so the morning did not fail');
  assert.equal(partly.result.sources.filter(source => source.status === 'failed').length, 3, 'each stopped source keeps its own word');
});
