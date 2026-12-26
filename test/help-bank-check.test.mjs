// Runs from the packaged source: the real migrations in an in-memory database,
// the real balance comparison, reader, formatter, contract and sender.
// Every value is made up. Nothing here reaches a network, a Brain or a bank.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { recordBankBalanceCheck } from '../worker/src/lib/bank-balance-tie-out.js';
import { bankErrorStatement } from '../worker/src/lib/bank-feed-health.js';
import { bankFailureEvent } from '../worker/src/lib/help-bank-codes.js';
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from '../worker/src/lib/bank-feed-profiles.js';
import { publicBankOverlay } from '../worker/src/lib/public-health-flags.js';
import { validHelpEvidence } from '../help-evidence.mjs';
import { renderHelpReview, runSupportSend } from '../support-send.mjs';
import { readBankCheck, projectBankCheck, formatBankHelp } from '../worker/src/lib/help-bank-check.js';
import * as wire from '../help-intake-contract.mjs';
import { CURRENT_VERSION } from './helpers/package-version.mjs';

const at = day => `2026-09-${day}T12:00:00.000Z`;
const stamp = at('20'), now = Date.parse(stamp), ref = 'sfa_' + 'b'.repeat(32), other = 'sfa_' + 'c'.repeat(32);
const marker = 'hidden-fixture';
const privateText = /hidden-|sfa_|8765|4321|448765|450000|1235|5195|https?:|bank-feed:/;
const migrations = new URL('../migrations/d1/', import.meta.url);
const schema = readdirSync(migrations).sort().map(name => readFileSync(new URL(name, migrations), 'utf8'));

