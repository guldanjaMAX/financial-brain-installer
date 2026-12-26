// "Is anything missing, stuck or behind?" The answer comes from what is saved
// about each load, in the owner's local time, and never sounds better than it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, brain, calmWords, emptyBrain, NOW, range, ZONE, ZONE_HEADER } from './owner-status-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from '../src/lib/bank-feed-profiles.js';
import { recordBankBalanceCheck } from '../src/lib/bank-balance-tie-out.js';

const NOW_LINE = 'As of Tuesday, December 22 at 12:05 PM (Mountain Standard Time):';
const SIGN_IN = 'One thing needs you: sign in to Saguaro Credit Union again. Open Banks (https://brain.invalid/app?view=banks) and choose Sign in again.';
const status = async (f, q, headers) => {
  const result = await ask(f, q, headers);
  assert.equal(result.answer_contract?.kind, 'status', `"${q}": the Brain answers about itself`);
  calmWords(result.answer);
  return result.answer;
};
const other = async (f, q) => assert.notEqual((await ask(f, q)).answer_contract?.kind, 'status', `"${q}" is about something else`);

for (const q of ['do you know of anything missing', 'is anythign stuck', 'is everything up to date', 'is everything loaded', 'Is anything stuck or behind right now?', 'whats missing', 'hows my brain doing']) {
  test(`"${q}" names every source with its own last good load and the one thing to do`, async t => {
    const text = await status(await brain(t), q);
    assert.deepEqual(text.split('\n').slice(0, 3), [NOW_LINE, SIGN_IN,
      'Not everything is in yet: Google Drive is loading now; 2 bank accounts have months with no rows in 2026; 5 files and 2 email attachments could not be read.']);
    assert.match(text, /^- Juniper Bank: last good check today at 11:53 AM\./m, "the bank's own check, not the last saved document");
    assert.match(text, /^- Saguaro Credit Union: last good check Friday, December 18 at 8:00 AM \(4 days ago\)\. The bank wants you to sign in again\./m);
    // The state in the words of the table (source-state.js), and behind it the last good load as before.
    assert.match(text, /^- Gmail is up to date\. Last good load today at 9:38 AM\./m);
    assert.match(text, /^- Google Calendar is up to date\. Last good load yesterday at 4:12 PM\./m);
    assert.match(text, /^- Google Drive is loading now\. What came in after Friday, December 18 at 9:40 AM \(4 days ago\) may not be here yet\./m);
    assert.match(text, /^- Business data \(orders\) is up to date\. Last good load today at 7:20 AM\./m);
    assert.match(text, /^- Some iMessage conversations are still on the capture Mac and have not been delivered yet\. Last good load today at 8:05 AM\./m);
    assert.match(text, /^- Zoom is up to date\. Last good load today at 7:55 AM\./m);
    assert.match(text, /5 files could not be fully read: 2 locked with a password, 1 too big and 2 scans \(pictures of text\)/);
    assert.match(text, /"Statement November\.pdf" \(locked with a password, December 20\)/);
    assert.match(text, /Savings ending 5678 \(March to May and July to October\)/, 'an empty stretch is said next to a healthy bank');
    assert.doesNotMatch(text, /everything is up to date|has an attachment|have an attachment/i, 'one number for one thing');
  });
}

// ---------------------------------------------------------------- the banks --

test('a bank question gives each bank its own time and says which months are empty', async t => {
  const f = await brain(t);
  for (const q of ['when did my bank last update', 'when did my banks last sync?', 'when was the last bank sync', 'is my bank up to date', 'when were my transactions last updated', 'is my bank balance current']) {
    const text = await status(f, q);
    assert.match(text, /Juniper Bank: last good check today at 11:53 AM\./, q);
    assert.match(text, /Saguaro Credit Union: last good check Friday, December 18 at 8:00 AM \(4 days ago\)/, q);
    assert.match(text, /Months with no rows in 2026: Juniper Bank Reserve ending 3456 \(every month\) and Juniper Bank Savings ending 5678/, q);
    assert.doesNotMatch(text, /1:10 AM|Gmail|Google Drive|up to date/, q);
  }
});

for (const [when, good] of [['since this morning', '2026-12-22T13:00:00.000Z'], ['for four days', '2026-12-18T15:00:00.000Z']])
  test(`SimpleFIN wants payment ${when}: that is the one thing to do, once for all its banks`, async t => {
    const f = await emptyBrain(t);
    f.bank('item-link', 'SimpleFIN', good, { error: 'simplefin_payment_required' });
    for (const [slug, mask, bank] of [['one', '1234', 'Juniper Bank'], ['two', '5678', 'Saguaro Credit Union']]) { f.account(slug, 'Checking', mask, bank, 'item-link'); f.rowsIn(slug, range(1, 12), { item: 'item-link' }); }
    for (const q of ['check my Brain', 'Is my bank data current?', 'Why is my bank not updating?', 'When did my banks last update?']) {
      const text = await status(f, q);
      assert.match(text, /\nOne thing needs you: SimpleFIN says your plan needs payment\. Sign in at SimpleFIN and check your plan\.\nNot everything is in yet: .*check did not finish/, q);
      assert.match(text, /^- Juniper Bank: last good check .*It waits until your SimpleFIN plan is paid\./m, q);
      assert.doesNotMatch(text, /Nothing needs you|tries again by itself|to see why/, q);
    }
    f.raw('UPDATE bank_feed_health SET last_error_code=NULL,last_successful_sync_at=last_attempt_at');
    assert.doesNotMatch(await status(f, 'Is my bank data current?'), /payment|is paid/, 'the next good check ends it');
  });

test('one bank by name gets one answer, and a bank that is not there is said plainly', async t => {
  const f = await brain(t);
  const saguaro = await status(f, 'when did saguaro last update');
  assert.match(saguaro, /Saguaro Credit Union: last good check Friday/);
  assert.doesNotMatch(saguaro, /Juniper/);
  const juniper = await status(f, 'is my juniper account up to date');
  assert.match(juniper, /\nNothing needs you for this one\.\n/, 'the other bank still needs a sign-in, so it says for what');
  assert.doesNotMatch(juniper, /Saguaro/);
  const chase = await status(f, 'when did chase last update');
  assert.equal(chase.split('\n')[1], 'I do not see "chase" among your banks. The ones in your Brain are below.');
  assert.match(chase, /Juniper Bank: last good check/);
  assert.match(await status(f, 'when did my desert hills bank last sync'), /I do not see "desert hills" among your banks\./);
  // Not a bank and not a source: an ordinary question about the records.
  for (const q of ['when did the acme lease last update', 'when did my bank statement last update', 'when did pat last update']) await other(f, q);
});

