// OWNERWORDS-1223: a sentence that sends the owner somewhere must name a page or button that is there.
// Today's owner view has the tabs Home, Connections and Settings. A tab called Access exists only in Classic view.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { connectPageHtml, bankFeedOwnerErrorMessage, handleBankFeed, safeFeedError } from '../src/lib/bank-feed.js';
import { refreshDailyBankFeed } from '../../operations/bank-feed-daily.mjs';
import { dailySourceAttention } from '../../operations/daily-refresh-observation.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';

const production = { provider: 'plaid', environment: 'production', linkGlobal: 'Plaid', apiBase: 'https://production.plaid.com',
  linkSdkUrl: 'https://cdn.plaid.com/link/v2/stable/link-initialize.js' };
const bankPage = connectPageHtml(production, { ownerEntityCount: 0 }).html;
const startButton = bankPage.match(/<button id="start"[^>]*>([^<]+)<\/button>/)[1];
const b64u = (bytes) => bytes.toString('base64url');

async function approvalPage() {
  const f = await createProductFixture();
  try {
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const app = await (await f.post('/oauth/register', { client_name: 'Claude', redirect_uris: [redirect] })).json();
    const query = new URLSearchParams({ client_id: app.client_id, redirect_uri: redirect, response_type: 'code', state: 'x',
      code_challenge: b64u(createHash('sha256').update(b64u(randomBytes(48))).digest()), code_challenge_method: 'S256' });
    const response = await f.worker.fetch(new Request('https://brain.invalid/oauth/authorize?' + query), f.env, { waitUntil() {}, passThroughOnException() {} });
    assert.equal(response.status, 200);
    return await response.text();
  } finally { f.close(); }
}

async function dailyBank(status, sync = { ok: false }, health = 'ok') {
  const { message } = await refreshDailyBankFeed({ base: 'https://brain.invalid', now: () => Date.UTC(2026, 11, 1), adminKey: 'fixture',
    request: async (url) => url.endsWith('/health') ? { ok: true, json: async () => ({ status: health }) }
      : url.endsWith('/status') ? status ? { ok: true, json: async () => status } : { ok: false } : sync });
  return message;
}

test('the pages these sentences name are really in the owner view', { skip: !existsSync(new URL('../../frontend/src/components/OwnerScreens.tsx', import.meta.url)) }, () => {
  const screens = readFileSync(new URL('../../frontend/src/components/OwnerScreens.tsx', import.meta.url), 'utf8');
  const search = readFileSync(new URL('../../frontend/src/components/OwnerSearch.tsx', import.meta.url), 'utf8');
  for (const title of ['title="Sign-in & Claude"', 'title="More"', '["banks", "Banks"']) assert.ok(screens.includes(title), title);
  assert.ok(search.includes('["Connections", "connections"'));
});

test('names: how to disconnect a bank or an app leads to a page the owner has', async () => {
  assert.doesNotMatch(bankPage, /Access &gt; Banks/);
  assert.match(bankPage, /go to Settings &gt; More &gt; Banks\./);
  const approval = await approvalPage();
  assert.doesNotMatch(approval, /Access [›>] Connected AI/);
  assert.match(approval, /Disconnect any time in Settings › Sign-in &amp; Claude\./);
  assert.match(approval, /Check Settings › Sign-in & Claude before trying again\./);
});

test('names: the daily bank messages lead to Connections and use no inside words', async () => {
  const lines = [
    await dailyBank({ configured: false, connections: [] }, { ok: true, json: async () => ({ ran: 0, items: [] }) }),
    await dailyBank({ configured: true, connections: [] }), await dailyBank(null),
    await dailyBank({ configured: true, connections: [] }, { ok: false }, 'degraded'),
    dailySourceAttention({ source: 'Bank activity', issue_code: 'BANK_SYNC_NEEDS_ATTENTION' }),
  ];
  for (const line of lines) {
    assert.doesNotMatch(line, /Access > Banks|Worker|bank feed/, line);
    assert.match(line, /Open Connections in your Brain|Say "Help with my Brain" in Claude/, line);
  }
  const updating = await dailyBank({ configured: true, connections: [] }, undefined, 'paused-for-upgrade');
  assert.equal(updating, 'Your Brain is being updated. Your banks are checked after that.');
});

test('bank page: no setting name is shown to an owner with a real bank', () => {
  assert.doesNotMatch(bankPage, /Environment:/);
  const practice = connectPageHtml({ ...production, environment: 'sandbox' }, { ownerEntityCount: 0 }).html;
  assert.match(practice, /Test mode: practice banks, no real money\./);
});

