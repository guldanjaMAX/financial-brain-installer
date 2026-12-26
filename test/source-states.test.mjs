// One source, one state, one sentence. The Settings page, the status line on the computer, the daily report, the
// status answer, the phone and the note in front of a search each had a rule of their own. In the same minute one
// Drive "stopped" in a search, was "behind" in the answer and "still loading" on the phone. This walks the table of
// states over every place: each one says the sentence of the table, with the same moment, and no place says a word
// that belongs to another state. The Worker, the commands and the daily run are the real ones. All data is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdSources, dailyFreshnessRows, readSourceFreshness } from '../brain.mjs';
import { dailyRefreshIdentity } from '../operations/daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition } from '../operations/daily-refresh-scheduler.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { ownerApp } from '../worker/test/helpers/owner-app.mjs';
import { SOURCE_STATES, stateAfterRun, stateSentence } from '../worker/src/lib/source-state.js';

const NOW = Date.parse('2026-12-24T19:30:00Z'), HOUR = 3_600_000, DAY = 24 * HOUR; // Thursday, 12:30 PM in Phoenix.
const iso = hours => hours === null ? null : new Date(NOW - hours * HOUR).toISOString();

/** The words that only one state may use, its sentence and its short words for a line that names several sources. This writes the table out a second time. */
const WORDS = {
  kept: ['is kept as it was', '{source} is kept as it was. It stays searchable and is no longer updated.'],
  sign_in: ['needs you to sign in again', '{source} needs you to sign in again. Nothing that came in after {date} is here.', ['needs you to sign in again', 'need you to sign in again']],
  repair: ['cannot load until it is repaired', '{source} cannot load until it is repaired. Nothing that came in after {date} is here.', ['cannot load until it is repaired', 'cannot load until they are repaired']],
  first_load: ['is still loading for the first time', '{source} is still loading for the first time.', ['is still loading for the first time', 'are still loading for the first time']],
  nothing_yet: ['has nothing loaded yet', '{source} has nothing loaded yet.', ['has nothing loaded yet', 'have nothing loaded yet']],
  by_hand: ['last added', '{source}: last added {date}. New files come in when you add them.'],
  unplanned: ['does not load by itself', '{source} does not load by itself. Nothing that came in after {date} is here.', ['does not load by itself', 'do not load by themselves']],
  still_loading: ['The full check is not finished yet', '{source}: new files do come in. The last one was saved {date}. The full check is not finished yet: 3 files are still waiting.', ['is not fully checked yet', 'are not fully checked yet']],
  loading_now: ['is loading now', '{source} is loading now. What came in after {date} may not be here yet.', ['is loading now', 'are loading now']],
  stopped: ['stopped loading', '{source} stopped loading. Nothing that came in after {date} is here.', ['stopped loading', 'stopped loading']],
  behind: ['is behind', '{source} is behind. Nothing that came in after {date} is here.', ['is behind', 'are behind']],
  waits: ['asked for a pause', '{source} is waiting, because its service asked for a pause. What came in after {date} may not be here yet. It goes on by itself.', ['waits, because its service asked for a pause', 'wait, because their service asked for a pause']],
  try_failed: ['the last try did not finish', '{source}: the last try did not finish. What came in after {date} may not be here yet. It tries again by itself.', ['did not finish its last try', 'did not finish their last try']],
  texts_wait: ['are still on the capture Mac', 'Some {source} conversations are still on the capture Mac and have not been delivered yet.', ['has conversations that are not loaded yet', 'have conversations that are not loaded yet']],
  not_confirmed: ['could not confirm that everything came in', '{source}: the last check could not confirm that everything came in. It checks again by itself.', ['could not be fully checked', 'could not be fully checked']],
  planned: ['Its next check is planned', '{source} was last checked {date}. Its next check is planned, and newer records are not here yet.', ['waits for its next planned check', 'wait for their next planned check']],
  up_to_date: ['is up to date', '{source} is up to date.', ['is up to date', 'are up to date']],
};