function d1(db) {
  const statement = sql => {
    let args = [];
    const api = { reads: /^\s*(?:SELECT|WITH)\b/i.test(sql), bind(...values) { args = values; return api; },
      async all() { return { results: db.prepare(sql).all(...args) }; }, async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() { return { success: true, meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; } };
    return api;
  };
  return { prepare: statement, async batch(list) { const out = []; for (const item of list) out.push(await (item.reads ? item.all() : item.run())); return out; } };
}

async function setup(t) {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected outbound call'));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const sql of schema) db.exec(sql);
  const f = { db, raw: (sql, ...args) => db.prepare(sql).run(...args), first: (sql, ...args) => db.prepare(sql).get(...args),
    env: { DB: d1(db), BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
      BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43), BRAIN_TIMEZONE: 'UTC' },
    daily: { present: true, enabled: true, fired: true, last_run_at: stamp, exit_code: 0,
      slot: '2026-09-20T08:01:00.000Z', trigger: true, node: true, runner: true, definition: true, plan: true },
    result: 'complete' };
  f.raw(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('unit',?,'business','owner_stated','confirmed',?)`, marker, at('01'));
  item(f, 'hidden-item');
  account(f, { item: 'hidden-item', ref, slug: 'hidden-slug', mask: '8765', label: marker });
  const capture = (when, positionMinor) => recordBankBalanceCheck(f.env, { itemRef: 'hidden-item', provider: 'simplefin',
    now: when, balances: [{ providerAccountId: 'hidden-source-' + ref.slice(-4), currency: 'USD', positionMinor, asOf: when }] });
  await capture(at('02'), 450000);
  await capture(stamp, 448765);
  assert.equal(f.first('SELECT state FROM bank_balance_checks').state, 'gap', 'the real comparison wrote a difference');
  return f;
}
function item(f, name) {
  f.raw(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at)
    VALUES (?,'c3ludGhldGljY2lwaGVydGV4dA==','c3ludGhldGljaXY=','production','connected',?,?)`, name, at('01'), at('19'));
  f.raw(`INSERT INTO bank_feed_health(tenant_id,item_ref,last_attempt_at,last_successful_sync_at)
    VALUES ('primary',?,?,?)`, name, at('19'), at('19'));
  f.raw(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at)
    VALUES (?,'2025-01-01','2026-09-02','2026-09-01',?,?)`, name, at('21'), at('19'));
}
function account(f, { item: name, ref: id, slug, mask, label, kind = 'checking', role = 'asset', seen = at('19') }) {
  f.raw(`INSERT INTO simplefin_account_assignments(item_ref,provider_account_id,source_account_id,account_ref,currency,
    account_label,institution_label,entity_slug,first_seen_at,last_seen_at)
    VALUES (?,?,?,?,'USD',?,?,'unit',?,?)`, name, 'hidden-storage-' + id.slice(-4), 'hidden-source-' + id.slice(-4), id, marker, label, at('01'), seen);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,external_ref,source_feed,label,mask,account_kind,
    balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
    VALUES (?,'unit',?,?,?,?,?,?,'USD','live','open','feed','confirmed',?)`, slug, id, 'bank-feed:' + name, marker, mask, kind, role, at('01'));
}
function difference(f, id, bank, computed) {
  f.raw(`INSERT INTO bank_balance_checks(tenant_id,item_ref,account_ref,provider,checked_at,as_of,currency,account_slug,identity_json,
    bank_position_minor,computed_position_minor,gap_minor,unresolved_gap,state)
    SELECT tenant_id,substr(source_feed,11),external_ref,'simplefin',?,?,'USD',account_slug,
      json_array(id,tenant_id,account_slug,entity_slug,external_ref,source_feed,currency,account_kind,balance_role),
      ?,?,?,1,'gap' FROM fin_accounts WHERE external_ref=?`, stamp, stamp, bank, computed, bank - computed, id);
}
function posting(f, day = '05', uid = 'hidden-payment') {
  f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,source_feed,source_provider,posted_on,amount_minor,direction,
    currency,pending,provenance,basis_state,recorded_at,payee) VALUES (?,'hidden-slug','bank-feed:hidden-item',
    'simplefin',?,1235,'inflow','USD',0,'feed','confirmed',?,?)`, uid, at(day).slice(0, 10), at('16'), marker);
}
function windowRow(f, complete, from = '2026-09-01', to = '2026-09-07', tag = 'test') {
  const revision = SIMPLEFIN_POSTED_HISTORY_REVISION + tag;
  f.raw(`INSERT INTO simplefin_sync_windows(item_ref,window_start,window_end,state,revision,staging_revision,fetched_at,promoted_at)
    VALUES ('hidden-item',?,?,'promoted',?,?,?,?)`, from, to, revision, revision, to + 'T12:00:00.000Z', to + 'T12:00:00.000Z');
  f.raw(`INSERT INTO simplefin_account_windows(tenant_id,item_ref,account_ref,window_start,window_end,revision,complete,recorded_at)
    VALUES ('primary','hidden-item',?,?,?,?,?,?)`, ref, from, to, revision, complete, to + 'T12:00:00.000Z');
}
async function observe(f) {
  const changes = () => f.first('SELECT total_changes() AS n').n, before = changes();
  const bank_check = await readBankCheck(f.env, now);
  assert.equal(changes(), before, 'the bank check writes nothing');
  return { bank_check, daily_proof: f.daily, daily_last_result: f.result, daily_last_run_at: stamp };
}
// The older website's screen for a line it does not know (help-intake-grading.mjs).
// A line that fails it would make the website refuse the whole note.
const statusField = /^[A-Za-z][A-Za-z _-]{0,60}(?: [1-9]\d{0,5})?(?: [a-z_]+)?: /u;
const looksPrivate = /\d(?:[\s().-]*\d){4,}|[\p{L}\p{N}_+/-]{24,}|[$€£¥]|\b(?:USD|EUR|GBP|CAD|AUD)\s*\d|\b(?:balance|account|routing|iban|amount)\b[^\n]{0,30}\d|https?:\/\/|[\w.+-]+@[\w.-]+/iu;
// Every generated line must pass both contracts and that older screen.
function text(d, budget) {
  const { diagnostics } = formatBankHelp(d, now, budget);
  const rows = diagnostics.split('\n');
  for (const line of rows) {
    assert.ok(wire.validHelpEvidence(line), 'not in the grammar: ' + line);
    assert.ok(statusField.test(line), 'an older website would refuse the note for: ' + line);
  }
  assert.ok(validHelpEvidence(diagnostics), 'the product accepts its own lines');
  assert.doesNotMatch(diagnostics, looksPrivate);
  assert.doesNotMatch(diagnostics, privateText);
  assert.doesNotMatch(diagnostics, /undefined|null|NaN/);
  return { all: diagnostics, rows, line: n => rows.find(row => row.startsWith(`Bank check ${n}:`)),
    link: n => rows.find(row => row.startsWith(`Bank link ${n}:`)), daily: rows.find(row => row.startsWith('Bank daily job:')) };
}
const error = (code, http) => f => bankErrorStatement(f.env, 'primary', 'hidden-item', stamp, code, 'simplefin', http).run();
const event = (code, http) => f => bankFailureEvent(f.env, 'primary', stamp, 'simplefin', code, http).run();
const sql = (query, ...args) => f => f.raw(query, ...args);
const daily = (fields, result = 'complete') => f => { Object.assign(f.daily, fields); f.result = result; };

// The eight likely causes. Each has the line that names it, and a control:
// the same words are absent from the note when the cause is absent.
const causes = [
  ['1 bank refused', error('simplefin_pull_refused', 503), t => {
    assert.match(t.link(1), /^Bank link 1: refused with HTTP 503\. /);
    assert.match(t.line(1), /Link state: refused\./);
  }, /refused/],
  ['2 sign-in expired', error('simplefin_login_required', 403), t => {
    assert.match(t.link(1), /^Bank link 1: sign-in expired with HTTP 403\. /);
    assert.match(t.line(1), /Link state: sign-in expired\./);
  }, /sign-in expired|reconnect/],
  ['3 short history from the bank', f => { posting(f, '12'); windowRow(f, 1); }, t => {
    assert.match(t.line(1), /Asked from 01 Sep 2026\. Has days 12 Sep 2026 to 12 Sep 2026\./);
    assert.match(t.line(1), /Signs: .*bank gave no older history/);
    assert.doesNotMatch(t.line(1), /older history still loading/);
  }, /bank gave no older history/],
  ['4 late postings', f => { posting(f); windowRow(f, 1); }, t => assert.match(t.line(1), /Late postings: yes\./), /Late postings: yes/],
  ['5a possible duplicates', f => {
    posting(f); posting(f, '05', 'hidden-second');
    f.raw(`INSERT INTO simplefin_transaction_lineage(tenant_id,item_ref,account_ref,predecessor_id,successor_id,
      window_start,window_end,revision,recorded_at) VALUES ('primary','hidden-item',?,1,2,'2026-09-01','2026-09-07','test',?)`, ref, stamp);
  }, t => assert.match(t.line(1), /Signs: .*possible repeats to review/), /possible repeats to review/],
  ['5b missing days', f => { windowRow(f, 1); windowRow(f, 1, '2026-09-10', '2026-09-17', 'second'); },
    t => assert.match(t.line(1), /Signs: .*missing days between reads/), /missing days between reads/],
  ['6a wrong sign', sql('UPDATE bank_balance_checks SET bank_position_minor=5000,computed_position_minor=-5000,gap_minor=10000'),
    t => assert.match(t.line(1), /Difference: bank higher by 100 to 1000\..*Signs: .*figures are equal but opposite/), /figures are equal but opposite/],
  ['6b wrong type', sql('UPDATE bank_balance_checks SET bank_position_minor=-5000,computed_position_minor=-4000,gap_minor=-1000'),
    t => assert.match(t.line(1), /^Bank check 1: checking .*Signs: .*bank figure is on the unusual side for this type/), /unusual side/],
  ['7 two links for one bank', f => {
    item(f, 'hidden-item-two');
    account(f, { item: 'hidden-item-two', ref: other, slug: 'hidden-twin', mask: '8765', label: marker });
  }, t => {
    for (const n of [1, 2]) assert.match(t.line(n), /Signs: .*same bank on another link, ending shared with another/);
    assert.match(t.line(1), /at bank 1 on link 1\./);
    assert.match(t.line(2), /at bank 1 on link 2\./);
  }, /same bank on another link/],
  ['8 daily job not run on Windows', daily({ last_run_at: at('19') }), t => {
    assert.match(t.daily, /^Bank daily job: did not start at the last slot\. Slot 20 Sep 2026 at 08:01 UTC\. Task started 19 Sep 2026 at 12:00 UTC\./);
  }, /did not start at the last slot/],
];
let base;
for (const [name, change, check, words] of causes) test('cause ' + name + ' is told apart, with a control', async t => {
  const f = await setup(t);
  base ??= text(await observe(f));
  assert.doesNotMatch(base.all, words, 'the words are absent without the cause');
  await change(f);
  check(text(await observe(f)));
});

test('two rows on one link keep their own findings', async t => {
  const f = await setup(t);
  posting(f, '12');
  windowRow(f, 1);
  account(f, { item: 'hidden-item', ref: other, slug: 'hidden-credit', mask: '4321', label: 'hidden-second', kind: 'card', role: 'liability', seen: at('16') });
  difference(f, other, -5000, -5195);
  const result = text(await observe(f));
  assert.match(result.line(1), /^Bank check 1: checking at bank 1 on link 1\. .*Has days 12 Sep 2026 to 12 Sep 2026\..*Difference: bank lower by 10 to 100\..*In last bank reply: yes\./);
  assert.match(result.line(1), /bank gave no older history/);
  assert.match(result.line(2), /^Bank check 2: card at bank 2 on link 1\. .*Has days unknown to unknown\..*Difference: bank higher by under 10\..*In last bank reply: no\./);
  assert.doesNotMatch(result.line(2), /bank gave no older history|same bank on another link|ending shared/);
  assert.equal(result.rows[0], 'Bank check count: 2 found; 2 listed; cut: no');
});

// The other evidence design 1 read. Each still reaches a line, in words.
const others = [
  ['storage key missing', f => { delete f.env.BANK_FEED_WRAPPING_KEY_V2; }],
  ['needs reconnect', error('BANK_ACCESS_REFERENCE_UNREADABLE')],
  ['payment asked with HTTP 402', error('simplefin_payment_required', 402)],
  ['too many requests with HTTP 429', error('simplefin_rate_limited', 429)],
  ['daily request limit reached', error('simplefin_daily_request_limit')],
  ['refused with HTTP 302.*bank service sent us elsewhere', error('simplefin_pull_refused', 302)],
  ['waiting to retry', error('simplefin_pull_refused', 504)],
  ['Bank failures: last on 20 Sep 2026 at 12:00 UTC, timeout\\. Kinds in two weeks: timeout\\.', event('timeout')],
  ['Bank failures: last on 20 Sep 2026 at 12:00 UTC, refused with HTTP 502\\.', event('simplefin_pull_refused', 502)],
  ['Kinds in two weeks: connection auth', event('con.auth')],
  ['partial read.*reply was capped', sql('UPDATE simplefin_connections SET last_pull_partial=1,last_errlist_json=?',
    JSON.stringify([{ kind: 'blocking', text: 'The response was capped.' }]))],
  ['bank asks to reconnect', sql('UPDATE simplefin_connections SET last_pull_partial=1,last_errlist_json=?',
    JSON.stringify([{ kind: 'blocking', text: 'Reconnect the credit institution to resume updates.' }]))],
  ['no first read yet', sql('UPDATE bank_feed_health SET last_successful_sync_at=NULL')],
  ['a saved time is bad', sql('UPDATE simplefin_connections SET next_pull_at=?', marker)],
  ['Bank link 1: overdue', sql('UPDATE bank_feed_health SET last_successful_sync_at=?', at('12'))],
  ['next read is overdue', sql('UPDATE simplefin_connections SET next_pull_at=?', at('18'))],
  ['other error', sql("UPDATE bank_feed_items SET status='error',status_detail=?", marker)],
  ['second schedule is late', sql(`INSERT INTO plaid_reconciliation(item_ref,reason,state,due_at,updated_at)
    VALUES ('hidden-item','sync_failure','pending',?,?)`, at('17'), stamp)],
  ['not tied to the bank service', sql("UPDATE simplefin_connections SET item_ref='hidden-unbound'")],
  ['paused for an update', f => { f.env.VECTOR_DRAIN_MODE = 'paused-for-upgrade'; }],
  ['bank reads are switched off', f => { f.env.BANK_FEED_PROVIDER = 'other'; }],
  ['due but not tried', sql("UPDATE simplefin_connections SET next_pull_at='2026-09-20T10:00:00.000Z'")],
  ['a newer read is not confirmed', sql('UPDATE bank_feed_items SET last_synced_at=?', stamp)],
  ['Bank link 1: .*older history still loading[^]*Bank check 1: .*older history still loading', sql('UPDATE simplefin_connections SET backfill_next=backfill_start')],
  ['difference carried from an earlier check.*no bank figure', sql("UPDATE bank_balance_checks SET state='provider_unavailable'")],
  ['difference equals first-day postings', f => posting(f, '02')],
  ['bank changed or removed postings', f => { posting(f); f.raw("UPDATE fin_transactions SET removed_at=?,removal_reason='test'", stamp); }],
  ['bank figure date unusable', sql("UPDATE bank_balance_checks SET state='time_unverified'")],
  ['ledger not verified', sql("UPDATE bank_balance_checks SET state='ledger_unverified'")],
  ['check belongs to an older record', sql("UPDATE bank_balance_checks SET identity_json='[]'")],
  ['two bank figures for one day', sql(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,
    source_feed,currency,provenance,basis_state,recorded_at) VALUES ('hidden-slug','2026-09-20',450000,
    'bank-feed:hidden-item','USD','feed','confirmed',?)`, stamp)],
  ['a read is incomplete', f => windowRow(f, 0)],
  ['history review partial', sql(`INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_to,computed_at,provenance,basis_state,recorded_at)
    VALUES ('hidden-slug','partial','2026-09-01',?,'derived','confirmed',?)`, stamp, stamp)],
  ['needs an owner picked', sql('UPDATE simplefin_account_assignments SET entity_slug=NULL')],
  ['Bank check 1: unknown at bank 1 on link 1.*no ledger record', sql('UPDATE fin_accounts SET external_ref=NULL')],
  ['no ending on file', sql('UPDATE fin_accounts SET mask=NULL')],
  ['marked closed', sql("UPDATE fin_accounts SET status='closed'")],
  ['In last bank reply: no', sql('UPDATE simplefin_account_assignments SET last_seen_at=?', at('09'))],
  ['Bank daily job: task missing', daily({ present: false, enabled: false })],
  ['Bank daily job: task switched off', daily({ enabled: false })],
  ['runner missing', daily({ runner: false })],
  ['task ended with an error, last run failed', daily({ exit_code: 12 }, 'failed')],
  ['another run held the lock', daily({ reason: 'daily_lock_pid_reused' }, 'deferred')],
  ['cooling down before a retry', daily({ reason: 'daily_slot_retry_cooldown' }, 'deferred')],
  ['last run partial, bank step could not reach the network', daily({ issues: [{ source: 'bank_activity', issue_code: 'NETWORK_UNREACHABLE' }] }, 'partial')],
  ['no report reached the Brain', () => {}],
];
for (const [expected, change] of others) test('the note says: ' + expected.replace(/\\|\.\*.*$|\[\^\].*$/g, ''), async t => {
  const f = await setup(t);
  await change(f);
  assert.match(text(await observe(f)).all, new RegExp(expected));
});