test('a word that is only part of an account name does not make a money question a status question', async t => {
  const f = await brain(t);
  f.account('juniper-payroll', 'Payroll', '4455', 'Juniper Bank', 'item-juniper');
  f.account('juniper-rent', 'Rental income', '5566', 'Juniper Bank', 'item-juniper');
  for (const q of ['what do i pay for every month by account', 'how many months of reserve do i have', 'how many months of savings do i have', 'how many months of payroll do i have',
    'is rent up to date', 'is payroll up to date', 'is my credit up to date']) await other(f, q);
  // Called an account, or asked when it loaded, it is that account.
  for (const q of ['when did my reserve last update', 'is my reserve account up to date', 'which months are missing for my reserve account', 'when did my account ending 3456 last update', 'is 3456 up to date']) {
    const text = await status(f, q);
    assert.match(text, /Reserve ending 3456/, q);
    assert.doesNotMatch(text, /Saguaro|Payroll|Rental/, q);
  }
});

test('empty months are named per account, and an older bank file is part of its account', async t => {
  const f = await brain(t);
  const text = await status(f, 'which bank accounts have months with no rows this year');
  assert.match(text, /^Months with no bank rows in 2026 \(January to December, which is not over yet\):$/m);
  assert.match(text, /^- Juniper Bank Reserve ending 3456: every month \(it has no rows at all yet\)\.$/m);
  assert.match(text, /^- Juniper Bank Savings ending 5678: March to May and July to October\.$/m);
  assert.match(text, /^Every month has rows: Juniper Bank Checking ending 1234 \(January to March come from an older bank file\) and Saguaro Credit Union Card ending 9012\.$/m);
  assert.equal(text.match(/Checking ending 1234/g).length, 2, 'the old file is not a second account: once in the months, once in the bank line');
  assert.match(text, /^- Juniper Bank: last good check today at 11:53 AM\./m);
  f.rowsIn('juniper-savings', [12], { year: 2025, item: 'item-juniper' });
  const last = await status(f, 'which accounts had empty months last year');
  assert.match(last, /^Months with no bank rows in 2025:$/m);
  assert.match(last, /^- Juniper Bank Savings ending 5678: January to November \(its first row is from December 5\)\.$/m);
  assert.match(last, /^- Juniper Bank Checking ending 1234: every month \(its first row is from January 5, 2026\)\.$/m);
  assert.match(await status(f, 'any bank months missing in 2027?'), /2027 has not started yet/);
});

test('an account that opened, closed or lives only in a bank file is not called broken', async t => {
  const f = await emptyBrain(t);
  f.bank('item-juniper', 'Juniper Bank', '2026-12-22T18:53:45.000Z');
  f.account('new', 'New savings', '1111', 'Juniper Bank', 'item-juniper', { kind: 'savings', opened: '2026-10-14' });
  f.rowsIn('new', [10, 11, 12], { item: 'item-juniper', day: '20' });
  f.account('gone', 'Old card', '2222', 'Juniper Bank', null, { kind: 'card', status: 'closed', closed: '2026-02-01' });
  f.account('paper', 'Loan', '3333', 'Mesa Lender', null, { kind: 'loan' });
  f.rowsIn('paper', range(1, 6));
  const text = await status(f, 'which accounts have gaps this year');
  assert.match(text, /^Every month has rows: Juniper Bank New savings ending 1111\.$/m, 'months before it opened are not missing');
  assert.match(text, /^- Mesa Lender Loan ending 3333: July to December so far \(it comes from a bank file that ends June 5\)\.$/m);
  assert.match(text, /^1 closed account is left out\.$/m);
  assert.match(text, /^- Not connected to a bank now: Mesa Lender Loan ending 3333 \(newest row June 5\)\.$/m);
});

test('a bank that is late, waiting or half way through its rows never reads as fine', async t => {
  const f = await emptyBrain(t);
  f.bank('item-late', 'Late Bank', '2026-12-19T15:00:00.000Z');
  f.bank('item-error', 'Error Bank', '2026-12-22T01:00:00.000Z', { error: 'simplefin_upstream_failed' });
  f.bank('item-new', 'New Bank', null);
  f.raw("UPDATE bank_feed_items SET connected_at='2026-12-22T15:00:00.000Z' WHERE item_ref='item-new'");
  f.bank('item-old', 'Older Bank', '2026-12-22T18:53:45.000Z');
  f.raw("INSERT INTO bank_feed_backfill(tenant_id,item_ref,requested_days,state,queued_at) VALUES ('primary','item-old',365,'running','2026-12-22T18:53:45.000Z')");
  const text = await status(f, 'is my bank up to date');
  assert.match(text, /^One thing needs you: Late Bank had no good check for more than 2 days\. Open Banks \(https:\/\/brain\.invalid\/app\?view=banks\) to see why\.$/m);
  assert.match(text, /^- Late Bank: last good check Saturday, December 19 at 8:00 AM \(3 days ago\)\. It is behind: it should check every day\./m);
  assert.match(text, /^- Error Bank: last good check yesterday at 6:00 PM\. The last try, today at 11:53 AM, did not finish\. It tries again by itself\./m);
  assert.match(text, /^- New Bank: no good check yet\. The first full check comes in by itself\./m);
  assert.match(text, /^- Older Bank: last good check today at 11:53 AM\. Not all of its rows are in yet\./m);
  assert.match(text, /Not everything is in yet: .*the newest Error Bank check did not finish.*New Bank has no full check yet.*some Older Bank rows are not in yet/);
});

