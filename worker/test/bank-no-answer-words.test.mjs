import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { at, bank, iso, refused } from './helpers/simplefin-morning-fixture.mjs';
import { runSimpleFinMaintenance, simpleFinConnectPageHtml } from '../src/lib/simplefin-bank-feed.js';
import { bankConnectionHealth, bankSyncError, helpBankConnectionDiagnostics, ownerBankCloudChecks } from '../src/lib/bank-feed-health.js';
import { cloudSyncLine, cloudSyncStatus } from '../src/lib/cloud-sync-status.js';
import { refreshDailyBankFeed } from '../../operations/bank-feed-daily.mjs';
import { projectBankStatus, renderBankStatus } from '../../operations/bank-feed-status.mjs';
import { dailyRefreshIdentity } from '../../operations/daily-refresh-plan.mjs';
import { runDailyRefreshCli } from '../../operations/daily-refresh-run.mjs';
import { ownerCloudSyncRows } from '../../operations/owner-checklist.mjs';
import { buildHelpEvidence, helpOwnerReasonLines } from '../../help-evidence.mjs';
import { collectHelpBundle } from '../../help-bundle-data.mjs';
import { validHelpEvidence as validIntakeEvidence } from '../../help-intake-contract.mjs';

// The owner reads what happened, when the next try is and that nothing is lost. No code and no number
// stand in those sentences. The number of the answer is saved, and stands beside them in plain words.
const words = day => `SimpleFIN didn't answer our last update. We'll try again ${day}. Your saved history is safe.`;
const PLAN = 'SimpleFIN says your plan needs payment. Sign in at SimpleFIN and check your plan.';
const SYNCED = 'Synced in the cloud: 2026-12-21 16:01 UTC', LAST = 'Last successful sync: 2026-12-21T16:01:17.000Z.';
const ELSEWHERE = { Location: 'https://elsewhere.invalid/private-token' };

/** Everything that is shown or sent at a given time. */
async function shown(s, time) {
  const status = await s.status(time), [connection] = status.connections;
  const help = await helpBankConnectionDiagnostics(s.f.env, time, { sealedHelp: true, cloud: true });
  const checkup = { diagnostics: { bank: help.connections, cloud_connections: help.cloudConnections } };
  const [bank] = projectBankStatus(status, time);
  const owner = { banks: connection.health.cloud_sync_line, app: (await ownerBankCloudChecks(s.f.env, time))[0].line, connect: connection.status_detail,
    status: connection.health.status_line.replace(' ' + connection.health.tie_out_text, ''), checkup: ownerCloudSyncRows(help.cloudConnections)[0], daily: bank.health_line };
  return { owner, status, health: connection.health, bank, command: renderBankStatus({ worker_status: 'ok', configured: true, connections: [bank] }),
    local: helpOwnerReasonLines(checkup, time).at(-1), sealed: collectHelpBundle(checkup, time), note: buildHelpEvidence(checkup, time) };
}

/** The lines under "Connection status" on the page where SimpleFIN is connected, from the page's own script. */
async function connectionCard(status) {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.textContent = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
  }
  const { html } = simpleFinConnectPageHtml({}), nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element('div')]));
  const answers = { '/api/bank-feed/status': status, '/api/bank-feed/accounts': { accounts: [] }, '/api/fin/snapshot': { entities: [] } };
  vm.runInContext(html.match(/<script nonce="[\w-]{20,}">([\s\S]*?)<\/script>/)[1], vm.createContext({ URLSearchParams, crypto, window: { location: { search: '' } },
    document: { getElementById: id => nodes.get(id), createElement: tag => new Element(tag) }, fetch: async path => Response.json(answers[path]) }));
  for (const end = Date.now() + 5000; Date.now() < end && !nodes.get('connections').children.length;) await new Promise(done => setTimeout(done, 5));
  return nodes.get('connections').children[0].children.map(line => line.textContent);
}