// The page's own function, run as shipped to the owner's browser.
const rowLine = (bank) => {
  const from = bankPage.indexOf('function bankRowOutcome('), to = bankPage.indexOf('\nlet stepConnections', from);
  assert.ok(from > 0 && to > from, 'the page function was found');
  return vm.runInNewContext('(' + bankPage.slice(from, to) + ')', { Date, Number })(bank, Date.parse('2026-12-01T12:00:00Z')).line;
};

test('bank page: a bank that stopped is not told to press Check again for an update', () => {
  // Check again only reads the saved status. It never asks the bank for records.
  const failing = rowLine({ status: 'connected', connected_at: '2026-10-01T00:00:00Z', revocation: { state: 'none' },
    health: { state: 'error', last_error_code: 'BANK_SYNC_FAILED', last_successful_sync_at: '2026-11-25T00:00:00Z' } });
  assert.doesNotMatch(failing, /Check again/);
  assert.equal(failing, 'Newer records are not in yet. Please get help so we can look.');
  // Nobody tries a disconnected bank again.
  for (const [bank, line] of [[{ status: 'removed' }, 'No new records come in. Nothing for you to do.'],
    [{ status: 'removed', revocation: { state: 'retryable' } }, 'We asked for access to end and wait for the answer. Nothing for you to do.']]) {
    assert.equal(rowLine({ connected_at: '2026-10-01T00:00:00Z', health: {}, ...bank }), line);
  }
});

test('bank page: no "start again" sentence names a button that is not on the page', () => {
  assert.equal(startButton, 'Connect my bank');
  assert.match(bankPage, /textContent = "Repair connection"/, 'the same page can show the other button');
  for (const body of [{ code: 'plaid_link_handoff_rejected' }, { code: 'LINK_SESSION_STALE' },
    { reason: 'redirect_uri_not_allowed', redirect_uri: 'https://brain.invalid/app/connect/bank' }]) {
    const line = bankFeedOwnerErrorMessage(body, 409);
    assert.doesNotMatch(line, /Connect a bank/, line);
    assert.match(line, /start again\.|Start the bank sign-in again on this page\./, line);
  }
  assert.doesNotMatch(bankPage, /The connection was not completed\.|connection library is not available/);
  assert.match(bankPage, /The bank sign-in was not finished\. Nothing changed\. Choose " \+ el\("start"\)\.textContent/);
});

test('bank page: no sentence sends an owner to a technician they may not have', () => {
  const lines = [bankFeedOwnerErrorMessage({ code: 'PLAID_EXCHANGE_OUTCOME_UNKNOWN', outcome_unknown: true, retry_safe: false }, 503),
    bankFeedOwnerErrorMessage({ code: 'bank_account_reassignment_requires_review' }, 409)];
  for (const line of lines) {
    assert.doesNotMatch(line, /technician|installer/, line);
    assert.match(line, /Say "Help with my Brain" in Claude\./, line);
  }
});

test('bank page: wrong keys give one next step and no terminal command', () => {
  const line = bankFeedOwnerErrorMessage({ code: 'INVALID_API_KEYS', environment: 'production' }, 502);
  assert.doesNotMatch(line, /terminal|brain connect|manifest|--replace-keys/, line);
  assert.match(line, /Say "Help with my Brain" in Claude/);
  assert.match(safeFeedError({ code: 'INVALID_API_KEYS' }), /--replace-keys/, 'the technician route keeps its command');
});

test('bank page: when it cannot open, nobody is said to be checking', async () => {
  const f = await createProductFixture({ env: { BANK_FEED_CLIENT_ID: 'fixture', BANK_FEED_SECRET: 'fixture', BANK_FEED_API_BASE: 'http://bank.invalid', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  try {
    const { Cookie } = await f.ownerHeaders();
    const url = new URL('https://brain.invalid/app/connect/bank');
    const text = await (await handleBankFeed(f.env, new Request(url, { headers: { Cookie } }), url, url.pathname, {})).text();
    assert.match(text, /could not be opened/, 'the failure page was reached: ' + text.slice(0, 200));
    assert.doesNotMatch(text, /installer/);
    assert.match(text, /Say "Help with my Brain" in Claude\./);
  } finally { f.close(); }
  const source = readFileSync(new URL('../src/lib/bank-feed.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /your installer will check/, 'no message is sent to anyone');
});