test('size bands use the currency unit, give a direction and never the figure', async t => {
  const f = await setup(t);
  for (const [gap, words] of [[999, 'bank higher by under 10'], [1000, 'bank higher by 10 to 100'], [-9999, 'bank lower by 10 to 100'],
    [10000, 'bank higher by 100 to 1000'], [-100000, 'bank lower by 100 to 1000'], [100001, 'bank higher by over 1000']]) {
    f.raw('UPDATE bank_balance_checks SET gap_minor=?,bank_position_minor=computed_position_minor+?', gap, gap);
    const result = text(await observe(f));
    assert.ok(result.line(1).includes(`Difference: ${words}.`), words);
    assert.doesNotMatch(result.all, new RegExp(String(Math.abs(gap))));
  }
  f.raw('UPDATE bank_balance_checks SET gap_minor=8');
  assert.match(text(await observe(f)).line(1), /Difference: none sized\..*difference does not add up/);
});

test('nothing private can ride a label, a forged reading or an older record', async t => {
  const f = await setup(t);
  posting(f);
  const d = await observe(f);
  assert.doesNotMatch(JSON.stringify(d.bank_check), privateText);
  assert.deepEqual(Object.keys(d.bank_check.accounts[0]).sort(),
    ['answer', 'asked', 'balance', 'band', 'bank', 'codes', 'direction', 'first', 'kind', 'last', 'late', 'link', 'read']);
  const bad = 'hidden-fixture https://example.invalid/ 8765';
  const taint = row => Object.fromEntries([...Object.keys(row), 'free', 'credential'].map(key => [key, [bad]]));
  const forged = { bank_check: projectBankCheck({ ...d.bank_check, links: d.bank_check.links.map(taint),
    accounts: d.bank_check.accounts.map(taint), events: [bad], heartbeat: bad }, now) };
  assert.doesNotMatch(JSON.stringify(forged) + text(forged).all, /hidden-|example\.invalid|8765/);
});

