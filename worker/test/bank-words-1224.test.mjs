// What an owner reads about a bank. Every state has a kind first line, the one
// thing that is not fine, and whether there is a step. Every bank here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { connectPageHtml } from '../src/lib/bank-feed.js';
import { bankCurrentCheck } from '../src/lib/bank-current.js';
import { bankHealthMap } from '../src/lib/bank-feed-health.js';
import { recordBankBalanceCheck } from '../src/lib/bank-balance-tie-out.js';
import { claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinFeedStatus } from '../src/lib/simplefin-bank-feed.js';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { plaidFeedStatus, syncPlaidItem } from '../src/lib/plaid-bank-feed.js';
import { projectBankStatus } from '../../operations/bank-feed-status.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { bankSettingsHarness } from './bank-row-harness.mjs';

// Missing on the build before these words, so every test below fails there by itself.
const words = await import('../src/lib/bank-words.js').catch(() => ({}));

const NOW = Date.parse('2026-12-24T18:00:00Z'), HOUR = 3_600_000, DAY = 24 * HOUR; // 11:00 AM in Phoenix
const ZONE = 'America/Phoenix', ago = ms => new Date(NOW - ms).toISOString();
const SAFE = 'Your saved records are safe.', NOTHING = 'Nothing for you to do.', HELP = 'Please get help so we can look.';
const TODAY = 'Last full check today at 8:15 AM.', CHECKED = ago(2.75 * HOUR);
const bank = ({ health, ...more } = {}) => ({ item_ref: 'harbor', institution_label: 'Harbor Bank', status: 'connected', connected_at: ago(40 * DAY),
  accounts_needing_owner: 0, refresh_owner: 'cloud', ...more, health: { state: 'healthy', last_successful_sync_at: CHECKED, next_due_at: ago(-20 * HOUR), ...health } });
const failed = (code, more = {}) => bank({ status_detail: 'x', ...more, health: { state: 'error', last_error_code: code, cloud_sync: { code, last_success_at: CHECKED }, ...more.health } });
const gap = (compared, waiting, more = {}) => bank({ ...more, health: { tie_out_reason: 'tie_out_gap', tie_out_text: 'Off by USD 10.00 as of 2026-12-24',
  balance_off: { compared, waiting, accounts: [{ label: 'Checking (ending 1234)', compared: compared > 0, pending: false, difference: 'Off by USD 10.00 as of 2026-12-24.' }] }, ...more.health } });
const old = 3 * DAY, OLD = 'Last full check Dec 21 at 11:00 AM.';