/** What the daily job on the owner's computer prints about the bank. The bank answers it over the real Worker code. */
async function printed(t, s, time, answer, change = status => status) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-bank-'))), path = join(home, 'brain.manifest.json');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifest = { brain: { domain: 'brain.invalid' } }, principal = 'uid:501', lines = [], failures = [];
  writeFileSync(path, JSON.stringify(manifest));
  const json = value => ({ ok: true, json: async () => structuredClone(value) });
  const request = async url => url.endsWith('/health') ? json({ status: 'ok' }) : url.endsWith('/status') ? json(change({ ...await s.status(time), configured: true }))
    : json(await runSimpleFinMaintenance(s.f.env, { now: iso(time), daily: true, fetchImpl: answer }));
  const plan = { identity: dailyRefreshIdentity(manifest, principal), manifest_path: path, enabled: true, ready: true, cron: '1 9 * * *', timezone: 'America/Phoenix',
    max_runtime_minutes: 45, sources: [{ key: 'bank_feed', enabled: true, class: 'server-managed' }] };
  const { sources: [source] } = await runDailyRefreshCli(path, { home, principal, platform: 'darwin', brainModule: {}, buildPlan: async () => plan, now: () => new Date(time),
    acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null, readFreshness: async () => ({}), writeReceipt() {}, writeFailureLog: record => failures.push(record),
    imessageRepair: { repair: async () => null }, runBankFeed: () => refreshDailyBankFeed({ base: 'https://brain.invalid', adminKey: 'fixture', request, now: () => time }), log: line => lines.push(String(line)) });
  assert.equal(source.source, 'bank_activity');
  // Support reads the same note as before, whatever the owner reads.
  assert.deepEqual(failures.map(({ issue_code, detail }) => [issue_code, detail]),
    source.status === 'complete' ? [] : [['BANK_SYNC_NEEDS_ATTENTION', 'bank_activity: needs a sync check. Open Access > Banks to review.']]);
  return lines;
}

test('the daily job on the computer says the same, and asks the owner for nothing when nothing is to be done', async t => {
  const s = await bank(t), calm = day => ['Daily update: Catching up.', words(day)];
  for (const [clock, day] of [['09:01:17', 'today'], ['10:01:17', 'today'], ['12:01:17', 'today'], ['15:01:17', 'tomorrow']])
    assert.deepEqual(await printed(t, s, at(clock), refused(503)), calm(day));
  const needed = lines => assert.deepEqual([lines[0], lines.length, lines[1].startsWith('Needs you: Bank activity: '), /answer/.test(lines[1])], ['Daily update: Needs you.', 2, true, false], lines.join('\n'));
  // An account that waits for the owner, a second bank with other trouble, and two days without an answer are for the owner.
  const later = at('09:01:17', '2026-12-23');
  needed(await printed(t, s, later, refused(503), status => ({ ...status, connections: status.connections.map(row => ({ ...row, accounts_needing_owner: 1 })) })));
  needed(await printed(t, s, later + 3_600_000, refused(503), status => ({ ...status, connections: [...status.connections, { institution_label: 'Second bank', status: 'reauth_required', health: { last_error_code: 'ITEM_LOGIN_REQUIRED' } }] })));
  needed(await printed(t, s, at('09:01:17', '2026-12-24'), refused(503)));
  assert.match((await printed(t, s, at('10:01:17', '2026-12-24'), s.good(at('10:01:17', '2026-12-24'))))[0], /^Daily update: /);
});

for (const status of [401, 402, 403, 429]) test(`after HTTP ${status} the daily job does not promise another try today`, async t => {
  const s = await bank(t), lines = await printed(t, s, at('09:01:17'), refused(status));
  assert.equal(lines[0], 'Daily update: Needs you.');
  assert.doesNotMatch(lines[1], /answer|try again today/);
});

// The Worker's own timer asks, or the daily job on the owner's computer wakes it. The words are the same.
for (const [who, scheduled] of [['the timer', true], ["the owner's computer", false]]) test(`${who}: the owner reads that SimpleFIN did not answer, that the next try is today, and after the last one tomorrow`, async t => {
  const s = await bank(t);
  for (const [clock, day] of [['09:01:17', 'today'], ['10:01:17', 'today'], ['12:01:17', 'today'], ['15:01:17', 'tomorrow']]) {
    await s.watch(at(clock), at(clock), () => refused(404), 1, scheduled);
    const said = `${SYNCED}. ${words(day)}`;
    assert.deepEqual((await shown(s, at(clock) + 60_000)).owner, { banks: said, app: said, connect: words(day), status: `${words(day)} ${LAST}`,
      checkup: 'SimpleFIN bank · ' + said, daily: `${words(day)} ${LAST}` });
  }
  // The next morning, before the read: it is due today.
  assert.equal((await shown(s, at('08:00:00', '2026-12-23'))).owner.connect, words('today'));
  // A try that works ends it.
  await s.watch(at('09:01:17', '2026-12-23'), at('09:01:17', '2026-12-23'));
  const { owner } = await shown(s, at('09:02:00', '2026-12-23'));
  assert.doesNotMatch(JSON.stringify(owner), /answer|try again/);
  assert.equal(owner.banks, 'Synced in the cloud: 2026-12-23 16:01 UTC');
});