/** How each state comes about. Hours are hours ago. `front`: the search note that shows it, when the date is old enough. */
const CASES = {
  kept: { last: 30 * 24, retired: 24 },
  sign_in: { last: 96, status: 'error', reason: 'AUTH_EXPIRED', runs: [{ ago: 2, added: 0, error: 'AUTH_EXPIRED' }], at: 96, front: 'stopped' },
  repair: { kind: 'gmail', last: 96, status: 'error', reason: 'GMAIL_HISTORY_RECONCILIATION_REQUIRED', runs: [{ ago: 2, added: 0, error: 'GMAIL_HISTORY_RECONCILIATION_REQUIRED' }], at: 96, front: 'stopped' },
  first_load: { last: null, created: 3, status: 'indexing', reason: 'DRIVE_CHECKPOINT_PENDING', runs: [{ ago: 0.2, added: 0, open: true }] },
  nothing_yet: { kind: 'calendar', last: null, created: 30, status: 'pending' },
  by_hand: { kind: 'upload', name: 'papers', every: null, last: 20 * 24, at: 20 * 24 },
  unplanned: { kind: 'notion', every: null, last: 20 * 24, at: 20 * 24 },
  still_loading: { last: 122 * 24, saved: 2, status: 'pending', reason: 'GOOGLE_CONTENT_PENDING', waiting: 3, runs: [{ ago: 1, added: 54, failed: 3, error: 'GOOGLE_CONTENT_PENDING' }], at: 2, front: 'open' },
  loading_now: { last: 50, status: 'indexing', runs: [{ ago: 0.2, added: 0, open: true }], at: 50, front: 'stopped' },
  stopped: { last: 6 * 24, at: 6 * 24, front: 'stopped' },
  behind: { last: 40, at: 40, front: 'stopped' },
  waits: { last: 25, status: 'error', reason: 'RATE_LIMITED', runs: [{ ago: 1, added: 0, error: 'RATE_LIMITED' }], at: 25, front: 'stopped' },
  try_failed: { last: 25, status: 'error', reason: 'INGEST_FAILED', runs: [{ ago: 1, added: 0, error: 'INGEST_FAILED' }], at: 25, front: 'stopped' },
  texts_wait: { kind: 'imessage', last: 5, status: 'ready', reason: 'IMESSAGE_OPEN_CONVERSATIONS' },
  not_confirmed: { kind: 'gmail', last: 20, status: 'error', reason: 'INGEST_FAILED', runs: [{ ago: 1, added: 0, unchanged: 40, failed: 1, walk: 1, error: 'INGEST_FAILED' }] },
  planned: { kind: 'notion', every: 7 * 86400, last: 4 * 24, at: 4 * 24 },
  up_to_date: { last: 3 },
};