// state: [the bank, badge, first line, second line, button, options]
const STATES = {
  fine: [bank(), 'Up to date', `Connected. ${TODAY}`, NOTHING],
  balance: [gap(1, 0), 'Connected', `Connected. ${TODAY}`, "One account's balance does not match your records yet. We compare it again at the next daily check. Nothing for you to do now."],
  'balance, two': [gap(1, 1), 'Connected', `Connected. ${TODAY}`, '2 accounts have balances that do not match your records yet. We compare them again at the next daily check. Nothing for you to do now.'],
  'balance, not compared again': [gap(0, 1), 'Connected', `Connected. ${TODAY}`, "One account's balance did not match last time, and we could not compare it again yet. We try again at the next daily check. Nothing for you to do now."],
  older: [bank({ provider: 'simplefin', history: { backfill_complete: false } }), 'Connected', `Connected. ${TODAY}`, `Older records are still loading. ${NOTHING}`],
  loading: [bank({ connected_at: ago(HOUR), health: { state: 'waiting', last_successful_sync_at: null } }), 'Loading', 'Connected. Your first records are on their way.', `Until this is done, answers may miss some of this bank. ${NOTHING} You can close this page.`],
  'loading, only a part so far': [bank({ connected_at: ago(HOUR), health: { state: 'error', last_error_code: 'BANK_SYNC_PARTIAL', last_successful_sync_at: null } }), 'Loading', 'Connected. Your first records are on their way.', `Until this is done, answers may miss some of this bank. ${NOTHING} You can close this page.`],
  slow: [bank({ connected_at: ago(old), health: { state: 'overdue', overdue: true, last_successful_sync_at: null } }), 'Not finished', 'Connected. What has come in is saved.', `The first load is taking too long. Answers may miss some of this bank. ${HELP}`, 'Get help'],
  catching_up: [bank({ reconciliation: { refresh_pending: true } }), 'Catching up', `${TODAY} ${SAFE}`, `Newer records are on their way. ${NOTHING}`],
  partial: [failed('BANK_SYNC_PARTIAL'), 'Trying again', `${TODAY} ${SAFE}`, `The last check brought in only some records. We try again by ourselves. ${NOTHING}`],
  one_silent: [failed('BANK_SYNC_PARTIAL', { provider: 'simplefin', silent_banks: [{ bank: 'Lakeview Bank', sign_in: false }] }), 'Connected', `${TODAY} ${SAFE}`, `Lakeview Bank did not answer the last check. The other banks on this link did. We try again by ourselves. ${NOTHING}`],
  sign_in: [bank({ status: 'reauth_required', health: { state: 'login_required', needs_sign_in: true, last_error_code: 'ITEM_LOGIN_REQUIRED' } }), 'Sign in again', `${TODAY} ${SAFE}`, 'Your bank asks you to sign in again. New records wait until you do.', 'Sign in again'],
  sign_in_simplefin: [failed('BANK_SYNC_PARTIAL', { provider: 'simplefin', silent_banks: [{ bank: 'Lakeview Bank', sign_in: true }] }), 'Sign in again', `${TODAY} ${SAFE}`, 'Lakeview Bank asks you to sign in again at SimpleFIN. The other banks on this link answered.', 'Get help'],
  payment: [failed('simplefin_payment_required', { provider: 'simplefin' }), 'Check your plan', `${TODAY} ${SAFE}`, 'SimpleFIN says your plan needs payment. Sign in at SimpleFIN and check your plan. New records wait until then.', 'Check again'],
  link: [bank({ health: { state: 'needs_reconnect', needs_reconnect: true, last_error_code: 'BANK_ACCESS_REFERENCE_UNREADABLE' } }), 'Link again', `${TODAY} ${SAFE}`, 'This bank must be linked once more. New records wait until you do.', 'Link again'],
  link_started: [bank({ replacement_ref: 'op-1', replacement_state: 'exchanged' }), 'Link again', `${TODAY} ${SAFE}`, 'You started to link this bank again, but it is not finished. New records wait until it is.', 'Continue'],
  review: [bank({ replacement_ref: 'op-1', replacement_state: 'history_review' }), 'Review', `${TODAY} ${SAFE}`, 'New records are here and wait for your review.', 'Review'],
  down: [failed('BANK_SYNC_FAILED', { status_detail: 'The institution is down.' }), 'Trying again', `${TODAY} ${SAFE}`, `Your bank's service did not answer. We try again by ourselves. ${NOTHING}`],
  failed: [failed('BANK_SYNC_FAILED'), 'Trying again', `${TODAY} ${SAFE}`, `The last check did not finish. We try again by ourselves. ${NOTHING}`],
  limited: [failed('RATE_LIMIT_EXCEEDED'), 'Trying again', `${TODAY} ${SAFE}`, `Your bank's service asked us to wait a little. We try again by ourselves. ${NOTHING}`],
  late: [bank({ health: { pending_overdue: true, pending_state: 'pending', next_due_at: ago(13 * HOUR) } }), 'Check is late', `${TODAY} ${SAFE}`, 'Our next check is late, so newer records may be missing. Nothing for you to do yet.'],
  not_updated: [bank({ health: { state: 'overdue', overdue: true, last_successful_sync_at: ago(old) } }), 'Not updated', `${OLD} ${SAFE}`, `Newer records are not in yet. ${HELP}`, 'Get help'],
  late_computer: [bank({ refresh_owner: 'laptop', health: { state: 'overdue', overdue: true, last_successful_sync_at: ago(old) } }), 'Check is late', `${OLD} ${SAFE}`, 'This bank updates from your computer. Please turn it on and stay signed in. If this stays, get help.', 'Get help'],
  owner: [bank({ accounts_needing_owner: 1 }), 'Choose owner', `Connected. ${SAFE}`, '1 account needs an owner: a person or a business. New records wait until you choose.', 'Choose owner'],
  paused: [bank({ health: { next_due_at: ago(HOUR) } }), 'Waiting', `${TODAY} ${SAFE}`, 'New records wait until the update is done.', null, { paused: true }],
  removing: [bank({ revocation: { state: 'pending' } }), 'Removing', 'Your saved records stay.', `We asked for access to end and wait for the answer. ${NOTHING}`],
  not_removed: [bank({ revocation: { state: 'pending', outcome_unknown: true } }), 'Not confirmed', 'Your saved records stay.', 'We could not confirm that access has ended. Please get help so we can check.', 'Get help'],
  removed: [bank({ status: 'removed' }), 'Removed', 'Your saved records stay.', `No new records come in. ${NOTHING}`],
  replaced: [bank({ status: 'removed', replacement_state: 'active' }), 'Replaced', 'Your saved records stay. The new link brings in new ones.', 'The old link may still have access at your bank. You can end it there.'],
  unknown: [bank({ status: 'something-new' }), 'Not confirmed', SAFE, 'We could not tell if this bank is up to date. Check again, or get help if this stays.', 'Check again'],
};
const say = (value, options) => words.bankWords(value, { now: NOW, timeZone: ZONE, ...options });
const LOUD = /\b[A-Z]{3,}_|ITEM_|simplefin_|UTC|\d{4}-\d\d-\d\d|USD|!|error|failed|broken|problem|attention|maintenance/;