test('the grammar is closed: every word is listed and a changed line is refused', async t => {
  const f = await setup(t);
  posting(f);
  const good = text(await observe(f));
  const row = good.line(1);
  for (const [from, to] of [['20 Sep 2026', '31 Feb 2026'], ['20 Sep 2026', '20 Sep 2026 hidden-fixture'], ['checking', 'hidden-fixture'],
    ['10 to 100', '12345'], ['difference open', 'difference open, hidden-fixture'], ['Signs: ', 'Signs: none, '],
    ['at bank 1', 'at bank 1001'], ['on link 1', 'on link 65'], ['Late postings: unknown', 'Late postings: maybe']]) {
    assert.ok(row.includes(from), from);
    assert.equal(wire.validHelpEvidence(row.replace(from, to)), false, to);
  }
  assert.equal(wire.validHelpEvidence(row + ' 0000000000'), false);
  assert.equal(wire.validHelpEvidence(good.link(1).replace('at 12:00 UTC', 'at 25:00 UTC')), false);
  assert.equal(wire.validHelpEvidence(good.daily.replace('Signs: ', 'Signs: last run failed, last run complete, ')), false, 'words out of order');
  assert.equal(wire.validHelpEvidence('Bank failures: last on unknown, timeout. Kinds in two weeks: timeout.'), false);
  assert.equal(wire.validHelpEvidence('Bank check count: 2 found; 2 listed; cut: no hidden-fixture'), false);
  // Every finding the reader can produce has a listed word, and all of them together still pass.
  const all = { links: [{ codes: ['login', 'reconnect', 'payment', 'rate', 'budget', 'budget_spent', 'redirect', 'refused', 'denied', 'partial', 'capped',
    'refreshing', 'blocked', 'link_error', 'waiting', 'bad_clock', 'old_success', 'late_due', 'paused', 'handler_off', 'retry_wait', 'scheduled',
    'recent_attempt', 'due_unseen', 'attempted', 'pull_unverified', 'backfill', 'window_pending', 'gap_without_account', 'read_recorded',
    'key_missing', 'access_unreadable', 'second_clock_late', 'second_clock_invalid'], http_status: 503 }, { codes: ['removed'] }, { codes: ['unbound_link'] }],
    accounts: [{ link: 1, bank: 1, kind: 'point_of_sale', read: stamp, first: '2026-01-01', last: '2026-09-19', asked: '2025-01-01', balance: '2026-09-20',
      band: 'over1000', direction: 'lower', late: 'y', answer: 'not_seen', codes: ['owner_required', 'mapping_missing', 'ambiguous', 'closed', 'non_live',
        'no_ending', 'shared_ending', 'listing_incomplete', 'window_hole', 'cache_conflict', 'earlier_window', 'coverage_partial', 'coverage_missing',
        'file_link', 'reference_review', 'gap', 'carried', 'opening_pattern', 'changed_rows', 'time_unverified', 'provider_unavailable', 'account_missing',
        'ledger_unverified', 'opening_required', 'unchecked', 'stored_match', 'old_check', 'unbound', 'invalid_gap', 'opposite_figures', 'unusual_side', 'two_links'] }],
    events: ['payment', 'forbidden', 'account_issue', 'account_failed', 'missing_data', 'connection_issue', 'connection_auth', 'general_issue', 'api_issue',
      'general_auth', 'timeout', 'transport', 'body', 'invalid_reply', 'too_large', 'currency', 'pending', 'identity', 'promotion_refused',
      'promotion_unverified', 'superseded', 'login', 'rate', 'budget', 'refused', 'partial', 'access_unreadable', 'key_missing', 'key_invalid', 'legacy_key', 'other'],
    last_failure: { code: 'refused', at: stamp, http_status: 503 }, heartbeat: at('19') };
  const full = text({ bank_check: all, daily_proof: { present: true, enabled: true, fired: true, last_run_at: at('19'), slot: stamp, trigger: false,
    node: false, runner: false, plan: false, definition: false, exit_code: 3, transaction: 'saved',
    issues: [{ source: 'bank_activity', issue_code: 'AUTH_EXPIRED' }] }, daily_last_result: 'failed', daily_last_run_at: stamp });
  assert.equal(full.line(1).split('Signs: ')[1].split(', ').length, 33, 'all account words listed once');
  assert.equal(full.link(1).split('Signs: ')[1].split(', ').length, 33, 'all link words but the state itself');
  assert.equal(full.rows.find(line => line.startsWith('Bank failures:')).split('Kinds in two weeks: ')[1].split(', ').length, 31);
  assert.match(full.link(2), /^Bank link 2: removed\./);
  assert.match(full.link(3), /^Bank link 3: not tied to the bank service\./);
  assert.match(full.line(1), /^Bank check 1: point of sale at bank 1 on link 1\. Link state: storage key missing\./);
});