// Each place writes the same moment in its own way.
const zone = { timeZone: 'America/Phoenix' };
const text = (ms, options) => new Intl.DateTimeFormat('en-US', { ...zone, ...options }).format(ms).replace(/\s/g, ' ');
const time = ms => text(ms, { hour: 'numeric', minute: '2-digit' }), day = ms => text(ms, { weekday: 'long', month: 'long', day: 'numeric' });
const short = ms => text(ms, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const long = ms => `${day(ms)} at ${time(ms)}`;
const answered = ms => day(ms) === day(NOW) ? `today at ${time(ms)}` : day(ms) === day(NOW - DAY) ? `yesterday at ${time(ms)}` : `${long(ms)} (${Math.round((Date.parse(text(NOW, { dateStyle: 'short' })) - Date.parse(text(ms, { dateStyle: 'short' }))) / DAY)} days ago)`;
const LABEL = { drive: 'Google Drive', gmail: 'Gmail', calendar: 'Calendar', upload: 'Saved files', notion: 'Notion', imessage: 'Messages' };
const ANSWERED = { ...LABEL, calendar: 'Google Calendar', upload: 'Files from your computer (papers)', imessage: 'iMessage' }, PHONED = { ...LABEL, upload: 'Folder "Papers"' };

/** A Brain with this one source. */
async function brainWith(t, { kind = 'drive', name = kind, every = 86400, last, saved = last, status = 'ready', reason = null, runs = [], waiting = 0, created = 200 * 24, retired = null, files = 1 }) {
  const f = await ownerApp(t, { now: NOW, scope: 'structured-contributor' });
  f.source(name, kind, { created_at: iso(created), last_ingest_at: iso(last), last_complete_sweep_at: iso(last) });
  if (last !== null) await f.save(Array.from({ length: files }, (_, i) => ({ source_type: name, source_id: 'Harbor lease' + (i ? ` ${i}` : ''), title: 'Harbor lease' + (i ? ` ${i}` : ''), occurred_at: iso(last + 1), date_source: 'drive_modified',
    content: i ? `Part ${i} of the harbor lease of the sample shop: the rent is ${1000 + i} dollars a month and the tenant pays the water. `.repeat(12) : 'The harbor lease of the sample shop runs until June.', metadata: { extracted_as: 'text' } })));
  // Saving a file moves these clocks. Put them where this case needs them.
  f.raw('UPDATE sources SET status=?,stale_reason=?,last_ingest_at=?,last_complete_sweep_at=?,expected_refresh_seconds=? WHERE name=?', status, reason, iso(last), iso(last), every, name);
  f.raw('UPDATE corpus_stats SET last_ingest_at=? WHERE source=?', saved === null ? null : NOW - saved * HOUR, name);
  for (const { ago, added = 0, unchanged = 0, failed = 0, walk = 0, open = false, error = null } of runs) f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,error)
    VALUES (?,?,'incremental',?,?,?,?,?,0,?,0,?,1,?)`, `run-${ago}`, name, NOW - ago * HOUR - 60_000, open ? null : NOW - ago * HOUR, walk, added + unchanged + failed, added, unchanged, failed, error);
  if (waiting) f.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode,last_success_at,outcome) VALUES (?,?,'{}','v1','v1','{}','laptop',NULL,'enrolled')`, name, kind);
  for (let i = 0; i < waiting; i++) f.raw(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES (?,?,1,'blocked','DRIVE_CLOUD_EXTRACTION_PENDING')`, name, `item-${i}`);
  if (retired !== null) f.raw("INSERT INTO source_events(source_name,event,at,detail) VALUES (?,'retired',?,'x')", name, iso(retired));
  return { ...f, name, kind, daily: every !== null };
}

/** Every place that speaks about the source, as its owner reads it. The computer's commands and daily run ask the same Worker. */
async function everyPlace(t, f, { result, daily = f.daily, inventory: change = value => value } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'source-states-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.manifest.json'), manifest = { brain: { domain: 'brain.invalid' } };
  writeFileSync(path, JSON.stringify(manifest));
  const access = { resolveAdminKey: () => f.env.ADMIN_KEY, fetchImpl: (url, init) => f.worker.fetch(new Request(url, init), f.env, { waitUntil() {} }) };
  const get = async (url, headers) => (await f.worker.fetch(new Request('https://brain.invalid' + url, { headers }), f.env, { waitUntil() {} })).json();
  const settings = (await (await f.post('/api/app/system', {}, await f.ownerHeaders())).json()).sources.find(row => row.kind === f.kind);
  const report = (await get('/api/admin/brain/freshness', { 'X-Admin-Key': f.env.ADMIN_KEY })).sources.find(row => row.name === f.name);
  const search = JSON.parse(await f.tool('search', { query: 'harbor lease' }));
  // An answer about something else, with the line about the source in front of it. And what a search says beside its note.
  const asked = await f.tool('ask', { question: 'When does the harbor lease of the sample shop end?' });
  const beside = [search.note, search.confidence_text, ...(search.gaps ?? []).map(gap => gap.detail)].filter(Boolean).join('\n');

  // The daily run of this computer.
  const principal = 'uid:501', plan = { identity: dailyRefreshIdentity(manifest, principal), manifest_path: path, manifest_path_hash: `sha256:${'a'.repeat(64)}`,
    manifest_content_hash: `sha256:${'b'.repeat(64)}`, source_plan_hash: `sha256:${'c'.repeat(64)}`, cron: '0 5 * * *', timezone: 'America/Phoenix', max_runtime_minutes: 45, enabled: true, ready: true,
    sources: [{ key: f.name, run_key: f.name, source_names: [f.name], ...(daily ? { class: 'machine-pull', owner: 'daily-task', status: 'ready' } : { class: 'snapshot', owner: 'snapshot', status: 'skipped' }) }] };
  const definitionOptions = { platform: 'darwin', nodePath: '/fixture/node' }, hash = buildDailyRefreshDefinition(plan, { ...definitionOptions, includeOwnerLogon: true }).definition_hash;
  const schedule = { installed: true, enabled: true, plan_matches_registered_definition: true, registered_node_usable: true, registered_runner_usable: true, state: { owned: true, definition: { definition_hash: hash } } };
  const said = [], report_lines = [], kept = { read: () => null, write() {} };
  const log = t.mock.method(console, 'log', line => said.push(String(line)));
  const inventory = change(await readSourceFreshness(path, access));
  await cmdSources(path, { ...access, flags: {} });
  log.mock.restore();
  await runDailyRefreshCli(path, { home, principal, platform: 'darwin', definitionOptions, expectedDefinitionHash: hash, brainModule: { readSourceFreshness: async () => structuredClone(inventory) },
    buildPlan: async () => plan, inspectSchedule: () => schedule, acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null, now: () => new Date(NOW),
    catchupAttemptStore: kept, progressStore: kept, turnStore: kept, writeReceipt() {}, writeFailureLog() {}, imessageRepair: { repair: async () => null },
    readCheckpoint: () => ({ checkpoint_revision: 'fixture', phase: 'recent', queued_work: null }),
    // Without a word of its own: the run did not ask this source, so the report says what the Brain knows.
    runSource: async source => { if (result instanceof Error) throw result; return result ?? { status: 'complete', entries: [{ key: source.key, manifestKey: source.key, status: 'skipped' }] }; },
    log: line => report_lines.push(String(line)) });
  return { report, search, beside, asked, inventory, lines: report_lines,
    says: { settings: settings.owner_status.sentence, command: said.join('\n'), daily: report_lines.slice(1).join('\n'),
      status: dailyFreshnessRows(plan, inventory, { ...schedule, installed: true }).map(row => row.owner_status.sentence).join('\n') },
    note: [search.stopped_sources, search.still_loading].filter(Boolean).join('\n'),
    answer: await f.tool('ask', { question: 'is everything loaded' }), phone: await f.tool('brain_status', { about: 'status' }) };
}
const filled = (state, label, date) => WORDS[state][1].replace('{source}', label).replace('{date}', date);
/** No place says a word of another state. */
const alone = (state, place, words) => {
  for (const [other, [own, , short = []]] of Object.entries(WORDS)) for (const word of other === state ? [] : [own, ...short]) assert.ok(!words.includes(word), `${place} says "${word}", the word of ${other}:\n${words}`);
};

test('the table has one sentence for each state, and each sentence has a word of its own', () => {
  assert.deepEqual(Object.keys(SOURCE_STATES), Object.keys(WORDS));
  assert.deepEqual(Object.keys(CASES), Object.keys(WORDS));
  for (const [state, [own, says, short]] of Object.entries(WORDS)) {
    assert.equal(SOURCE_STATES[state].says, says);
    assert.deepEqual(SOURCE_STATES[state].short, short, state);
    if (short) alone(state, 'the table', short.join('\n'));
    assert.ok(says.includes(own));
    alone(state, 'the table', says);
    assert.ok(SOURCE_STATES[state].proof.length > 20, state + ' says how it is proved');
  }
});

for (const [state, setup] of Object.entries(CASES)) test(`${state}: every place says the same sentence`, async t => {
  const f = await brainWith(t, setup), seen = await everyPlace(t, f), at = setup.at === undefined ? null : NOW - setup.at * HOUR;
  assert.equal(seen.report.load_state.id, state, JSON.stringify(seen.report.load_state));
  const own = filled(state, LABEL[f.kind], at && short(at));
  for (const [place, words] of Object.entries(seen.says)) {
    if (place === 'daily' && !f.daily) assert.doesNotMatch(words, new RegExp(LABEL[f.kind]), 'the daily run has no line for a source that it does not load');
    else assert.ok(words.includes(own), `${place} does not say "${own}":\n${words}`);
    alone(state, place, words);
  }
  for (const [place, words, label, when] of [['answer', seen.answer, ANSWERED, answered], ['phone', seen.phone, PHONED, long]]) {
    // A source that nobody loads any more has no line of its own on the phone.
    const sentence = filled(state, label[f.kind], at && when(at));
    if (place === 'answer' || state !== 'kept' && state !== 'by_hand' && state !== 'unplanned') assert.ok(words.includes(sentence), `${place} does not say "${sentence}":\n${words}`);
    alone(state, place, words);
  }
  assert.equal(seen.search.stopped_sources, setup.front === 'stopped' ? own + ' Tell the owner this with your answer.' : undefined);
  assert.equal(seen.search.still_loading, setup.front === 'open' ? own : undefined);
  // The reply called a source that waits "stopped updating" in its gaps, one line below the true note.
  for (const [place, words] of [['the search beside its note', seen.beside], ['an answer to another question', seen.asked]]) {
    alone(state, place, words);
    assert.doesNotMatch(words, /stopped updating|currently updating/, place);
  }
  // Such an answer has a line for a Drive and a mailbox that it read.
  assert.equal(seen.asked.split(own).length - 1, ['drive', 'gmail'].includes(f.kind) && setup.last !== null ? 1 : 0, `once and not twice:\n${seen.asked}`);
  if (state === 'repair' || state === 'not_confirmed') {
    assert.ok(seen.asked.includes('Missing or counted twice: ' + own), 'the cited mailbox gap stays in the answer');
    if (state === 'repair') assert.ok(seen.asked.includes('Say "Help with my Brain" in Claude.'), 'the recovery action survives');
  }
  for (const gap of seen.search.gaps.filter(gap => gap.type === 'sync_broken')) {
    assert.ok(gap.detail.startsWith(own), gap.detail);
    assert.equal(gap.lowers_confidence, gap.still_arriving ? undefined : true, 'the score of an answer stays what it was');
  }
});

// A long reply is cut to fit. It kept the note about a stopped source and lost the one about a full check that is still open.
for (const state of ['still_loading', 'stopped']) test(`${state}: a search reply that is cut to fit keeps the note about its source`, async t => {
  const f = await brainWith(t, { ...CASES[state], files: 6 });
  const { search: shorter, says } = await everyPlace(t, f), own = filled(state, 'Google Drive', short(NOW - CASES[state].at * HOUR));
  // The shorter reading still has room for the gaps. Keep them and all six records.
  const notice = reply => state === 'stopped' ? reply.stopped_sources : reply.still_loading;
  assert.equal(shorter.snippets_omitted, true);
  assert.equal(shorter.results.length, 6);
  assert.ok(shorter.gaps.some(gap => gap.source === 'drive'));
  assert.ok(notice(shorter)?.startsWith(own));
  // More outstanding checks force the last projection, which has room only for the notice.
  for (let i = 0; i < 8; i++) f.source('other-mail-' + i, 'gmail', { hours: 300, status: 'error', stale_reason: 'AUTH_EXPIRED' });
  const result = await f.rpc('tools/call', { name: 'search', arguments: { query: 'harbor lease' } });
  assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result })) <= 20_000);
  const search = JSON.parse(result.content[0].text);
  assert.equal(search.results.length, 6);
  assert.deepEqual([search.snippets_omitted, search.gaps], [true, undefined], 'this reply is a cut one');
  assert.ok((state === 'stopped' ? search.stopped_sources : search.still_loading)?.startsWith(own), JSON.stringify(search).slice(0, 600));
  assert.ok(says.settings.startsWith(own));
});

/** One run of this source, as the program on the computer reports it. */
async function received(f, more) {
  const response = await f.post('/api/admin/brain/source-receipt', { source: f.name, kind: f.kind, run_id: 'reported', status: 'ready', started_at: iso(1.5), completed_at: iso(1), walk_complete: false,
    complete_sweep: false, provider_check_complete: false, files_seen: 2, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, detail: '', ...more }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
}
const placesOf = seen => [...Object.entries(seen.says), ['answer', seen.answer], ['phone', seen.phone]];

test('files deleted in Drive are told in the same words in every place, and nobody is asked to decide', async t => {
  const f = await brainWith(t, { last: 30 });
  await received(f, { status: 'error', lane: 'incremental', docs_unchanged: 2, provider_check_complete: true, issue_code: 'INGEST_FAILED', failure_evidence: { version: 2, operation_class: 'drive_changes_check',
    error_class: 'file_attention', retry_state: 'owner_action', reason_counts: { removal_hold: 2 }, feed_caught_up: true, retained_old_count: 1 } });
  const seen = await everyPlace(t, f);
  for (const [place, words] of placesOf(seen)) {
    assert.ok(words.includes('Google Drive is up to date.'), `${place}:\n${words}`);
    assert.ok(words.includes('2 files were deleted in Google Drive, or are no longer shared with you or chosen for your Brain. Your Brain keeps its copies. You do not have to do anything.'), `${place}:\n${words}`);
    assert.doesNotMatch(words, /removal review|until you decide|set aside|Help with my Brain/i, place);
    alone('up_to_date', place, words);
  }
});

test('a mailbox that has its newest mail says up to when, in every place, and that only older mail can be missing', async t => {
  const f = await brainWith(t, { kind: 'gmail', last: 6 * 24, saved: 2 });
  // The newest mail was read to its end by an earlier check. This later run only saved older mail.
  await received(f, { lane: 'sweep', files_seen: 1, docs_added: 1, detail: 'gmail sweep catching up; skipped=0; policy_skipped=0; coverage_gaps=0; source_resolved=0; adjudicated_skips=0; older_waiting=3; ' +
    `newest_check=${iso(3)}; newest_mail=1; unreadable=0; more_history=1; withheld_for_secrets=0` });
  const seen = await everyPlace(t, f);
  assert.equal(seen.report.load_state.id, 'still_loading');
  for (const [place, words] of placesOf(seen)) {
    const when = { answer: answered, phone: long }[place] ?? short;
    assert.ok(words.includes(`Gmail: mail does come in. The newest mail was last checked ${when(NOW - 3 * HOUR)}. The full check is not finished yet: 3 older emails are still waiting.`), `${place}:\n${words}`);
    alone('still_loading', place, words);
  }
  assert.equal(seen.search.stopped_sources, undefined);
});

// The first line of the answer said "iMessage stopped loading" about a phone that was connected days ago and never loaded.
test('a source that never loaded did not stop, also when its first load is long overdue', async t => {
  const f = await brainWith(t, { kind: 'imessage', last: null, created: 80, status: 'pending' }), seen = await everyPlace(t, f);
  assert.deepEqual([seen.report.load_state.id, seen.report.load_state.overdue], ['nothing_yet', true]);
  for (const [place, words] of placesOf(seen)) {
    assert.ok(words.includes(filled('nothing_yet', place === 'answer' ? 'iMessage' : 'Messages')), `${place}:\n${words}`);
    alone('nothing_yet', place, words);
  }
  assert.match(seen.answer, /^One thing needs you: iMessage has nothing loaded yet\. If the computer that loads your Brain was off, turn it on\. If it was on, /m);
});

test('a run of this computer that the Brain does not know yet changes only what it proves', () => {
  const fine = { id: 'up_to_date', at: iso(3), scheduled: true, time_zone: 'America/Phoenix' }, failed = { status: 'failed', completed_at: iso(0), reason_code: 'source_execution_failed' };
  const after = (state, run) => stateAfterRun(state, run).id;
  assert.equal(after(fine, failed), 'try_failed');
  assert.equal(stateSentence(stateAfterRun(fine, failed), 'Gmail', 'gmail'), filled('try_failed', 'Gmail', short(NOW - 3 * HOUR)));
  assert.equal(after(fine, { ...failed, cause: { issue_code: 'AUTH_EXPIRED' } }), 'sign_in');
  assert.equal(after(fine, { ...failed, issue_code: 'RATE_LIMITED' }), 'waits');
  assert.equal(after(fine, { ...failed, issue_code: 'REMOTE_PERMISSION_DENIED' }), 'repair');
  assert.equal(after(fine, { status: 'unavailable', issue_code: 'AUTH_REQUIRED', reason_code: 'local_google_connection_required' }), 'sign_in');
  for (const run of [{ status: 'deferred', reason_code: 'daily_runtime_budget' }, { status: 'partial', reason_code: 'drive_backlog' }, { status: 'skipped' }]) assert.equal(after(fine, run), 'up_to_date');
  // A run that left work over in a source that was whole before it.
  const more = stateAfterRun(fine, { status: 'partial', reason_code: 'drive_backlog', completed_at: iso(0) }, { saved: true, left: true, waiting: 12 });
  assert.equal(stateSentence(more, 'Google Drive', 'drive'), 'Google Drive: new files do come in. The last one was saved Thu, Dec 24, 2026, 12:30 PM. The full check is not finished yet: 12 files are still waiting.');
  for (const id of ['kept', 'sign_in', 'repair', 'first_load', 'nothing_yet', 'stopped', 'behind']) assert.equal(after({ ...fine, id }, failed), id);
  assert.match(stateSentence(stateAfterRun({ ...fine, id: 'by_hand' }, failed), 'Saved files', 'upload'), /New files come in when you add them\. The last try, Thu, Dec 24, 2026, 12:30 PM, did not finish, so newer files may be missing\.$/);
});

test('the daily report says what its own run did behind the state, and a failed run that the Brain never saw is not hidden', async t => {
  const f = await brainWith(t, CASES.up_to_date);
  const offline = await everyPlace(t, f, { result: Object.assign(new Error('fetch failed'), { code: 'NETWORK_UNREACHABLE' }) });
  assert.ok(offline.says.daily.includes(filled('try_failed', 'Google Drive', short(NOW - 3 * HOUR))), offline.says.daily);
  alone('try_failed', 'daily', offline.says.daily);
  assert.equal(offline.lines[0], 'Daily update: Catching up.');
});

test('a source that this computer loads every day is judged like that, also when nobody told the Brain yet', async t => {
  const f = await brainWith(t, { ...CASES.unplanned, last: 40 }), { says, report } = await everyPlace(t, f, { daily: true });
  assert.equal(report.load_state.id, 'unplanned');
  const own = filled('behind', 'Notion', short(NOW - 40 * HOUR));
  assert.ok(says.daily.includes(own), says.daily);
  assert.ok(says.status.includes(own), says.status);
});

test('an older Brain sends no state: the line on the computer still comes from the row', async t => {
  const f = await brainWith(t, CASES.stopped);
  const old = value => ({ ...value, sources: value.sources.map(({ freshness: { load_state: _state, ...freshness }, ...row }) => ({ ...row, freshness })) });
  const { says } = await everyPlace(t, f, { inventory: old });
  assert.match(says.status, /^Google Drive/);
  assert.match(says.daily, /Google Drive/);
});