for (const [name, [value, badge, line1, line2, button = null, options]] of Object.entries(STATES)) {
  test(`words: ${name}`, () => {
    const row = say(value, options);
    assert.deepEqual([row.state, row.badge, row.line1, row.line2, row.button?.label ?? null], [name.split(',')[0], badge, line1, line2, button]);
    assert.doesNotMatch(row.badge + row.line1 + row.line2, LOUD, 'codes, UTC and amounts stay in Account details');
    assert.equal((`${row.line1} ${row.line2}`.match(/\d (?:AM|PM)/g) || []).length <= 1, true, 'one time in a row');
    // Only the check that decides it may call a bank up to date, and only then is it green.
    assert.equal(row.badge === 'Up to date', bankCurrentCheck(value, NOW).current && row.state === 'fine');
    assert.equal(row.tone === 'good', row.badge === 'Up to date');
    // A step is asked for exactly when the row says so.
    assert.equal(row.needs, !/Nothing for you to do|until the update is done|You can end it there/.test(row.line2), 'warning colour only with a step');
    // The Connect page shows the very same two lines, from its own embedded copy.
    assert.deepEqual(plain(pageRow(value, options)), { line1, line2, badge });
  });
}

const page = connectPageHtml({ provider: 'plaid', environment: 'production', linkGlobal: 'Plaid', linkSdkUrl: 'https://cdn.plaid.com/link/v2/stable/link-initialize.js',
  apiBase: 'https://production.plaid.com' }, { ownerEntityCount: 1 }).html;
const cut = (from, to) => page.slice(page.indexOf(from), page.indexOf(to, page.indexOf(from)));
const inPage = (expression, values) => vm.runInNewContext(`${cut('function bankStepWords(', '\nlet stepPage')}\n${cut('function bankRowOutcome(', '\nlet stepConnections')}\n${expression}`, { ...values });
const plain = value => JSON.parse(JSON.stringify(value));
const pageRow = (value, options) => inPage('(({ words }) => ({ line1: words.line1, line2: words.line2, badge: words.badge }))(bankRowOutcome(bank, now, page))', { bank: value, now: NOW, page: { timeZone: ZONE, ...options } });
const step3 = banks => plain(inPage('bankStepWords(banks, banks.map(bank => bankRowOutcome(bank, now, page)), false)', { banks, now: NOW, page: { timeZone: ZONE } }));

