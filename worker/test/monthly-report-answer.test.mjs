import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdAsk } from '../../brain.mjs';
import { csvReport, fullPack, monthlyInput, openPackDatabase, reportRows } from '../../test/fixtures/monthly-pack.mjs';
import { prepareMonthlyPack } from '../../operations/monthly-pack.mjs';
import { REPORT_PACK_ROUTE } from '../src/lib/monthly-report-pack.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { readMonthlyPack } from '../src/lib/monthly-report-store.js';
import { reconcileMonthlyPack } from '../src/lib/monthly-report-reconcile.js';
import { seedOwnedEntity } from './product-contract-fixture.mjs';

const question = 'What was net income for synthetic-a in 2026-11 on an accrual basis from QuickBooks Desktop reports?';
const fixtureTime = '2026-12-05T12:00:00.000Z';

async function setup(t) {
  t.mock.method(Date, 'now', () => Date.parse(fixtureTime));
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = await openPackDatabase();
  t.after(f.close);
  return f;
}

async function save(f, input) {
  const prepared = await prepareMonthlyPack(input, { now: fixtureTime });
  const response = await f.post(REPORT_PACK_ROUTE, prepared, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  return response.json();
}

async function ask(f, q = question) {
  const response = await f.post('/api/rag/think', { q }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  return response.json();
}

function fiveParts(body) {
  for (const label of ['Records and period', 'Missing or duplicate evidence', 'Assumptions and estimates', 'How to check']) {
    assert.ok(body.answer.includes(label), label);
  }
  assert.equal(body.answer.trim().split('\n').length, 5);
  assert.doesNotMatch(JSON.stringify(body), /confidence|\b(?:High|Medium|Low) \(\d+%\)|"percent"/iu);
}

test('the owner answer picks the selected company report over a stale table and another company', async t => {
  const f = await setup(t);
  await save(f, fullPack());
  const assessment = reconcileMonthlyPack(await readMonthlyPack(f.env, monthlyInput()), { now: Date.parse(fixtureTime) });
  assert.equal(assessment.assessment.percent, 100);
  let modelCalls = 0;
  f.env.AI.run = async () => { modelCalls++; return { response: 'The fabricated total is USD 999.99. Confidence: High (100%).' }; };
  await save(f, monthlyInput({ id: 'synthetic-b', source: 'reports_b', name: 'Synthetic Branch B', amount: '888.88' }));
  seedOwnedEntity(f, 'synthetic-a', 'Synthetic Branch A');
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,mask,currency,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('stale-bank','synthetic-a','Synthetic Bank','checking','asset','0123','USD','manual','owner_stated','confirmed',?)`, fixtureTime);
  f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,provenance,basis_state,recorded_at)
    VALUES ('stale-row','stale-bank','2026-11-15',99999,'inflow','USD','owner_stated','confirmed',?)`, fixtureTime);
  assert.equal(f.first("SELECT count(*) AS n FROM qbd_monthly_report_revisions WHERE company_id='synthetic-b'").n, 1);
  f.seen.sql.length = 0;
  f.seen.binds.length = 0;
  const answer = await ask(f);
  assert.match(answer.answer, /^Net income was USD 25\.00.*\[1\]/u);
  assert.doesNotMatch(answer.answer, /888\.88|999\.99|Branch B/u);
  assert.equal(answer.citations[0].location.cell, 'B15');
  assert.match(answer.citations[0].href, /^https:\/\/brain\.invalid\/api\/owner\/monthly-report\//u);
  assert.ok(f.seen.sql.some((sql, index) => /qbd_monthly_report_current/u.test(sql) && f.seen.binds[index].includes('synthetic-a')));
  assert.ok(!f.seen.sql.some(sql => /FROM fin_transactions/u.test(sql)));
  assert.equal(modelCalls, 0);
  assert.deepEqual(answer.citations[1].location, { page: 1, line: 15 });
  assert.match(answer.answer, /1 duplicate copy was checked/u);
  fiveParts(answer);
});

test('a missing report still reaches the selected lookup and returns all answer parts without zero', async t => {
  const f = await setup(t);
  await save(f, monthlyInput({ id: 'synthetic-b', source: 'reports_b', name: 'Synthetic Branch B', amount: '88.15' }));
  const answer = await ask(f);
  assert.match(answer.answer, /^No amount is established/u);
  assert.doesNotMatch(answer.answer, /0\.00|88\.15|on hold/iu);
  assert.ok(f.seen.sql.some(sql => /qbd_monthly_report_current/u.test(sql)));
  assert.deepEqual(answer.citations, []);
  fiveParts(answer);
});

test('a correction replaces the selected result and both revision citations still open', async t => {
  const f = await setup(t);
  const original = fullPack();
  await save(f, original);
  const before = await ask(f);
  await save(f, fullPack({ amount: '26.00', revision: 2, exportedAt: '2026-12-03T15:00:00.000Z' }));
  const after = await ask(f);
  assert.match(after.answer, /^Net income was USD 26\.00/u);
  assert.notEqual(after.citations[0].href, before.citations[0].href);
  const fetchPage = (href, headers) => f.worker.fetch(new Request(href, { headers }), f.env, {});
  const session = await f.ownerHeaders();
  assert.equal((await fetchPage(before.citations[0].href)).status, 401);
  for (const [citation, expected] of [[before.citations[0], '25.00'], [after.citations[0], '26.00']]) {
    const page = await fetchPage(citation.href, session);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('Cache-Control'), /no-store/u);
    const html = await page.text();
    assert.ok(html.includes(`Net Income · ${expected}`));
    assert.match(html, /cell B15/u);
    assert.doesNotMatch(html, /confidence|(?:High|Medium|Low) \(\d+%\)/iu);
  }
  const pdf = await fetchPage(`${before.citations[1].href}?download=1`, session);
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get('Content-Disposition'), /attachment/u);
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), original.files[1].bytes);
  const owner = await f.post('/api/rag/think', { q: question }, session);
  assert.equal(owner.status, 200);
  assert.match((await owner.json()).answer, /^Net income was USD 26\.00/u);
});