const ordinary = () => ({ completed: true, productVersion: CURRENT_VERSION, checks: [], diagnostics: { bank_tie_out_reason: 'tie_out_gap' } });
function sender(t, extra) {
  const temp = mkdtempSync(tmpdir() + '/bank-help-');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { temp, now: () => now, platform: 'win32', productVersion: CURRENT_VERSION, helpRecipients: [], write: () => {},
    readJournal: () => '', readCheckup: () => undefined, readLocalEvidence: ordinary, readReplyPreference: () => 'owner@example.invalid', ...extra };
}

test('"Help with my Brain": one preview, one yes, and only the reviewed bytes go once', async t => {
  const f = await setup(t);
  const sent = [];
  let reads = 0;
  const deps = sender(t, { readBankHelp: async () => { reads++; return observe(f); },
    fetch: async (url, { body }) => { sent.push(body); return Response.json({ ok: true, reference_id: JSON.parse(body).reference_id }); } });
  const plain = await runSupportSend({ prepare: true }, { ...deps, readBankHelp: undefined });
  const preview = await runSupportSend({ prepare: true }, deps);
  assert.equal(preview.status, 'prepared');
  assert.deepEqual([reads, sent.length], [1, 0]);
  const added = preview.payload.diagnostics.slice(plain.payload.diagnostics.length);
  assert.ok(preview.payload.diagnostics.startsWith(plain.payload.diagnostics), 'the ordinary lines are unchanged, in place and first');
  assert.match(plain.payload.diagnostics, /^Bank balance check: tie_out_gap$/m, "today's line stays");
  assert.match(added, /^\nBank check count: 1 found; 1 listed; cut: no\nBank daily job: started at the last slot\..*\nBank link 1: no error on file\..*\nBank failures: none recorded in two weeks\.\nBank check 1: checking at bank 1 on link 1\..*Difference: bank lower by 10 to 100\./);
  assert.match(preview.review, /rough size and direction of differences/);
  assert.doesNotMatch(plain.review, /rough size/, 'a note without bank lines keeps the old wording');
  assert.ok(preview.review.includes(preview.payload.diagnostics) && preview.review.endsWith('Nothing has been sent.'));
  assert.equal(preview.question, undefined, 'plain lines: no encryption question');
  assert.equal(preview.payload.note, undefined);
  assert.doesNotMatch(JSON.stringify(preview.payload), privateText);
  assert.equal((await runSupportSend({ approvedPreview: preview.path, expectSha: '0'.repeat(64) }, deps)).status, 'changed');
  assert.equal(sent.length, 0);
  const approve = { approvedPreview: preview.path, expectSha: preview.sha256 };
  f.raw('UPDATE bank_feed_health SET last_successful_sync_at=NULL');
  assert.equal((await runSupportSend(approve, deps)).status, 'sent');
  assert.deepEqual(sent, [JSON.stringify(preview.payload)]);
  assert.equal((await runSupportSend(approve, deps)).status, 'changed', 'a second send of one approval is refused');
  assert.deepEqual([reads, sent.length], [1, 1], 'approval sends the reviewed bytes and reads nothing again');
});