test('Account details keep what the technician needs, and only there', () => {
  const row = say(failed('BANK_SYNC_FAILED'));
  assert.ok(row.details.includes('Checked in the cloud: 2026-12-24 15:15 UTC.'));
  assert.ok(row.details.includes('Code for support: BANK_SYNC_FAILED.'));
  assert.ok(row.details.includes('Updates from your cloud.'));
  const off = say(gap(1, 0));
  assert.match(off.details.join('\n'), /Checking \(ending 1234\): the bank's balance and your saved records do not match\. A record may be missing or counted twice\. If this is still here in a week, get help\. Off by USD 10\.00/);
  assert.equal(off.help.label, 'Get help');
  // Another state wins the row, but the balance is never dropped.
  const both = say(gap(1, 0, { status: 'reauth_required', health: { needs_sign_in: true, state: 'login_required' } }));
  assert.equal(both.state, 'sign_in');
  assert.match(both.details.join('\n'), /One account's balance does not match your records yet/);
});

test('an owner choice never hides that the last full check is old', () => {
  const row = say(bank({ accounts_needing_owner: 2, health: { state: 'overdue', overdue: true, last_successful_sync_at: ago(old) } }));
  assert.equal(row.line1, `${OLD} ${SAFE}`);
  assert.equal(row.badge, 'Choose owner');
});

test('during an update nothing says that the Brain tries by itself, and a step waits without a button', () => {
  for (const [value] of Object.values(STATES)) {
    const row = say(value, { paused: true });
    assert.doesNotMatch(row.line1 + row.line2, /by ourselves|next daily check|on their way/, row.state);
    if (['sign_in', 'link', 'owner', 'review'].includes(row.state)) {
      assert.equal(row.button, null);
      assert.match(row.line2, /You can do this when the update is done\.$/);
    }
  }
  assert.equal(say(bank(), { paused: true }).badge, 'Up to date', 'a bank whose check is not due keeps its own row');
  assert.match(words.BANK_UPDATE_OPEN, /^An update of your Brain is not finished yet\. New bank records wait until it is\. Your saved records are safe\./);
});

test('said once for the list: how many are fine, and only the bank that needs a step is named first', () => {
  const list = names => names.map(name => say(STATES[name][0], STATES[name][5]));
  assert.equal(words.bankListWords(list(['fine', 'fine', 'fine', 'fine'])), 'All 4 banks are up to date. Nothing for you to do.');
  assert.equal(words.bankListWords(list(['fine', 'fine', 'fine', 'balance'])), '3 of 4 banks are up to date. Nothing for you to do now.');
  assert.equal(words.bankListWords(list(['fine', 'sign_in', 'balance'])), '1 bank needs you. It is at the top.');
  assert.equal(words.banksStillChecked(list(['fine', 'balance'])), 'One bank is still being checked.');
  assert.equal(words.banksStillChecked(list(['fine', 'fine'])), null);
  const order = list(['fine', 'balance', 'removed', 'sign_in']).sort((a, b) => words.bankOrder(a) - words.bankOrder(b));
  assert.deepEqual(order.map(row => row.state), ['sign_in', 'balance', 'fine', 'removed']);
});

test('the time is in the owner\'s zone, and a bad stamp makes no time up', () => {
  assert.equal(words.bankTime('2026-12-24T04:49:00Z', NOW, ZONE), 'yesterday at 9:49 PM');
  assert.equal(words.bankTime('2025-12-21T15:15:00Z', NOW, ZONE), 'Dec 21, 2025 at 8:15 AM');
  assert.equal(words.bankTime('soon', NOW, ZONE), null);
  assert.match(say(bank({ health: { last_successful_sync_at: 'soon' } })).badge, /Not confirmed/);
});

test('Connect page: one open balance is Done, and a bank with a step does not colour the others', () => {
  const named = (value, institution_label) => ({ ...value, institution_label });
  const fine = named(bank(), 'Juniper Bank'), off = named(gap(1, 0), 'Harbor Bank'), out = named(STATES.sign_in[0], 'Cedar Credit Union');
  assert.deepEqual(step3([fine, off]), { heading: 'Done', tone: 'note', shown: 1,
    line: "Your records are in. Harbor Bank: One account's balance does not match your records yet. We compare it again at the next daily check. Nothing for you to do now." });
  const needs = step3([fine, off, out]);
  assert.equal(needs.heading, 'One bank needs you');
  assert.equal(needs.line, 'Cedar Credit Union: Your bank asks you to sign in again. New records wait until you do.');
  assert.equal(needs.shown, 2, 'only the line of that bank moves up');
  assert.deepEqual(step3([fine, STATES.failed[0]]).heading, 'One bank is still being checked');
  assert.equal(step3([fine, STATES.loading[0]]).heading, 'Loading your records');
  assert.doesNotMatch(page, /catching up on transactions|△|Use my computer for bank refresh|Refresh banks in my cloud/);
});

test('Banks list: the row shows the words, the code stays in the closed details', () => {
  const { BankConnectionsSection } = bankSettingsHarness(new Date(NOW).toISOString());
  const connections = [bank({ item_ref: 'one', institution_label: 'Juniper Bank' }), { ...failed('BANK_SYNC_FAILED'), item_ref: 'two' }];
  const tree = BankConnectionsSection({ readState: 'ready', busy: false, onDisconnect() {}, banks: { configured: true, provider: 'plaid', time_zone: ZONE, connections, needs_attention: [{ item_ref: 'two' }] } });
  const text = (node, closed) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(child => text(child, closed)).join('')
    : typeof node === 'object' ? (node.tag === 'details' && !closed ? '' : text(node.children, closed)) : String(node);
  const open = text(tree, false);
  assert.match(open, /1 of 2 banks is up to date\. Nothing for you to do now\./);
  assert.match(open, /The last check did not finish\. We try again by ourselves\. Nothing for you to do\./);
  assert.match(open, /Your banks update by themselves, even when your computer is off\./);
  assert.equal(open.match(/even when your computer is off/g).length, 1, 'said once, not in every row');
  assert.doesNotMatch(open, /BANK_SYNC_FAILED|UTC|Cloud sync|Sync behind/);
  assert.match(text(tree, true), /Code for support: BANK_SYNC_FAILED\./);
});

test('no mix of saved facts calls a bank up to date when the check says no, or the other way round', () => {
  const pick = (list, n) => list[Math.floor(n / 2147483647 * list.length)];
  let seed = 7, fine = 0;
  const next = () => (seed = (seed * 48271) % 2147483647);
  for (let n = 0; n < 4000; n++) {
    const value = bank({ status: pick(['connected', 'connected', 'connected', 'error', 'reauth_required', 'removed'], next()), connected_at: pick([ago(HOUR), ago(40 * DAY), null], next()),
      accounts_needing_owner: pick([0, 0, 0, 2], next()), refresh_owner: pick(['cloud', 'cloud', 'laptop'], next()), replacement_ref: pick([null, null, null, 'op'], next()),
      reconciliation: pick([undefined, undefined, { refresh_pending: true }, { state: 'retryable' }, { state: 'refused' }], next()), history: pick([undefined, undefined, { partial: true }, { backfill_complete: false }], next()),
      health: { state: pick(['healthy', 'healthy', 'healthy', 'error', 'overdue'], next()), last_error_code: pick([null, null, null, 'BANK_SYNC_FAILED', 'BANK_SYNC_PARTIAL'], next()),
        last_successful_sync_at: pick([CHECKED, CHECKED, ago(30 * HOUR), ago(old), null], next()), next_due_at: pick([ago(-HOUR), ago(HOUR), ago(20 * HOUR)], next()),
        overdue: pick([false, false, false, true], next()), tie_out_reason: pick([null, null, 'tie_out_gap'], next()) } });
    const row = say(value), seen = plain(pageRowKind(value));
    if (row.state === 'fine') fine++;
    assert.ok(row.state !== 'fine' || bankCurrentCheck(value, NOW).current, JSON.stringify(value));
    assert.ok(seen.kind !== 'current' || ['fine', 'catching_up', 'late'].includes(row.state), `${row.state} ${JSON.stringify(value)}`);
    assert.doesNotMatch(`${row.line1} ${row.line2}`, /undefined|null|NaN|  /);
  }
  assert.ok(fine > 20, 'the green arm was reached');
});
const pageRowKind = value => inPage('({ kind: bankRowOutcome(bank, now, page).kind })', { bank: value, now: NOW, page: { timeZone: ZONE } });

test('the status command names the open balance and never calls it catching up', () => {
  const [row] = projectBankStatus({ configured: true, connections: [gap(1, 0)] }, NOW);
  assert.match(row.health_line, /^Connected\. One account's balance does not match your records yet\./);
  assert.equal(row.needs_attention, true, 'it still counts as open');
});

test('the server counts the open balances and keeps the money warning as it was', async t => {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: ZONE, BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'production' } });
  t.after(() => f.close());
  f.raw(`INSERT INTO fin_entities(tenant_id,entity_slug,legal_name,display_label,kind,status,relationship,provenance,basis_state,recorded_at)
    VALUES ('primary','made-up-shop','Made Up Shop LLC','Made Up Shop','business','active','owned','owner_stated','confirmed',?)`, ago(90 * DAY));
  f.raw(`INSERT INTO bank_feed_items(tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,refresh_owner)
    VALUES ('primary','gap','Harbor Bank','bWFkZXVwbWFkZXVwbWFkZXVwbWFkZXVw','bWFkZXVwbWFkZXVw','production','connected',?,?,'cloud')`, ago(90 * DAY), CHECKED);
  f.raw("INSERT INTO bank_feed_health(tenant_id,item_ref,last_attempt_at,last_successful_sync_at,last_error_code) VALUES ('primary','gap',?,?,NULL)", CHECKED, CHECKED);
  f.raw(`INSERT INTO plaid_account_entity_assignments(item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('gap','made-up-account',?,'made-up-shop',?,?,?,?)`, `acct_${'1'.repeat(32)}`, ago(9 * DAY), CHECKED, ago(8 * DAY), CHECKED);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,external_ref,source_feed,label,mask,account_kind,balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
    VALUES ('checking','made-up-shop','made-up-account','bank-feed:gap','Checking','1234','checking','asset','USD','live','open','feed','confirmed',?)`, ago(9 * DAY));
  for (const [when, positionMinor] of [[ago(27 * HOUR), 10000], [CHECKED, 9000]]) await recordBankBalanceCheck(f.env, { itemRef: 'gap', provider: 'plaid', now: when,
    balances: [{ providerAccountId: 'made-up-account', currency: 'USD', positionMinor, asOf: when }] });
  const health = (await bankHealthMap(f.env, NOW)).get('gap');
  assert.match(health.tie_out_text, /Off by USD 10\.00/, 'the warning of the money answers is untouched');
  assert.deepEqual([health.balance_off.compared, health.balance_off.waiting, health.balance_off.accounts.length], [1, 0, 1]);
  assert.equal(say(bank({ health })).line2, STATES.balance[3]);
});

test('the server names the one silent bank behind a shared link', async t => {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: ZONE, BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production' } });
  t.after(() => f.close());
  t.mock.method(Date, 'now', () => NOW);
  f.raw(`INSERT INTO fin_entities(tenant_id,entity_slug,legal_name,display_label,kind,status,relationship,provenance,basis_state,recorded_at)
    VALUES ('primary','made-up-shop','Made Up Shop LLC','Made Up Shop','business','active','owned','owner_stated','confirmed',?)`, ago(90 * DAY));
  f.raw(`INSERT INTO bank_feed_items(tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,refresh_owner)
    VALUES ('primary','link','SimpleFIN Bridge','bWFkZXVwbWFkZXVwbWFkZXVwbWFkZXVw','bWFkZXVwbWFkZXVw','production','connected',?,?,'cloud')`, ago(40 * DAY), ago(HOUR));
  f.raw("INSERT INTO bank_feed_health(tenant_id,item_ref,last_attempt_at,last_successful_sync_at,last_error_code) VALUES ('primary','link',?,?,'BANK_SYNC_PARTIAL')", ago(HOUR), CHECKED);
  const silent = sign_in => JSON.stringify([{ kind: 'warning', banks: [{ id: 'lake', sign_in }] }]);
  f.raw(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at,last_pull_partial,last_errlist_json)
    VALUES ('link','2026-01-01','2026-12-24','2026-12-23',?,?,1,?)`, ago(-20 * HOUR), ago(HOUR), silent(false));
  f.raw(`INSERT INTO simplefin_sync_windows(tenant_id,item_ref,window_start,window_end,revision,staging_revision,fetched_at) VALUES ('primary','link','2026-12-20','2026-12-25',1,1,?)`, ago(HOUR));
  for (const [n, [id, label]] of [['lake', 'Lakeview Bank'], ['june', 'Juniper Bank']].entries()) {
    f.raw(`INSERT INTO simplefin_account_assignments(item_ref,provider_account_id,account_ref,currency,entity_slug,assigned_at,connection_id,institution_label,first_seen_at,last_seen_at)
      VALUES ('link',?,?,'USD','made-up-shop',?,?,?,?,?)`, `made-up-${n}`, `sfa_${String(n + 1).repeat(32)}`, ago(30 * DAY), id, label, ago(30 * DAY), ago(HOUR));
    f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,external_ref,source_feed,label,mask,account_kind,balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
      VALUES (?,'made-up-shop',?,'bank-feed:link','Checking',?,'checking','asset','USD','live','open','feed','confirmed',?)`, `checking-${n}`, `sfa_${String(n + 1).repeat(32)}`, `123${n}`, ago(30 * DAY));
  }
  const read = async () => (await simpleFinFeedStatus(f.env, { now: new Date(NOW).toISOString() })).connections[0];
  // Only a current list from the other bank lets the Brain say that it answered.
  assert.doesNotMatch(say(await read(), { provider: 'simplefin' }).line2, /other banks/);
  f.raw(`INSERT INTO simplefin_stage_accounts(tenant_id,item_ref,window_start,window_end,provider_account_id,currency,revision,transactions_present)
    VALUES ('primary','link','2026-12-20','2026-12-25','made-up-1','USD','1',1)`);
  const connection = await read();
  assert.deepEqual(connection.silent_banks, [{ bank: 'Lakeview Bank', sign_in: false }]);
  assert.match(say(connection, { provider: 'simplefin' }).line2, /^Lakeview Bank did not answer the last check\. The other banks on this link did\./);
  f.raw("UPDATE simplefin_connections SET last_errlist_json=?", silent(true));
  assert.match(say(await read(), { provider: 'simplefin' }).line2, /^Lakeview Bank asks you to sign in again at SimpleFIN\./);
});

// ---- A bank that will not mend by itself never reads as "Nothing for you to do." ----
const saysTry = /by ourselves|Nothing for you to do/;
const refused = (code, more) => failed('BANK_SYNC_FAILED', { status: 'error', status_detail: `Bank activity could not be updated (${code}).`, ...more });

for (const code of ['ITEM_LOCKED', 'PASSWORD_RESET_REQUIRED', 'USER_SETUP_REQUIRED', 'INVALID_CREDENTIALS', 'OAUTH_CONSENT_EXPIRED', 'USER_ACCOUNT_REVOKED']) {
  test(`the bank itself waits for the owner: ${code}`, () => {
    for (const options of [{}, { paused: true }]) {
      const row = say(refused(code), options);
      assert.deepEqual([row.state, row.badge, row.needs, row.button.label], ['bank_asks', 'Check your bank', true, 'Get help']);
      assert.equal(row.line2, "Your bank needs something from you. Sign in on your bank's own website and see what it asks. If this stays, get help.");
      assert.doesNotMatch(row.line1 + row.line2, LOUD);
    }
  });
}

for (const detail of ['INSTITUTION_NO_LONGER_SUPPORTED', 'ITEM_NOT_SUPPORTED', 'NO_ACCOUNTS', 'PRODUCTS_NOT_SUPPORTED', 'CREDITS_EXHAUSTED']) {
  test(`trying again does not mend it: ${detail}`, () => {
    const row = say(refused(detail));
    assert.deepEqual([row.state, row.badge, row.needs, row.button.label], ['stopped', 'Not updated', true, 'Get help']);
    assert.equal(row.line2, `We cannot read this bank now, and trying again will not mend it. ${HELP}`);
  });
}

test('an ordinary failure still says that we try again', () => {
  for (const code of ['INSTITUTION_DOWN', 'INTERNAL_SERVER_ERROR', 'BANK_SYNC_FAILED', 'INVALID_SYNC_PAGE']) assert.match(say(refused(code)).line2, saysTry, code);
  // A saved detail from before the last good read is not an open failure.
  assert.equal(say(bank({ status_detail: 'Bank activity could not be updated (ITEM_LOCKED).' })).badge, 'Up to date');
});

test('a currency we cannot read, and an undone new link, do not mend by themselves', () => {
  assert.equal(say(failed('BANK_SYNC_FAILED', { provider: 'simplefin', status: 'error',
    status_detail: 'SimpleFIN returned a currency that this Brain does not support. The pull did not advance history.' })).state, 'stopped');
  const undone = say(bank({ status: 'error', replacement_ref: 'op-1', replacement_state: 'rolled_back', status_detail: 'Replacement rolled back. Saved access still needs recovery.' }));
  assert.deepEqual([undone.state, undone.needs, undone.button.label], ['link', true, 'Link again']);
  assert.match(undone.button.href, /mode=replace.*operation_ref=op-1/);
});

test('during an update a bank that failed before it still says so', () => {
  const row = say(refused('INTERNAL_SERVER_ERROR', { health: { last_successful_sync_at: ago(old) } }), { paused: true });
  assert.equal(row.line1, `${OLD} ${SAFE}`);
  assert.equal(row.line2, 'The last check did not finish. We try again when the update is done.');
  // "Keep it on" is about the computer, so it needs the sentence that names it.
  const own = options => say(refused('INTERNAL_SERVER_ERROR', { refresh_owner: 'laptop' }), options).line2;
  assert.match(own({}), /when your computer is on\. Please keep it on\.$/);
  assert.equal(own({ paused: true }), `The last check did not finish. We try again when the update is done. ${NOTHING}`);
});

test('a check that is half a day late is late, whatever state it was saved in', () => {
  const late = pending_state => say(bank({ health: { pending_state, next_due_at: ago(13 * HOUR), last_successful_sync_at: ago(30 * HOUR) } }));
  for (const state of ['pending', 'complete', null]) assert.equal(late(state).state, 'late', String(state));
});

test('SimpleFIN asks for a sign-in on a link with one bank: the row says so', async t => {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: ZONE, BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production' } });
  t.after(() => f.close());
  t.mock.method(Date, 'now', () => NOW);
  f.raw(`INSERT INTO bank_feed_items(tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,refresh_owner)
    VALUES ('primary','link','Lakeview Bank','bWFkZXVwbWFkZXVwbWFkZXVwbWFkZXVw','bWFkZXVwbWFkZXVw','production','connected',?,?,'cloud')`, ago(40 * DAY), ago(HOUR));
  f.raw("INSERT INTO bank_feed_health(tenant_id,item_ref,last_attempt_at,last_successful_sync_at,last_error_code) VALUES ('primary','link',?,?,'BANK_SYNC_PARTIAL')", ago(HOUR), CHECKED);
  f.raw(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at,last_pull_partial,last_errlist_json)
    VALUES ('link','2026-01-01','2026-12-24','2026-12-23',?,?,1,?)`, ago(-20 * HOUR), ago(HOUR), '[]');
  const read = async issues => {
    f.raw('UPDATE simplefin_connections SET last_errlist_json=?', JSON.stringify(issues));
    return say((await simpleFinFeedStatus(f.env, { now: new Date(NOW).toISOString() })).connections[0], { provider: 'simplefin' });
  };
  const other = { kind: 'blocking', text: 'SimpleFIN reported an issue without readable details.' };
  for (const issues of [[{ ...other, sign_in: true }], [{ ...other, banks: [{ id: 'unknown-bank', sign_in: true }] }], [{ kind: 'blocking', text: 'Reconnect the credit institution to resume updates.' }]]) {
    const row = await read(issues);
    assert.deepEqual([row.state, row.badge, row.needs], ['sign_in_simplefin', 'Sign in again', true], JSON.stringify(issues));
    assert.equal(row.line2, 'A bank on this link asks you to sign in again at SimpleFIN. Its new records wait until you do.');
  }
  assert.equal((await read([other])).state, 'partial', 'an unnamed issue without a sign-in stays a retry');
});