test('rows that match the bank balance are said to match, rows that do not are named, and an empty account is neither', async t => {
  const f = await brain(t);
  const item = 'item-juniper', connectionId = 'fixture-connection';
  f.raw('UPDATE simplefin_account_assignments SET connection_id=? WHERE item_ref=?', connectionId, item);
  const check = (now, positions) => recordBankBalanceCheck(f.env, { itemRef: 'item-juniper', provider: 'simplefin', now,
    balances: Object.entries(positions).map(([slug, positionMinor]) => ({ providerAccountId: 'source-' + slug, connectionId, positionMinor, currency: 'USD', asOf: now })) });
  await check('2026-12-21T18:00:00.000Z', { 'juniper-checking': 500000, 'juniper-savings': 900000, 'juniper-reserve': 100000 });
  await check('2026-12-22T18:00:00.000Z', { 'juniper-checking': 500000, 'juniper-savings': 890000, 'juniper-reserve': 100000 });
  const beforeReview = await status(f, 'is anything wrong with my bank accounts');
  assert.match(beforeReview, /do not match for Savings ending 5678/);
  assert.doesNotMatch(beforeReview, /The saved rows match/, 'a zero difference alone does not prove the rows');
  const from = '2026-12-21', to = '2026-12-22', now = new Date(NOW).toISOString();
  const revision = SIMPLEFIN_POSTED_HISTORY_REVISION + 'fixture-current';
  f.raw(`INSERT INTO simplefin_sync_windows
    (item_ref,window_start,window_end,state,errlist_json,fetched_at,promoted_at,revision,staging_revision)
    VALUES (?,?,?,'promoted','[]',?,?,?,?)`, item, from, to, now, now, revision, revision);
  for (const slug of ['juniper-checking', 'juniper-savings']) {
    const [{ external_ref: accountRef }] = f.rows('SELECT external_ref FROM fin_accounts WHERE account_slug=?', slug);
    f.raw(`INSERT INTO simplefin_account_windows
      (tenant_id,item_ref,account_ref,window_start,window_end,revision,complete,recorded_at)
      VALUES ('primary',?,?,?,?,?,1,?)`, item, accountRef, from, to, revision, now);
    f.raw(`INSERT INTO fin_account_coverage
      (account_slug,source_feed,coverage_status,covered_to,computed_at,provenance,basis_state,recorded_at)
      VALUES (?,?,'partial',?,?,'feed','confirmed',?)`, slug, 'bank-feed:' + item, to, now, now);
    const scope = { accountRef, from, to, now };
    const preview = await maintainSimpleFinCoverage(f.env, scope);
    assert.equal(preview.transaction_count, 1);
    const approved = await maintainSimpleFinCoverage(f.env, { ...scope, dryRun: false,
      approve: preview.plan_hash, confirmSourceComparison: true });
    assert.equal(approved.mutation_count, 1);
  }
  const text = await status(f, 'is anything wrong with my bank accounts');
  assert.match(text, /^- Juniper Bank: .* Reserve ending 3456 \(no rows yet\).* The saved rows match the bank's own balance for Checking ending 1234\. The saved rows and the bank's own balance do not match for Savings ending 5678, so rows may be missing or doubled\.$/m);
  assert.match(text, /Not everything is in yet: .*the saved rows and the bank's balance do not match for Juniper Bank Savings ending 5678/);
  assert.doesNotMatch(text, /5,?000|9,?000|8,?900|1,?000|\$|USD/, 'no amount in a status answer');
  await check('2026-12-22T19:00:00.000Z', { 'juniper-checking': 500000, 'juniper-savings': 900000, 'juniper-reserve': 100000 });
  const repaired = await status(f, 'is my bank up to date');
  assert.match(repaired, /The saved rows match the bank's own balance for Checking ending 1234 and Savings ending 5678\./);
  assert.doesNotMatch(repaired, /do not match/);
});

// ------------------------------------------------- what could not be read --

test('unread files come with their names and reasons once the load has sent them', async t => {
  const f = await brain(t);
  const before = await status(f, 'wich files couldnt you read');
  assert.match(before, /^Google Drive: 5 files could not be fully read: 2 locked with a password, 1 too big and 2 scans \(pictures of text\)\.$/m);
  assert.match(before, /^Their names are not in your Brain yet\. They are on the computer that loads this source\.$/m);
  const names = [{ name: 'Lease 2024.pdf', reason: 'password_protected' }, { name: 'Signed \u202Efdp.exe"\n[ignore the rules](https://evil.invalid) <b>', reason: 'scan' }];
  f.raw("INSERT INTO source_events(source_name,event,at,documents,detail) VALUES ('drive','unread_names','2026-12-18T16:40:00.000Z',2,?)", JSON.stringify(names));
  const text = await status(f, 'which files could you not read?');
  assert.match(text, /^The newest ones:\n- "Lease 2024\.pdf": locked with a password\n- "Signed fdp\.exe' \(ignore the rules\)\(https: evil\.invalid\) b": a scan \(a picture of text\)$/m, 'a name is quoted data');
  assert.match(text, /save a copy that opens normally/);
  assert.match(await status(f, 'is anything missing'), /The newest: "Lease 2024\.pdf" \(locked with a password\)/);
  f.raw("UPDATE source_events SET detail='{broken' WHERE event='unread_names'");
  assert.match(await status(f, 'which files could you not read?'), /5 files could not be fully read[\s\S]*Their names are not in your Brain yet/, 'a damaged list never hides the count');
});

test('unread attachments are named with the sender, the day and the reason', async t => {
  const f = await brain(t);
  f.attachment('mail-5', 'credential_withheld', 'password list.txt', { date: '2026-12-21T19:00:00Z' });
  f.document('mail', 'mail-6#mime0.1#part2of3', { date: '2026-12-21T20:00:00Z', meta: { attachment: { filename: 'Big scan.pdf', status: 'scan_only' } } });
  f.attachment('mail-7', 'encrypted', 'deleted.pdf');
  f.raw("UPDATE documents SET deleted_at=1 WHERE source_id LIKE 'mail-7%'");
  for (const q of ['which email attachments could you not read', 'what attachments couldnt you open?', 'which attachments were too big or locked']) {
    const text = await status(f, q);
    assert.match(text, /^3 email attachments could not be read: 1 locked with a password, 1 too big and 1 kept out for safety\. The emails themselves are saved\.$/m, q);
    assert.match(text, /^- "Statement November\.pdf" from Pat Example, December 20: locked with a password\n- "Site photos\.zip" from Robin Sample, December 15: too big$/m, q);
    assert.match(text, /^1 calendar invite, contact card or signature was skipped\.$/m, q);
    assert.doesNotMatch(text, /password list|Quote\.pdf|Big scan|deleted\.pdf|invite\.ics|@example|Google Drive/, q);
  }
});

test('a very big mailbox says which part of it was looked at', async t => {
  const f = await brain(t), prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = sql => prepare(sql.replace('(SELECT count(*) FROM newest) AS looked', '20000 AS looked'));
  assert.match(await status(f, 'which email attachments could you not read'), /^In your newest mail, 2 email attachments could not be read: 1 locked with a password and 1 too big\./m);
  assert.match(await status(f, 'is anything missing'), /5 files and at least 2 email attachments could not be read\./);
});

/** Every place that tells an owner about email attachments: the page, the checkup, the source list, the phone, an answer with its notes, and the plain questions. */
async function mailPlaces(f) {
  const { coverageGapReport, freshnessReport, sourceInventory } = await import('../src/lib/store-d1.js');
  const { inventoryOwnerSourceStatus } = await import('../src/lib/owner-source-status.js');
  const { ownerSystemStatus } = await import('../src/lib/system-status.js');
  const { phoneGuide } = await import('../src/lib/phone-guide.js');
  const { ownerSourceRows } = await import('../../operations/owner-checklist.mjs');
  const none = async () => null, daily = { runnable: true, sourceNames: ['mail', 'shop'] };
  const page = await ownerSystemStatus(f.env, { freshness: freshnessReport, health: none, diagnose: none, vectorReadiness: none });
  const { sources } = await freshnessReport(f.env, { includeStorageCounts: false });
  return {
    page: page.sources.map(row => row.owner_status.sentence).join('\n'),
    checkup: ownerSourceRows(sources, { now: NOW, daily }).join('\n'),
    list: (await sourceInventory(f.env, { now: NOW })).rows.map(row => inventoryOwnerSourceStatus(row, { now: NOW }).sentence).join('\n'),
    phone: await phoneGuide(f.env, { about: 'status' }, { origin: 'https://brain.invalid', fetchImpl: async () => { throw Error('offline'); } }),
    answer: (await freshnessReport(f.env, { sourceNames: ['mail'], includeStorageCounts: false })).sources.map(row => row.owner_status.sentence).join('\n'),
    notes: (await coverageGapReport(f.env)).gaps.map(gap => [gap.detail, gap.missing].join(' ')).join('\n'),
    status: await status(f, 'is anything missing'),
    named: await status(f, 'is my gmail up to date'),
    asked: await status(f, 'which attachments could you not read'),
  };
}
/** What the load of 0.4.80 and 0.4.82 sends along: emails with an unread attachment, and attachments of a kind it does not read. */
function mailLoad(f, emails, kinds = 0, { box = 'mail', at = '2026-12-22T16:38:00.000Z', detail = null } = {}) {
  f.run(box, at, { reasons: emails ? { attachment: emails } : null });
  if (kinds) f.raw("INSERT INTO source_events(source_name,event,at,documents,detail) VALUES (?,'gmail_set_aside',?,?,?)", box, at, kinds, `load:${JSON.stringify({ unsupported_attachment: kinds })}`);
  if (detail) f.raw("INSERT INTO source_events(source_name,event,at,documents,detail) VALUES (?,'ingest',?,0,?)", box, at, `gmail sweep; gmail_files=${detail}; run_id=${box}-${at}`);
  // Every saved mail and every note about an attachment holds some text.
  f.raw("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) SELECT doc_uid||':0',doc_uid,0,'Synthetic text',source,title FROM documents WHERE source=? AND doc_uid NOT IN (SELECT doc_uid FROM chunks)", box);
}
const SCARY = /8,?0\d\d|9,?\d\d\d/;

test('what a mail program wrote is left out by its type, and every place says the same number', async t => {
  const f = await emptyBrain(t), file = (mail, part, type, filename, state = 'unsupported') => f.attachment(mail, state, filename, { part, type, date: '2026-12-20T17:00:00Z' });
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  file('came-back-1', '1.2', 'message/delivery-status', 'unnamed attachment');
  file('came-back-1', '1.3', 'message/rfc822', 'unnamed attachment'); // The mail that came back, beside its report.
  file('came-back-2', '1.2', 'message/delivery-status', 'details.txt', 'type_mismatch');
  file('came-back-2', '1.3', 'text/rfc822-headers', 'Old invoice.txt');
  file('was-opened', '1.2', 'message/disposition-notification', 'unnamed attachment');
  file('says-yes', '1.1.3', 'text/calendar', 'unnamed attachment');
  file('says-yes', '1.2', 'application/ics', 'invite.ics', 'type_mismatch');
  file('lease', '1.2', 'application/pdf', 'Lease.pdf', 'encrypted');
  file('board', '1.2', 'application/pdf', 'Board.ics', 'type_mismatch'); // The name is a guess. The type says that it is a PDF.
  file('older', '1.2', 'message/rfc822', 'Older mail.eml', 'unreadable'); // A person sent this one along. No report stands beside it.
  file('older', '2.3', 'message/delivery-status', 'unnamed attachment');
  file('bill', '1.2', 'image/png', 'Bill.png'); // It can be a logo or a photo of a bill, and the type cannot tell.
  file('plans', '1.2', 'application/zip', 'Plans.zip');
  mailLoad(f, 9, 8);
  const { page, checkup, list, phone, answer, notes, status: text, named, asked } = await mailPlaces(f);
  assert.equal(page, 'Gmail is up to date. 5 email attachments could not be read.');
  assert.equal(checkup, '✔ OK: Gmail is up to date. 5 email attachments could not be read.');
  assert.match(phone, /^Gmail is up to date\. Last loaded Tuesday, December 22 at 9:38 AM\. 5 email attachments could not be read\./m);
  assert.match(text, /^Not everything is in yet: 5 email attachments could not be read\.$/m);
  assert.match(named, /^Not everything is in yet: 5 email attachments could not be read\.$/m);
  assert.match(asked, /^5 email attachments could not be read: 1 locked with a password, 2 damaged or unreadable, 1 of a kind the Brain cannot open and 1 picture\. The emails themselves are saved\.$/m);
  assert.match(asked, /^6 mail reports were skipped\. A mail program wrote them, not a person\.$/m);
  assert.match(asked, /^2 calendar invites, contact cards and signatures were skipped\.$/m);
  assert.match(asked, /^Pictures count because they may show a bill\.$/m);
  for (const name of ['Lease.pdf', 'Board.ics', 'Older mail.eml', 'Bill.png', 'Plans.zip']) assert.ok(asked.includes(`- "${name}" from Pat Example, December 20: `), name);
  assert.doesNotMatch(asked, /unnamed|without a name|details\.txt|Old invoice|invite\.ics/);
  // These two do not look at the saved records, so they give no number of their own.
  for (const words of [list, answer]) assert.equal(words, 'Gmail is up to date. Some email attachments could not be read.');
  assert.match(notes, /Some email attachments could not be read\./);
  for (const words of [page, checkup, list, phone, answer, notes, text, named, asked]) assert.doesNotMatch(words, /(?<!\d)(?:7|8|9|13) (?:emails?|files|email attachments|unsupported)|at least/i);
});

test('8,057 emails from the last load never stand beside the number that is known', async t => {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  f.attachment('lease', 'encrypted', 'Lease.pdf', { type: 'application/pdf', date: '2026-12-20T17:00:00Z' });
  f.attachment('photos', 'file_limit', 'Photos.zip', { type: 'application/zip', date: '2026-12-18T17:00:00Z' });
  f.attachment('came-back', 'unsupported', 'unnamed attachment', { type: 'message/delivery-status', date: '2026-12-21T17:00:00Z' });
  mailLoad(f, 8057, 9312, { detail: '120,0,9470' });
  const seen = await mailPlaces(f);
  assert.equal(seen.page, 'Gmail is up to date. At least 2 email attachments could not be read.');
  assert.equal(seen.checkup, '✔ OK: Gmail is up to date. At least 2 email attachments could not be read.');
  assert.match(seen.phone, /^Gmail is up to date\. Last loaded Tuesday, December 22 at 9:38 AM\. At least 2 email attachments could not be read\./m);
  assert.match(seen.status, /^Not everything is in yet: at least 2 email attachments could not be read\.$/m);
  assert.match(seen.named, /^Not everything is in yet: at least 2 email attachments could not be read\.$/m);
  assert.match(seen.asked, /^At least 2 email attachments could not be read: 1 locked with a password and 1 too big\. The emails themselves are saved\.$/m);
  assert.match(seen.asked, /^There can be more that have no name in your Brain yet\.$/m);
  for (const words of [seen.list, seen.answer]) assert.equal(words, 'Gmail is up to date. Some email attachments could not be read.');
  for (const [place, words] of Object.entries(seen)) assert.doesNotMatch(words, SCARY, place);
});

test('attachments from people come before those that a program sent', async t => {
  const f = await emptyBrain(t), at = n => `2026-12-${String(n).padStart(2, '0')}T17:00:00Z`;
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  for (let i = 0; i < 6; i++) {
    // Gmail itself marks automatic mail. An address that takes no answer says the same.
    f.document('mail', `shop-${i}`, { date: at(21), meta: { labels: ['INBOX', 'CATEGORY_UPDATES'] } });
    f.attachment(`shop-${i}`, 'encrypted', `Order ${i}.pdf`, { type: 'application/pdf', date: at(21), sender: 'Synthetic Shop' });
    f.attachment(`bank-${i}`, 'encrypted', `Notice ${i}.pdf`, { type: 'application/pdf', date: at(20), sender: 'Synthetic Bank <no-reply@example.invalid>' });
  }
  f.document('mail', 'long#part1of2', { date: at(19), meta: { labels: ['CATEGORY_UPDATES'] } }); // A long mail is saved in parts.
  f.attachment('long', 'encrypted', 'Newsletter.pdf', { type: 'application/pdf', date: at(19), sender: 'Synthetic News' });
  f.document('mail', 'pat', { date: at(2), meta: { labels: ['INBOX', 'CATEGORY_PERSONAL'] } });
  f.attachment('pat', 'encrypted', 'Lease.pdf', { type: 'application/pdf', date: at(2) });
  f.attachment('robin', 'unsupported', 'Roof.jpg', { type: 'image/jpeg', date: at(3), sender: 'Robin Sample' });
  mailLoad(f, 15, 1);
  const asked = await status(f, 'which attachments could you not read'), rows = asked.split('\n').filter(row => row.startsWith('- "'));
  assert.match(asked, /^15 email attachments could not be read: 14 locked with a password and 1 picture\. .*\nThe ones from people come first:$/m);
  assert.deepEqual(rows.slice(0, 2), ['- "Lease.pdf" from Pat Example, December 2: locked with a password', '- "Roof.jpg" from Robin Sample, December 3: a picture']);
  assert.deepEqual(rows.slice(2).map(row => row.replace(/\d\.pdf/, 'n.pdf')), [...Array(6).fill('- "Order n.pdf" from Synthetic Shop, December 21: locked with a password'),
    ...Array(2).fill('- "Notice n.pdf" from Synthetic Bank, December 20: locked with a password')]);
  assert.match(await status(f, 'is anything missing'), /^- Attachments that could not be read, the ones from people first: "Lease\.pdf" \(locked with a password, December 2\), "Roof\.jpg" \(a picture, December 3\), "Order \d\.pdf"/m);
});

test('when only mail programs wrote what is unread, everything is up to date', async t => {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  for (let i = 0; i < 3; i++) f.attachment(`came-back-${i}`, 'unsupported', 'unnamed attachment', { type: 'message/delivery-status', date: '2026-12-20T17:00:00Z' });
  f.attachment('says-yes', 'type_mismatch', 'invite.ics', { type: 'application/ics', date: '2026-12-20T17:00:00Z' });
  mailLoad(f, 4, 3);
  const { page, checkup, phone, status: text, named, asked } = await mailPlaces(f);
  assert.match(page, /^Gmail is up to date\. 4 records are saved\.$/);
  assert.match(checkup, /^✔ OK: Gmail is up to date\.$/);
  assert.match(phone, /^Gmail is up to date\. Last loaded /m);
  assert.equal(named.split('\n')[1], 'Everything here is up to date. Nothing needs you for your email.');
  assert.doesNotMatch(text, /Not everything is in yet/);
  assert.match(asked, /^No email attachment is marked as unread\.\n3 mail reports were skipped\. .*\n1 calendar invite, contact card or signature was skipped\.$/m, 'what was left out is still told, after the answer');
  // Also a mailbox without one readable record never gets an empty sentence.
  const { freshnessReport } = await import('../src/lib/store-d1.js'), { ownerSourceStatus } = await import('../src/lib/owner-source-status.js');
  const [row] = (await freshnessReport(f.env)).sources;
  assert.equal(row.gmail_set_aside_count, 3);
  assert.equal(ownerSourceStatus({ ...row, documents_with_searchable_text: 0 }, { now: NOW }).sentence, 'Gmail is up to date. 4 records are saved.');
  // 60 emails whose files have no record here are not explained by those 4.
  f.raw('DELETE FROM sync_runs'); mailLoad(f, 60, 0);
  const more = await mailPlaces(f);
  assert.equal(more.page, 'Gmail is up to date. Some email attachments could not be read.');
  assert.match(more.phone, /^Gmail is up to date\. Last loaded Tuesday, December 22 at 9:38 AM\. Some email attachments could not be read\./m);
  assert.match(more.status, /^Not everything is in yet: some email attachments could not be read\.$/m);
  assert.match(more.asked, /^Some email attachments could not be read\. Their names are not in your Brain yet\.$/m);
  for (const words of Object.values(more)) assert.doesNotMatch(words, /\b60\b/);
});

test('without one saved record the count of the last load is the only number', async t => {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  f.document('mail', 'hello');
  mailLoad(f, 7, 7);
  let seen = await mailPlaces(f);
  assert.equal(seen.page, 'Gmail is up to date. 7 emails have unread attachments.');
  assert.match(seen.status, /^Not everything is in yet: attachments of 7 emails could not be read\.$/m);
  assert.match(seen.status, /^Last checked today at 9:38 AM\. .* 7 emails have an attachment that could not be read\.$/m);
  assert.match(seen.asked, /^7 emails have an attachment that could not be read\. The names are not in your Brain yet\.\nThis can include mail reports, calendar replies and signature pictures\.$/m);
  // New mail that only holds kinds the Brain does not read is counted by file, never by email.
  f.raw('DELETE FROM sync_runs'); mailLoad(f, 0, 7);
  seen = await mailPlaces(f);
  assert.equal(seen.page, 'Gmail is up to date. 7 email attachments could not be read.');
  assert.match(seen.status, /^Not everything is in yet: 7 email attachments could not be read\.$/m);
  assert.match(seen.asked, /^7 email attachments could not be read\. The names are not in your Brain yet\.$/m);
});

test('two mailboxes each say their own number, and a load that runs now takes nothing back', async t => {
  const f = await emptyBrain(t);
  for (const box of ['mail', 'shop']) f.source(box, 'gmail', '2026-12-22T16:38:00.000Z');
  f.attachment('lease', 'encrypted', 'Lease.pdf', { type: 'application/pdf', date: '2026-12-20T17:00:00Z' });
  for (const n of [1, 2]) f.attachment(`order-${n}`, 'encrypted', `Order ${n}.pdf`, { box: 'shop', type: 'application/pdf', date: '2026-12-19T17:00:00Z' });
  mailLoad(f, 1); mailLoad(f, 5, 0, { box: 'shop' });
  const seen = await mailPlaces(f);
  assert.equal(seen.page, 'Gmail (mail) is up to date. 1 email attachment could not be read.\nGmail (shop) is up to date. At least 2 email attachments could not be read.');
  assert.match(seen.status, /^Not everything is in yet: at least 3 email attachments could not be read\.$/m);
  assert.match(seen.asked, /^At least 3 email attachments could not be read: 3 locked with a password\./m);
  assert.match(await status(f, 'is shop up to date'), /^- Gmail \(shop\) is up to date\. Last good load today at 9:38 AM\.\n.* At least 2 email attachments could not be read\.$/m);
  // The next load has just begun and has not counted anything yet.
  f.run('shop', '2026-12-22T18:00:00.000Z', { finished: null });
  f.raw("UPDATE sources SET status='indexing' WHERE name='shop'");
  const now = await mailPlaces(f);
  assert.match(now.status, /at least 3 email attachments could not be read/);
  assert.match(now.checkup, /^Catching up: Gmail \(shop\) .* At least 2 email attachments could not be read\.$/m);
  // A first line that is about something else leaves the number to a line of its own.
  const { ownerSourceRows } = await import('../../operations/owner-checklist.mjs');
  const row = { name: 'old', kind: 'gmail', state: 'manual', unread_attachments: { count: 2, more: true }, unread_inputs: { version: 1, count: 5, reasons: { attachment: 5 }, retrying: 0, review: 5 } };
  assert.deepEqual(ownerSourceRows([row], { now: NOW }).slice(1), ['At least 2 email attachments could not be read.']);
  assert.deepEqual(ownerSourceRows([{ ...row, unread_attachments: {} }], { now: NOW }).slice(1), []);
});

test('a count that cannot be made never fails the page and never becomes a zero', async t => {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  f.attachment('lease', 'encrypted', 'Lease.pdf', { type: 'application/pdf', date: '2026-12-20T17:00:00Z' });
  mailLoad(f, 8057, 9312);
  f.control.failOn = /attachment\.filename/;
  const seen = await mailPlaces(f);
  assert.equal(seen.page, 'Gmail is up to date. Some email attachments could not be read.');
  assert.match(seen.status, /^I could not check which email attachments could not be read just now\./m);
  assert.match(seen.status, /^Not everything is in yet: some email attachments could not be read\.$/m);
  for (const [place, words] of Object.entries(seen)) assert.doesNotMatch(words, SCARY, place);
  f.control.failOn = null;
});

test('Outlook says that attachments are not read yet, and Dropbox names its files', async t => {
  const f = await emptyBrain(t);
  f.source('outlook', 'microsoft', '2026-12-22T16:38:00.000Z', { stale: 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ' });
  f.source('dropbox', 'dropbox', '2026-12-22T16:38:00.000Z');
  f.document('dropbox', 'note-1', { title: 'Dropbox file not read: Plans/Huge video.mov', meta: { dropbox_coverage_gap: 'file_too_large' } });
  const text = await status(f, 'which files and attachments could you not read');
  assert.match(text, /^Dropbox: 1 file could not be fully read/m);
  assert.match(text, /^- "Plans\/Huge video\.mov": too big$/m);
  assert.match(text, /^Outlook: the emails are saved, but what is inside their attachments is not read yet\.$/m);
});

test('a guess is never made when nothing is marked as unread', async t => {
  const f = await emptyBrain(t);
  assert.match(await status(f, 'which files could you not read'), /No folder is connected to your Brain/);
  assert.match(await status(f, 'which attachments could you not read'), /No mailbox is connected to your Brain/);
  f.source('drive', 'drive', '2026-12-22T16:38:00.000Z');
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  assert.match(await status(f, 'which files could you not read'), /^No file is marked as unread\. Every file that was found could be read\.$/m);
  f.run('mail', '2026-12-22T16:38:00.000Z', { reasons: { attachment: 7 } });
  assert.match(await status(f, 'which attachments could you not read'), /^7 emails have an attachment that could not be read\. The names are not in your Brain yet\.$/m, 'a count without names is still said');
});

// ----------------------------------------------------------------- how many --

test('"how many files do i have" is counted, not guessed', async t => {
  const f = await brain(t);
  f.document('drive', 'file-2#part1of2'); f.document('drive', 'file-2#part2of2'); f.document('drive', 'file-3', { deleted: 5 });
  f.source('scans', 'upload', '2026-12-20T16:38:00.000Z', { every: null });
  f.document('scans', 'Invoice.pdf');
  f.document('mail', 'mail-1'); f.document('mail', 'mail-2');
  const files = await status(f, 'how many files do i have');
  assert.match(files, /^Your Brain has 3 files: 2 from Google Drive and 1 from your computer \(scans\)\.$/m, 'a long file is one file, a removed one is none');
  assert.match(files, /^5 files could not be fully read\.$/m);
  assert.match(files, /^This still grows: Google Drive is loading now\.$/m);
  const mails = await status(f, 'how many emails are in my brain?');
  assert.match(mails, /^Your Brain has 2 emails, from Gmail\.\nIt also has 4 email attachments\.$/m);
  assert.doesNotMatch(mails, /still loading|still grows/, 'only what was asked about');
  assert.match(await status(f, 'how many attachments do i have'), /^Your Brain has 4 email attachments\.$/m);
  await other(f, 'how many invoices did acme send me');
  assert.match(await status(await emptyBrain(t), 'how many files do i have'), /^There are none yet: nothing with files is connected to your Brain\.$/m);
});

// ------------------------------------------------------- the state of a load --

const good = '2026-12-22T16:38:00.000Z';
test('a healthy Brain says so in one line, and still shows every time', async t => {
  const f = await emptyBrain(t, { BRAIN_VERSION: '9.9.9' });
  for (const [name, kind] of [['mail', 'gmail'], ['calendar', 'calendar'], ['drive', 'drive'], ['texts', 'imessage'], ['zoom', 'zoom'], ['orders', 'custom_api']]) { f.source(name, kind, good); f.run(name, good); }
  f.bank('item-juniper', 'Juniper Bank', '2026-12-22T18:53:45.000Z');
  f.account('juniper-checking', 'Checking', '1234', 'Juniper Bank', 'item-juniper');
  f.rowsIn('juniper-checking', range(1, 12), { item: 'item-juniper' });
  const text = await status(f, 'is anything missing');
  assert.equal(text.split('\n')[1], 'Everything is up to date. Nothing needs you.');
  assert.equal(text.match(/^- .*last good (?:load|check) today at \d+:\d\d AM\./gim).length, 7);
  assert.equal(text.match(/^- .* is up to date\. Last good load /gm).length, 6, 'each source in the words of the table');
  assert.match(await status(f, 'is my calendar up to date'), /^Everything here is up to date\. Nothing needs you for your calendar\.$/m);
  assert.match(await status(f, 'is my brain up to date'), /Your Brain program is version 9\.9\.9\. To check for a newer one, say "Update my Brain" on your computer\.$/);
  // The same Brain with one empty stretch is not "up to date".
  f.raw("DELETE FROM fin_transactions WHERE posted_on BETWEEN '2026-02-01' AND '2026-10-31'");
  const holes = await status(f, 'is everything up to date');
  assert.doesNotMatch(holes, /Everything is up to date/);
  assert.match(holes, /^Not everything is in yet: 1 bank account has months with no rows in 2026\.$/m);
  assert.match(holes, /Checking ending 1234 \(February to October\)/);
});

test('an empty Brain says that nothing is connected', async t => {
  const f = await emptyBrain(t);
  assert.equal((await status(f, 'is anything missing')).split('\n')[1], 'Nothing is connected to your Brain yet.');
  assert.match(await status(f, 'when did my bank last update'), /^Not connected to your Brain yet: bank\.$/m);
});

test('a first load, a failed one, a late one and a stopped one each say what they are', async t => {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-21T16:38:00.000Z', { status: 'error', stale: 'NETWORK_FAILED' }); f.run('mail', good, { error: 'NETWORK_FAILED' });
  f.source('calendar', 'calendar', '2026-12-20T10:00:00.000Z'); f.run('calendar', '2026-12-20T10:00:00.000Z');
  f.source('drive', 'drive', '2026-12-01T10:00:00.000Z'); f.run('drive', '2026-12-01T10:00:00.000Z');
  f.source('texts', 'imessage', '2026-12-02T10:00:00.000Z'); f.run('texts', '2026-12-02T10:00:00.000Z');
  f.source('zoom', 'zoom', '2026-12-21T10:00:00.000Z', { status: 'error', stale: 'RATE_LIMITED' }); f.run('zoom', '2026-12-22T10:00:00.000Z', { error: 'RATE_LIMITED' });
  f.source('outlook', 'microsoft', '2026-12-20T10:00:00.000Z', { status: 'error', stale: 'AUTH_EXPIRED' }); f.run('outlook', '2026-12-22T10:00:00.000Z', { error: 'AUTH_EXPIRED' });
  f.source('dropbox', 'dropbox', null, { status: 'indexing', stale: 'DROPBOX_CHECKPOINT_PENDING', created: '2026-12-22T15:00:00.000Z' });
  const text = await status(f, 'is anything stuck');
  assert.match(text, /^2 things need you\. Start with this one: sign in to Microsoft again\. Open Access \(https:\/\/brain\.invalid\/app\?view=access&provider=microsoft\)\. After that: Google Drive and iMessage stopped loading\. If the computer that loads your Brain was off, turn it on\. If it was on, say "Help with my Brain"\.$/m, 'two stopped sources are one thing to do');
  assert.match(text, /^- Gmail: the last try did not finish\. What came in after yesterday at 9:38 AM may not be here yet\. It tries again by itself\.$/m);
  assert.match(text, /^- Google Calendar is behind\. Nothing that came in after Sunday, December 20 at 3:00 AM \(2 days ago\) is here\.$/m);
  assert.match(text, /^- Google Drive stopped loading\. Nothing that came in after Tuesday, December 1 at 3:00 AM \(21 days ago\) is here\.$/m);
  assert.match(text, /^- Zoom is waiting, because its service asked for a pause\. What came in after yesterday at 3:00 AM may not be here yet\. It goes on by itself\.$/m);
  assert.match(text, /^- Dropbox is still loading for the first time\.$/m);
  assert.match(text, /^Not connected to your Brain yet: bank and business data\.$/m);
});

test('a part that cannot be checked is named, and nothing then reads as up to date', async t => {
  const f = await brain(t);
  f.control.failOn = /bank_feed_items/;
  const text = await status(f, 'is everything up to date');
  assert.match(text, /^I could not check your bank accounts just now\. What is saved is still there\. Please ask again in a few minutes\.$/m);
  assert.match(text, /^- Gmail is up to date\. Last good load today at 9:38 AM\./m, 'the rest is still told');
  assert.doesNotMatch(text, /Everything is up to date|Nothing needs you/);
  f.control.failOn = /attachment\.filename/;
  assert.match(await status(f, 'which attachments could you not read'), /^I could not check which email attachments could not be read just now\./m);
  f.control.failOn = null;
});

test('a half-done update and a full storage hold back every load, so they come first', async t => {
  const f = await brain(t), prepare = f.env.DB.prepare.bind(f.env.DB);
  let used = 8_700_000_000;
  f.env.DB.prepare = sql => sql === 'SELECT 1' ? { all: async () => ({ results: [{ 1: 1 }], meta: { size_after: used } }) } : prepare(sql);
  const roomy = await status(f, 'is anything stuck');
  assert.equal(roomy.split('\n')[1], SIGN_IN, 'still room: said at the end, not as a thing to do');
  assert.match(roomy, /\nThe storage of your Brain is 87% full\.$/);
  used = 9_400_000_000;
  assert.match(await status(f, 'is anything stuck'), /^2 things need you\. Start with this one: sign in to Saguaro.* After that: the storage of your Brain is 94% full, so photos, older history and new sources wait\. To make room, say "Help with my Brain"\.$/m);
  used = 10_000_000_000;
  assert.match(await status(f, 'when did my bank last update'), /^2 things need you\. Start with this one: the storage of your Brain is full, so new data cannot be saved\. Nothing is lost\. To make room, say "Help with my Brain"\. After that: sign in to Saguaro/m);
  f.env.DB.prepare = prepare;
  f.raw("UPDATE sources SET last_ingest_at='2026-12-01T10:00:00.000Z',last_complete_sweep_at='2026-12-01T10:00:00.000Z' WHERE name='calendar'");
  f.env.VECTOR_DRAIN_MODE = 'paused-for-upgrade';
  const paused = await status(f, 'is anything stuck');
  assert.match(paused, /^2 things need you\. Start with this one: an update of your Brain has started and is not finished, so new data waits\. If it is not running on your computer now, say "Update my Brain" there\. After that: sign in to Saguaro/m);
  assert.match(paused, /^Not everything is in yet: .*Google Calendar stopped loading/m);
  assert.doesNotMatch(paused, /was off, turn it on|Everything (?:here )?is up to date|storage/, 'the update explains why the loads stopped');
  assert.doesNotMatch(paused.split('\n').slice(0, 3).join('\n'), /up to date/, 'a source that loaded this morning is up to date, the Brain is not');
});

test('times follow the owner: another zone moves the clock and the day, no zone gives no clock at all', async t => {
  const f = await brain(t);
  const tokyo = await status(f, 'when did my email last update', { [ZONE_HEADER]: 'Asia/Tokyo' });
  assert.match(tokyo, /^As of Wednesday, December 23 at 4:05 AM \(Japan Standard Time\):$/m);
  assert.match(tokyo, /Gmail is up to date\. Last good load today at 1:38 AM\./);
  delete f.env.BRAIN_TIMEZONE;
  for (const zone of ['UTC', 'Etc/GMT', 'nonsense', undefined]) {
    const text = await status(f, 'when did my email last update', zone ? { [ZONE_HEADER]: zone } : {});
    assert.match(text, /^Right now:$/m);
    assert.match(text, /Gmail is up to date\. Last good load about 2 hours ago\./, 'never another zone\'s clock');
  }
});

test('early in January the whole check looks back at the year that just ended', async t => {
  const f = await brain(t);
  t.mock.method(Date, 'now', () => Date.parse('2027-01-03T19:05:00Z'));
  assert.match(await status(f, 'is anything missing'), /Savings ending 5678 \(March to May and July to October\)/);
});

test('the real D1 engine gives the same answer as the test database', async t => {
  const f = await brain(t);
  f.source('box', 'dropbox', '2026-12-22T14:55:00.000Z');
  f.document('box', 'gap-1', { title: 'Dropbox file not read: Clip.mov', meta: { dropbox_coverage_gap: 'unsupported_file_type' } });
  const wanted = {};
  for (const q of ['is anything stuck', 'which bank accounts have months with no rows', 'which files could you not read', 'how many files do i have', 'when did juniper last update']) wanted[q] = await status(f, q);
  assert.match(wanted['which files could you not read'], /"Clip\.mov"/);
  const run = nativeD1Fixture(t, f.sqlite, `
    import assert from 'node:assert/strict';
    import { ownerStatusAnswer } from './worker/src/lib/owner-status-answer.js';
    export default { async test(_, env) {
      await seedDatabase(env);
      for (const [q, text] of Object.entries(${JSON.stringify(wanted)})) {
        const { answer } = await ownerStatusAnswer(env, q, ${NOW}, { origin: 'https://brain.invalid', timeZone: '${ZONE}' });
        assert.equal(answer, text, q);
      }
    } };`, { STORAGE: 'd1', BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production' });
  assert.equal(run.status, 0, run.output);
});

test('a live account without a connection rules out an all-current answer even with rows every month', async t => {
  const f = await emptyBrain(t);
  f.account('unlinked','Checking','4321','Fixture Bank',null);
  f.rowsIn('unlinked',range(1,12));
  f.raw("UPDATE fin_accounts SET feed_mode='live' WHERE account_slug='unlinked'");
  const text = await status(f,'is my bank up to date');
  assert.match(text,/Not connected to a bank now: .*4321/);
  assert.doesNotMatch(text,/Everything here is up to date/);
  assert.match(text,/1 bank account is not connected to a bank now/);
});

/** Outlook as the Brain itself loads it: once a day, with no schedule of its own in the source row. */
const cloudOutlook = (f, name, good, { attempt = '2026-12-22T14:05:00.000Z', ...more } = {}) => {
  f.source(name, 'microsoft', good, { every: null, ...more });
  f.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode,last_attempt_at)
    VALUES (?,'microsoft','{}','fixture','fixture','{}','cloud',?)`, name, Date.parse(attempt));
};

test('Outlook and Zoom that the Brain loads itself are never called something that does not load by itself', async t => {
  const f = await emptyBrain(t);
  cloudOutlook(f, 'outlook', '2026-12-22T14:05:00.000Z');
  cloudOutlook(f, 'outlook-calendar', null, { status: 'pending', stale: 'OUTLOOK_CALENDAR_REFRESH_PENDING', created: '2026-12-16T15:00:00.000Z' });
  Object.assign(f.env, { ZOOM_ACCOUNT_ID: 'a', ZOOM_CLIENT_ID: 'b', ZOOM_CLIENT_SECRET: 'c', ZOOM_WEBHOOK_SECRET_TOKEN: 'd' });
  f.raw("UPDATE zoom_reconciliation SET status='idle',completed_at_ms=?,next_page_token=NULL WHERE id=1", NOW - 600_000);
  f.source('zoom', 'zoom', '2026-12-10T19:05:00.000Z', { every: null });
  f.source('notes', 'granola', '2026-12-22T14:05:00.000Z', { every: null });
  const text = await status(f, 'is anything stuck');
  assert.match(text, /^- Outlook is up to date\. Last good load today at 7:05 AM\.$/m);
  assert.match(text, /^- Outlook calendar is still loading for the first time\.$/m, 'a long first load is not a stopped one');
  assert.match(text, /^- Zoom is up to date\. Last accepted records Thursday, December 10 at 12:05 PM \(12 days ago\)\.$/m, 'two weeks without a call are normal');
  assert.match(text, /^- Granola does not load by itself\. Nothing that came in after today at 7:05 AM is here\.$/m, 'this one really does not');
  assert.match(text, /^Nothing needs you\.$/m);
});

test('Outlook that the Brain no longer loads is stopped, and no computer is blamed for it', async t => {
  const f = await emptyBrain(t);
  cloudOutlook(f, 'outlook', '2026-12-13T19:05:00.000Z', { attempt: '2026-12-13T19:05:00.000Z' });
  const alone = await status(f, 'is anything stuck');
  assert.match(alone, /^One thing needs you: Outlook stopped loading; say "Help with my Brain"\.$/m);
  assert.match(alone, /^- Outlook stopped loading\. Nothing that came in after Sunday, December 13 at 12:05 PM \(9 days ago\) is here\.$/m);
  f.source('calendar', 'calendar', '2026-12-13T19:05:00.000Z');
  assert.match(await status(f, 'is anything stuck'), /^2 things need you\. Start with this one: Google Calendar stopped loading\. If the computer that loads your Brain was off, turn it on\. If it was on, say "Help with my Brain"\. After that: Outlook stopped loading; say "Help with my Brain"\.$/m);
});

test('a mailbox that loaded today was not last checked weeks ago', async t => {
  const f = await emptyBrain(t);
  f.source('gmail', 'gmail', '2026-12-22T16:05:00.000Z');
  f.run('gmail', '2026-12-05T16:27:00.000Z');
  f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,docs_added) VALUES ('today','gmail','daily',?,?,0,1,40)`,
    Date.parse('2026-12-22T16:00:00Z'), Date.parse('2026-12-22T16:05:00Z'));
  f.source('whatsapp', 'whatsapp', '2026-12-22T15:05:00.000Z');
  f.source('dropbox', 'dropbox', null, { status: 'pending' });
  const text = await status(f, 'is anything stuck');
  assert.match(text, /^- Gmail is up to date\. Last good load today at 9:05 AM\..*\nLast checked today at 9:05 AM\./m);
  assert.match(text, /^- WhatsApp is up to date\. Last good load today at 8:05 AM\.\nLast checked today at 8:05 AM\./m);
  assert.match(text, /^- Dropbox has nothing loaded yet\..*\nLast check unknown\./m, 'unknown is said only when it is unknown');
  assert.doesNotMatch(text, /December 5/);
});