test('the ordinary note is untouched without a bank link, on an older Worker, on a failed read and after an interrupted checkup', async t => {
  const plain = await runSupportSend({ prepare: true }, sender(t));
  for (const readBankHelp of [async () => ({ bank_check: undefined }), async () => ({ bank_check: { unavailable: true }, daily_proof: { present: true } }),
    async () => ({ bank_check: { links: [], accounts: [] } }), async () => { throw new Error('hidden-fixture'); }]) {
    const result = await runSupportSend({ prepare: true }, sender(t, { readBankHelp }));
    assert.equal(result.status, 'prepared');
    assert.equal(result.payload.diagnostics, plain.payload.diagnostics);
    assert.equal(result.payload.summary, plain.payload.summary);
  }
  const failed = await runSupportSend({ prepare: true, diagnosisFailed: true }, sender(t, { readBankHelp: () => assert.fail('not read') }));
  assert.equal(failed.status, 'prepared');
});

test('a long list is cut in the open and the whole note stays inside every limit', async t => {
  const f = await setup(t);
  const d = await observe(f);
  d.bank_check.accounts = [...Array(999).fill({ ...d.bank_check.accounts[0], band: null, direction: null }), d.bank_check.accounts[0]];
  const prepared = await runSupportSend({ prepare: true }, sender(t, { readBankHelp: () => d,
    readReplyPreference: () => 'x'.repeat(64) + '@' + ('d'.repeat(60) + '.').repeat(3) + 'test' }));
  assert.equal(prepared.status, 'prepared');
  const { payload, review } = prepared;
  assert.ok(Buffer.byteLength(payload.diagnostics) <= wire.HELP_MAX_DIAGNOSTICS_BYTES && Buffer.byteLength(JSON.stringify(payload)) < wire.HELP_MAX_BODY_BYTES);
  assert.ok(Buffer.byteLength(review) < 24000 && readFileSync(prepared.path).length < 50000);
  assert.ok(validHelpEvidence(payload.diagnostics));
  const rows = payload.diagnostics.split('\n').filter(line => /^Bank check \d/.test(line));
  assert.ok(rows.length > 20 && rows.length < 1000, String(rows.length));
  assert.ok(rows[0].startsWith('Bank check 1000: '), 'the row with a sized difference goes first and keeps its number');
  assert.ok(payload.diagnostics.includes(`Bank check count: 1000 found; ${rows.length} listed; cut: yes`));
  assert.doesNotMatch(payload.diagnostics, /Omitted detail rows/, 'the bank lines give way before any ordinary line');
  assert.equal(formatBankHelp(d, now, 200).diagnostics, '', 'no room: no bank lines at all');
});