test('a link with one bank never says that other banks answered', () => {
  const alone = sign_in => failed('BANK_SYNC_PARTIAL', { provider: 'simplefin', all_silent: true, silent_banks: [{ bank: 'Lakeview Bank', sign_in }] });
  const rows = [say(alone(true)), say(alone(false)), say({ ...alone(false), health: { ...alone(false).health, last_successful_sync_at: ago(old) } })];
  assert.deepEqual(rows.map(row => row.state), ['sign_in_simplefin', 'partial', 'not_updated']);
  assert.equal(rows[0].line2, 'Lakeview Bank asks you to sign in again at SimpleFIN. New records wait until you do.');
  assert.match(rows[1].line2, /^Lakeview Bank did not answer the last check\. We try again by ourselves\./);
  assert.match(rows[2].line2, /^Lakeview Bank did not answer the last check\. Please get help/);
  assert.doesNotMatch(JSON.stringify(rows), /other banks/);
  // Two silent banks, and only one of them asks for a sign-in: the other one did not answer either.
  const both = say(failed('BANK_SYNC_PARTIAL', { provider: 'simplefin', silent_banks: [{ bank: 'Lakeview Bank', sign_in: true }, { bank: 'Juniper Bank', sign_in: false }] }));
  assert.equal(both.line2, 'Lakeview Bank asks you to sign in again at SimpleFIN. New records wait until you do.');
  // The Brain's own sentences are not quoted as if the bank service had said them.
  const told = text => say({ ...alone(true), provider_issues: [{ kind: 'blocking', text }] }).details.join('\n');
  assert.match(told('Sign in again at SimpleFIN for: Lakeview Bank.'), /^Sign in again at SimpleFIN for: Lakeview Bank\.$/m);
  assert.match(told('Too many requests'), /^The bank service says: "Too many requests"$/m);
});