test('review conflicts, stale review and cash basis never receive the top internal result', async t => {
  const f = await setup(t);
  const conflict = fullPack();
  conflict.reviewed.netIncomeMinor = '99999';
  await save(f, conflict);
  let saved = await readMonthlyPack(f.env, conflict);
  let checked = reconcileMonthlyPack(saved, { now: Date.parse(fixtureTime) });
  assert.equal(checked.selected, null);
  assert.ok(checked.assessment.percent < 90);
  const unsafe = await ask(f);
  assert.match(unsafe.answer, /reviewer’s expected amount differ/u);
  assert.doesNotMatch(unsafe.answer, /25\.00|999\.99/u);
  fiveParts(unsafe);

  const basisGap = await ask(f, question.replace('an accrual', 'a cash'));
  assert.match(basisGap.answer, /^No amount is established/u);
  fiveParts(basisGap);
  const cash = fullPack({ basis: 'cash' });
  cash.reviewed.at = '2026-12-01T12:00:00.000Z';
  await save(f, cash);
  saved = await readMonthlyPack(f.env, cash);
  checked = reconcileMonthlyPack(saved, { now: Date.parse(fixtureTime) });
  assert.ok(checked.assessment.percent < 90);
  assert.deepEqual(checked.findings.map(row => row.code), ['review_stale', 'ar_aging_not_comparable', 'ap_aging_not_comparable']);
  const provisional = await ask(f, question.replace('an accrual', 'a cash'));
  assert.match(provisional.answer, /^The saved monthly profit and loss shows USD 25\.00/u);
  fiveParts(provisional);

  const unsupported = await ask(f, 'How much cash is in the bank today from QuickBooks Desktop reports?');
  assert.match(unsupported.answer, /A current balance requires a fresh balance observation/u);
  fiveParts(unsupported);
});