test('a link whose rows cannot be read still gives its own line and says the count is unknown', async t => {
  const f = await setup(t);
  f.raw('ALTER TABLE simplefin_account_windows RENAME TO moved');
  const result = text(await observe(f));
  assert.equal(result.rows[0], 'Bank check count: unknown found; 0 listed; cut: no');
  assert.match(result.link(1), /Last good read 19 Sep 2026 at 12:00 UTC/);
});

test('public health keeps the bank link\'s own reason beside the difference', () => {
  assert.deepEqual(publicBankOverlay({ bank: 'needs_attention', bank_reason: 'login_required', bank_links_needing_attention: 1 }, true),
    { bank: 'needs_attention', bank_reason: 'login_required', bank_tie_out_reason: 'tie_out_gap' });
  for (const flags of [{ bank: 'ok', bank_reason: 'none' }, { bank: 'ok' }, { bank: 'needs_attention' }, { bank: 'unknown', bank_reason: 'unknown' }, {}, undefined])
    assert.deepEqual(publicBankOverlay(flags, true), { bank: 'needs_attention', bank_reason: 'tie_out_gap', bank_tie_out_reason: 'tie_out_gap' });
  assert.deepEqual(publicBankOverlay({ bank: 'needs_attention', bank_reason: 'login_required' }, false), {});
});

test('both contract copies are one file, and no new owner phrase or command is needed', () => {
  assert.deepEqual(readFileSync(new URL('../help-intake-contract.mjs', import.meta.url)),
    readFileSync(new URL('../worker/src/lib/help-intake-contract.js', import.meta.url)));
  const guide = readFileSync(new URL('../skills/financial-brain-technician/SKILL.md', import.meta.url), 'utf8');
  assert.match(guide, /"Help with my Brain"/);
  assert.doesNotMatch(guide + readFileSync(new URL('../brain.mjs', import.meta.url), 'utf8'), /bank-check/);
  assert.doesNotMatch(renderHelpReview({ diagnostics: 'Bank connections observed: 1', schema_version: 1 }), /rough size/);
});

