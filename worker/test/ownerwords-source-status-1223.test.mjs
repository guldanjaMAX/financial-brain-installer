// OWNERWORDS-1223: the lines an owner reads on Home, on Connections and in the daily message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOwnerSourceStatus, ownerSourceStatus, ownerStatusSummary } from '../src/lib/owner-source-status.js';
import { localSignInPage } from '../src/lib/provider-signin-page.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const status = (source) => ownerSourceStatus({ expected_every_days: 1, ...source }, { now: NOW, scheduled: source.scheduled ?? true });
const fresh = { kind: 'drive', state: 'ok', source_status: 'ready', documents: 12, days_since_ingest: 0, checked_at: '2026-12-01T06:00:00Z' };

test('a source that needs the owner is counted as waiting for the owner, not for a check', () => {
  const rows = [status(fresh), status({ kind: 'gmail', state: 'broken', repair_action: 'reconnect_google' })];
  assert.equal(rows[1].tier, 'needs_you');
  const summary = ownerStatusSummary(rows);
  assert.doesNotMatch(summary, /waiting for a check/, 'no check is coming; only the owner can fix this');
  assert.match(summary, /1 is waiting for you/);
});

test('each kind of review says what happened and what to do', () => {
  const removals = status({ kind: 'drive', status: 'waiting_for_owner', reason_code: 'removal_review' }).sentence;
  const emails = status({ kind: 'gmail', gmail_review_count: 3 }).sentence;
  const unlisted = status({ kind: 'local', state: 'unregistered' }).sentence;
  const books = status({ kind: 'quickbooks', state: 'broken', issue_code: 'SAFETY_REVIEW_REQUIRED' }).sentence;
  for (const sentence of [removals, emails, unlisted, books]) {
    assert.doesNotMatch(sentence, /connection request/, 'there is no such thing on any page');
    assert.match(sentence, /Say "Help with my Brain" in Claude\./);
  }
  assert.match(removals, /waiting for your decision\. They stay in your Brain until then/);
  assert.match(emails, /3 emails could not be read/);
  assert.match(books, /Updates are paused until something is checked/);
  assert.doesNotMatch(books, /items|decision/, 'nothing is waiting to be removed here');
  assert.equal(new Set([removals, emails, unlisted, books]).size, 4);
});

test('Google: the line names the page and the button that are really there', () => {
  for (const refresh_mode of ['cloud', undefined]) {
    const row = status({ kind: 'gmail', state: 'broken', repair_action: 'reconnect_google', refresh_mode });
    assert.match(row.sentence, /Open Connections in your Brain and choose Reconnect\./);
  }
  // Where the sign-in lives on the owner's computer, that button opens a page with the next step.
  assert.match(localSignInPage('google'), /Reconnect Google to my Brain\./);
});

test('no line sends an owner to an installer they may not have', () => {
  const cases = [
    { kind: 'drive', issue_code: 'REMOTE_PERMISSION_DENIED' }, { kind: 'zoom', last_failure: { error_class: 'auth' } },
    { kind: 'gmail', issue_code: 'SOURCE_PROGRESS_STALLED' }, { ...fresh, state: 'stale', checked_at: null, days_since_ingest: 40 },
    { ...fresh, source_status: 'ready_with_warnings' }, { ...fresh, state: 'unknown' }, { kind: 'drive', drive_partial_failed_count: 60 },
  ];
  for (const source of cases) {
    const row = status(source);
    assert.equal(row.tier, 'needs_you', JSON.stringify(source));
    assert.doesNotMatch(row.sentence, /installer/, row.sentence);
    assert.match(row.sentence, /Say "Help with my Brain" in Claude\./, row.sentence);
  }
});

test('the half-hour notice expires while the unread attachment warning remains in inventory', () => {
  const at = new Date(NOW).toISOString();
  const row = { kind: 'gmail', receipt: {
    status: 'ready', gmail_newest_checked_at: at,
    gmail_set_aside_count: 9, gmail_set_aside_reasons: { unsupported_attachment: 9 },
    latest_run: { continuation: 'catching_up', finished_at: at },
  } };
  const read = ms => inventoryOwnerSourceStatus(row, { now: NOW + ms, scheduled: true });
  const current = read(30 * 60_000 - 1);
  const expired = read(30 * 60_000);
  assert.match(current.sentence, /^Newest mail is current\. Older mail is still being checked\./);
  assert.doesNotMatch(expired.sentence, /Newest mail is current/);
  for (const line of [current, expired]) {
    assert.equal(line.tier, 'catching_up');
    assert.match(line.sentence, /Some email attachments could not be read\./);
    assert.doesNotMatch(line.sentence, /9 (?:unsupported|email)/);
  }
});