// The same two, from the provider's own answer to the row that the owner reads.
const live = async (t, provider) => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('no network in this test'));
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: ZONE, BANK_FEED_PROVIDER: provider, BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43), BANK_FEED_CLIENT_ID: 'fixture', BANK_FEED_SECRET: 'fixture' } });
  t.after(() => f.close());
  f.sqlite.function('unixepoch', { varargs: true }, () => NOW / 1000);
  return f;
};
const stamp = new Date(NOW).toISOString();

test('a SimpleFIN answer that asks for a sign-in reaches the row, without the private words', async t => {
  const f = await live(t, 'simplefin'), access = new URL('https://bridge.invalid/access');
  access.username = access.password = 'made-up';
  await claimSimpleFinAccess(f.env, { requestId: 'made-up-claim-0001', now: stamp, setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  await runSimpleFinMaintenance(f.env, { now: stamp, scheduled: true, daily: true,
    fetchImpl: async () => Response.json({ accounts: [], errlist: [{ code: 'con.auth', msg: 'private words' }] }) });
  const [connection] = (await simpleFinFeedStatus(f.env, { now: stamp })).connections, row = say(connection, { provider: 'simplefin' });
  assert.deepEqual([row.badge, row.needs], ['Sign in again', true]);
  assert.doesNotMatch(JSON.stringify([connection, row]), /private words|con\.auth/);
});

test('a locked bank login at Plaid reaches the row', async t => {
  const f = await live(t, 'plaid'), ref = await encryptAccessReference(f.env, 'made-up');
  f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at,cursor)
    VALUES ('primary','made-up-bank',?,?,?,'production','connected',?,'origin')`, ref.ciphertext, ref.iv, ref.keyVersion, ago(HOUR));
  await syncPlaidItem(f.env, 'made-up-bank', { now: stamp, actor: 'cloud', fetchImpl: async () => Response.json({ error_code: 'ITEM_LOCKED', error_message: 'private words' }, { status: 400 }) });
  assert.equal(say((await plaidFeedStatus(f.env, { now: stamp })).connections[0]).state, 'bank_asks');
});