test('the real Worker route answers the owner key only, and real /health keeps the link reason', async t => {
  const f = await setup(t);
  const { createWorker } = await import('../worker/src/index.js');
  const key = 'synthetic-' + 'k'.repeat(32);
  const env = { ...f.env, STORAGE: 'd1', ADMIN_KEY: key, BRAIN_NAME: 'synthetic' };
  const worker = createWorker();
  const ask = (path, headers = {}) => worker.fetch(new Request('https://brain.invalid' + path, { headers }), env, { waitUntil() {} });
  const path = '/api/admin/brain/freshness?status_only=1&bank_help=1';
  assert.equal((await ask(path)).status, 401);
  assert.equal((await ask(path, { 'X-Admin-Key': 'wrong' })).status, 401);
  const allowed = await ask(path, { 'X-Admin-Key': key });
  assert.equal(allowed.status, 200);
  assert.match(allowed.headers.get('cache-control'), /no-store/);
  const body = await allowed.json();
  assert.deepEqual(Object.keys(body), ['bank_check']);
  assert.equal(body.bank_check.accounts.length, 1);
  assert.doesNotMatch(JSON.stringify(body), privateText);
  await error('simplefin_login_required', 403)(f);
  const health = await (await ask('/health')).json();
  assert.equal(health.bank, 'needs_attention');
  assert.equal(health.bank_tie_out_reason, 'tie_out_gap', 'the open difference is still reported');
  assert.equal(health.bank_reason, 'login_required', 'and no longer hides the link reason');
  assert.doesNotMatch(JSON.stringify(health), privateText);
});

test('the Windows task facts come from the real local collector, even when the Worker has no bank check yet', async t => {
  const { buildDailyRefreshDefinition } = await import('../operations/daily-refresh-scheduler.mjs');
  const brain = await import('../brain.mjs');
  const home = mkdtempSync(tmpdir() + '/bank-win-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(Date, 'now', () => now);
  const plan = { identity: { id: 'v1-0123456789abcdef', principal: 'uid:501' }, manifest_path: home + '/test.manifest.json',
    manifest_path_hash: 'sha256:path', manifest_content_hash: 'sha256:content', source_plan_hash: 'sha256:sources',
    cron: '17 4 * * *', timezone: 'America/Phoenix', max_runtime_minutes: 45, enabled: true, ready: true, sources: [] };
  const opts = { platform: 'win32', home, nodePath: 'C:/test/node.exe', brainPath: 'C:/test/brain.mjs', runnerPath: 'C:/test/daily-refresh-run.mjs',
    nodeRealpath: path => path, nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }), nodePathAccess() {},
    runnerPathUsable: () => false, now: () => new Date(stamp) };
  const definition = buildDailyRefreshDefinition(plan, opts);
  let tasks = 0, reads = 0;
  const adapter = { read() { tasks++; return { exists: true, owned: true, enabled: true, definition,
    runtime: { known: true, fired: true, last_run_at: at('19'), exit_code: 0 } }; } };
  const d = await brain.collectBankHelp(plan.manifest_path, { manifest: {}, base: 'https://brain.invalid', plan,
    settings: { platform: 'win32', home, schedulerOptions: opts, schedulerAdapter: adapter },
    resolveKey: () => 'synthetic-' + 'k'.repeat(32), request: async url => { reads++; assert.match(String(url), /bank_help=1/); return Response.json({ unrelated: marker }); } });
  assert.deepEqual([reads, tasks], [1, 1]);
  assert.equal(d.daily_proof.slot, '2026-09-20T11:17:00.000Z', '04:17 Phoenix time');
  assert.equal(formatBankHelp(d, now).diagnostics, '', 'no bank check from the Worker: nothing is added');
  const withLink = text({ ...d, bank_check: { links: [{ codes: ['scheduled'] }], accounts: [] } });
  assert.match(withLink.daily, /^Bank daily job: did not start at the last slot\. Slot 20 Sep 2026 at 11:17 UTC\. Task started 19 Sep 2026 at 12:00 UTC\..*Signs: runner missing, /);
});

test('one reviewed note preserves both a missed daily and the independent bank evidence', async t => {
  const f = await setup(t);
  f.daily.last_run_at = at('19');
  const evidence = await observe(f);
  let reads = 0;
  const preview = await runSupportSend({ prepare: true }, sender(t, {
    readBankHelp: () => { reads++; return evidence; },
    readLocalEvidence: () => ({ ...ordinary(), diagnostics: { ...ordinary().diagnostics, daily_missed: 'missed' } }),
  }));
  assert.equal(reads, 1);
  assert.equal(preview.status, 'prepared');
  const lines = preview.payload.diagnostics.split('\n');
  assert.equal(lines.filter(line => line === wire.HELP_DAILY_MISSED_LINES.missed).length, 1);
  assert.equal(lines.filter(line => line.startsWith('Bank daily job: did not start at the last slot.')).length, 1);
  assert.equal(lines.filter(line => line.startsWith('Bank check 1:')).length, 1);
  assert.equal(validHelpEvidence(preview.payload.diagnostics), true);
  assert.equal(wire.validHelpEvidence(preview.payload.diagnostics,
    line => line === 'Bank balance check: tie_out_gap'), true);
  assert.ok(preview.review.includes(preview.payload.diagnostics));
});