test('today and tomorrow are the days of the owner, not of the server', async t => {
  const s = await bank(t);
  // 4:30 PM in Phoenix. An hour later it is the next day in the server's time, but not there.
  await s.watch(at('16:30:00'), at('16:30:00'), () => refused(503));
  assert.equal(s.f.first('SELECT next_pull_at FROM simplefin_connections').next_pull_at, '2026-12-23T00:30:00.000Z');
  assert.equal((await shown(s, at('16:31:00'))).owner.connect, words('today'));
  delete s.f.env.BRAIN_TIMEZONE;
  assert.equal((await shown(s, at('16:31:00'))).health.try_again, new Date(at('16:31:00')).toDateString() === new Date(at('17:30:00')).toDateString() ? 'today' : 'tomorrow');
});

for (const [name, answer, number, ending, saved] of [
  ['another address', refused(302, ELSEWHERE), "SimpleFIN sent us to another address (number 302). We didn't go there.", ' | HTTP 302 (redirect)', { http_status: 302, http_redirect: true }],
  ['a refusal', refused(404), 'SimpleFIN sent back the number 404 instead of your bank records.', ' | HTTP 404', { http_status: 404 }],
  ['a time-out', () => { throw new DOMException('The operation timed out.', 'TimeoutError'); }, null, '', {}],
]) test(`${name}: the number is saved and shown in plain words, and never the address, the key or the text of the answer`, async t => {
  const s = await bank(t), time = at('09:01:17');
  await s.watch(time, time, () => answer);
  const out = await shown(s, time), pick = ({ http_status, http_redirect }) => ({ ...(http_status ? { http_status } : {}), ...(http_redirect ? { http_redirect } : {}) });
  assert.doesNotMatch(JSON.stringify(out.owner), /HTTP|number|\d{3} |simplefin_|BANK_|\(/);
  // On the page where SimpleFIN is connected, and in the answer of the status command.
  const card = await connectionCard(out.status);
  assert.equal(card.filter(line => line.includes(words('today'))).length, 1);
  assert.deepEqual(card.filter(line => /number/.test(line)), number ? [number] : []);
  assert.ok(out.command.endsWith(`\n${words('today')} ${LAST}${number ? '\n' + number : ''}`), out.command);
  assert.deepEqual(pick(out.bank), saved);
  // For support: on this computer and in the sealed file. The note itself keeps to the lines agreed with the website.
  assert.match(out.local, /^Reason bank 1: /);
  assert.equal(/(?: \| HTTP .*)?$/.exec(out.local)[0], ending);
  assert.deepEqual(pick(out.sealed.banks[0]), saved);
  assert.ok(validIntakeEvidence(out.note));
  const stored = ['bank_feed_health', 'bank_feed_items', 'simplefin_connections', 'simplefin_sync_windows', 'fin_exceptions', 'sources'].flatMap(table => s.f.rows('SELECT * FROM ' + table));
  assert.doesNotMatch(JSON.stringify([out, card, stored]), /elsewhere|private|bridge\.invalid|Basic /);
});

for (const [who, scheduled, answers] of [['the timer', true, [302, 400, 401, 402, 403, 404, 429, 500, 503]], ["the owner's computer", false, [401, 402, 429, 503]]]) test(`${who}: only HTTP 402 speaks of the plan`, async t => {
  for (const status of answers) {
    const s = await bank(t), time = at('09:01:17');
    await s.watch(time, time, () => refused(status), 1, scheduled);
    const { owner } = await shown(s, time);
    for (const line of Object.values(owner)) assert.equal(line.includes('plan'), status === 402, `${status}: ${line}`);
    if (status === 402) assert.deepEqual([owner.banks, owner.connect, owner.status], [`${SYNCED}. ${PLAN}`, PLAN, `${PLAN} ${LAST}`]);
  }
});

test("a later read by the owner's computer ends the sentence about the last one", async t => {
  const s = await bank(t);
  await s.watch(at('09:01:17'), at('09:01:17'), () => refused(503));
  assert.deepEqual(await s.watch(at('10:01:20'), at('10:01:20'), s.good, 1, false), ['22, 10:01 AM']);
  assert.equal(s.f.first('SELECT last_cloud_error_code FROM bank_feed_health').last_cloud_error_code, 'simplefin_pull_refused');
  const { owner } = await shown(s, at('10:02:00'));
  assert.doesNotMatch(JSON.stringify(owner), /answer|try again/);
  assert.equal(owner.checkup, `✔ SimpleFIN bank · ${SYNCED}`);
});

test('trouble inside the Brain is not blamed on SimpleFIN', async t => {
  const s = await bank(t), time = at('09:01:17');
  s.f.control.failOn = /INSERT INTO simplefin_stage_accounts/;
  const report = await runSimpleFinMaintenance(s.f.env, { now: iso(time), daily: true, scheduled: true, fetchImpl: s.good(time) });
  s.f.control.failOn = null;
  assert.equal(report.items[0].ok, false);
  const { owner } = await shown(s, time);
  assert.doesNotMatch(JSON.stringify(owner), /didn't answer/);
  assert.ok(owner.status.startsWith('The bank could not be read on the last attempt. '));
});

test('a bank without an answer for more than two days still says so first', async t => {
  const s = await bank(t);
  for (const day of ['2026-12-22', '2026-12-23', '2026-12-24']) await s.watch(at('09:01:17', day), at('09:01:17', day), () => refused(503));
  const { owner, health } = await shown(s, at('09:02:00', '2026-12-24'));
  assert.equal(health.overdue, true);
  assert.equal(owner.status, `No successful bank sync for more than 48 hours. ${LAST} Wait for the next sync; review the connection if the issue continues.`);
  assert.equal(owner.banks, `${SYNCED}. ${words('today')}`);
});

test('the sentences about Plaid and about a sign-in or a request limit are the old ones', () => {
  const time = '2026-12-22T16:02:00.000Z', row = { status: 'error', last_attempt_at: time, last_successful_sync_at: '2026-12-21T16:01:17.000Z', next_due_at: '2026-12-22T17:01:17.000Z' };
  const line = (code, status = 'error') => bankConnectionHealth({ ...row, status, last_error_code: code, last_error_meaning: bankSyncError(code).meaning }, time, 'America/Phoenix').status_line;
  const wait = 'Wait for the next sync; review the connection if the issue continues.';
  for (const code of ['INSTITUTION_DOWN', 'INTERNAL_SERVER_ERROR', 'BANK_SYNC_FAILED', 'simplefin_response_invalid']) assert.equal(line(code), `The bank could not be read on the last attempt. ${LAST} ${wait}`);
  assert.equal(line('RATE_LIMIT_EXCEEDED'), `Bank sync is rate-limited, retrying later. ${LAST} ${wait}`);
  assert.equal(line('ITEM_LOGIN_REQUIRED', 'reauth_required'), `Your bank needs you to sign in again. ${LAST} Open Banks and choose Sign in again.`);
  const cloud = (provider, code) => cloudSyncLine(cloudSyncStatus(provider, code, time, '2026-12-21T16:01:17.000Z'));
  assert.equal(cloud('plaid', null), SYNCED);
  assert.equal(cloud('plaid', 'ITEM_LOGIN_REQUIRED'), `${SYNCED} Cloud sync needs attention (ITEM_LOGIN_REQUIRED).`);
  assert.equal(cloud('plaid', 'INSTITUTION_DOWN'), `${SYNCED} Cloud sync needs attention (BANK_SYNC_FAILED).`);
  assert.equal(cloud('plaid', 'RATE_LIMIT_EXCEEDED'), `${SYNCED} Cloud sync is rate-limited, retrying later.`);
  assert.equal(cloud('simplefin', 'simplefin_rate_limited'), `${SYNCED} Cloud sync is rate-limited, retrying later.`);
  assert.equal(cloud('simplefin', 'simplefin_login_required'), `${SYNCED} Cloud sync needs attention (simplefin_login_required).`);
});