test('equal trial debits and credits cannot certify the wrong accounts or an aging discrepancy', async t => {
  const f = await setup(t);
  const input = fullPack();
  const wrongTrial = reportRows(input, { title: 'Trial Balance', start: null, columns: ['Label', 'Debit', 'Credit'], rows: [
    ['Asset: Bank', '201.00', '0.00'], ['Asset: Accounts Receivable', '50.00', '0.00'],
    ['Liability: Accounts Payable', '0.00', '51.00'], ['Equity: Opening Equity', '0.00', '175.00'],
    ['Income: Sales', '0.00', '100.00'], ['Expense: Rent', '75.00', '0.00'], ['Total', '326.00', '326.00'],
  ] });
  const wrongAging = reportRows(input, { title: 'A/P Aging Summary', start: null,
    rows: [['Vendor: Synthetic Vendor', '51.00'], ['Total A/P', '51.00']] });
  input.files = input.files.filter(file => !['trial_balance', 'ap_aging'].includes(file.kind));
  input.files.push(csvReport(wrongTrial, 'trial_balance', 'Trial.csv'), csvReport(wrongAging, 'ap_aging', 'AP.csv'));
  await save(f, input);
  const checked = reconcileMonthlyPack(await readMonthlyPack(f.env, input), { now: Date.parse(fixtureTime) });
  assert.deepEqual(checked.findings.map(row => row.code), ['trial_account_mismatch', 'reviewed_trial_mismatch', 'ap_aging_control_mismatch']);
  assert.ok(checked.assessment.percent < 90);
  const answer = await ask(f);
  assert.match(answer.answer, /balance sheet control account/u);
  assert.match(answer.answer, /^The saved monthly profit and loss shows USD 25\.00/u);
  fiveParts(answer);
});

test('the real CLI answer serializer preserves the five parts and cites an owner link', async t => {
  const f = await setup(t);
  await save(f, fullPack());
  const root = await mkdtemp(join(tmpdir(), 'synthetic-report-answer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = join(root, 'manifest.json');
  await writeFile(manifest, JSON.stringify({ brain: { domain: 'brain.invalid' } }));
  const messages = [];
  t.mock.method(console, 'log', value => messages.push(value));
  const body = await cmdAsk(manifest, { ask: async () => question, adminKey: f.env.ADMIN_KEY,
    http: (url, init) => f.worker.fetch(new Request(url, init), f.env, {}) });
  fiveParts(body);
  assert.match(messages.join('\n'), /\[1\] Profit and Loss https:\/\/brain\.invalid\/api\/owner\/monthly-report\//u);
  assert.doesNotMatch(messages.join('\n'), /confidence|\d+%/iu);
});

test('same-company scope ambiguity and read-only proxy access retain an answer without a figure', async t => {
  const f = await setup(t);
  await save(f, fullPack());
  const proxy = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': 'fixture-proxy' });
  assert.equal(proxy.status, 401, 'a random key does not grant access');
  f.env.RAG_PROXY_KEY = 'fixture-proxy';
  f.seen.sql.length = 0;
  const limited = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': 'fixture-proxy' });
  assert.equal(limited.status, 200);
  const limitedAnswer = await limited.json();
  fiveParts(limitedAnswer);
  assert.match(limitedAnswer.answer, /^No amount is established/u);
  assert.ok(!f.seen.sql.some(sql => /qbd_monthly_report_current/u.test(sql)));
  await save(f, monthlyInput({ scale: 'thousands', amount: '2.50' }));
  const ambiguous = await ask(f);
  assert.match(ambiguous.answer, /More than one saved currency or unit scope matches/u);
  assert.match(ambiguous.answer, /^No amount is established/u);
  assert.deepEqual(ambiguous.citations, []);
  fiveParts(ambiguous);
});

test('the MCP ask serializer keeps the report answer and its precise citation', async t => {
  const f = await setup(t);
  await save(f, fullPack());
  const url = new URL('https://brain.invalid/mcp');
  let calls = 0;
  const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { question } },
  }) }), url, {
    think: async ({ q }) => { calls++; return ask(f, q); },
    search: () => assert.fail('document search used for the report answer'),
  });
  const { result } = await response.json();
  assert.equal(calls, 1);
  assert.match(result.content[0].text, /^Net income was USD 25\.00/u);
  assert.match(result.content[0].text, /https:\/\/brain\.invalid\/api\/owner\/monthly-report\//u);
  assert.doesNotMatch(JSON.stringify(result), /confidence|"percent"/iu);
});
