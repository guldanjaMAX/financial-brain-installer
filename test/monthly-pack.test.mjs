import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as XLSX from '@e965/xlsx';
import { cmdIngest } from '../brain.mjs';
import { prepareMonthlyPack } from '../operations/monthly-pack.mjs';
import { csvReport, openPackDatabase, monthlyInput, nativePdf, reportRows } from './fixtures/monthly-pack.mjs';
import { readMonthlyPack, storeMonthlyPack } from '../worker/src/lib/monthly-report-store.js';

test('identical report names and periods stay company-bound, with one total per revision', async () => {
  const { env, close } = await openPackDatabase();
  try {
    const a = monthlyInput();
    const b = monthlyInput({ id: 'synthetic-b', source: 'reports_b', name: 'Synthetic Branch B', amount: '3.00' });
    const rows = reportRows(a);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Close');
    a.files = [
      { name: 'Monthly.xlsx', kind: 'profit_loss_month', bytes: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) },
      { name: 'Monthly.pdf', kind: 'profit_loss_month', bytes: nativePdf(reportRows({
        ...a, exportedAt: '2026-12-02T15:15:00.000Z',
      }).map(row => row.join(' | '))) },
    ];
    const prepare = (input) => prepareMonthlyPack(input, { now: input.now });
    const first = await prepare(a);
    const saved = await storeMonthlyPack(env, first, { now: a.now });
    await storeMonthlyPack(env, await prepare(b), { now: b.now });
    assert.equal(saved.reports[0].originals.length, 2);
    const original = await readMonthlyPack(env, a);
    const members = original.reports[0];
    assert.equal(members.rows.find(row => row.label === 'Net Income').values[0].minor, '2500');
    assert.deepEqual(members.originals.map(file => file.locations.at(-1)[0]), [
      { sheet: 'Close', cell: 'B14' }, { page: 1, line: 14 },
    ]);
    assert.equal((await readMonthlyPack(env, b)).reports[0].rows.at(-1).values[0].minor, '300');
    const correction = monthlyInput({ revision: 2, amount: '30.00', exportedAt: '2026-12-03T15:00:00.000Z' });
    await storeMonthlyPack(env, await prepare(correction), { now: a.now });
    assert.equal((await readMonthlyPack(env, a)).reports[0].rows.at(-1).values[0].minor, '3000');
    assert.equal((await readMonthlyPack(env, a, { revision: 1 })).reports[0].rows.at(-1).values[0].minor, '2500');
  } finally { close(); }
});

test('a failed correction reaches validation and preserves the previous revision', async () => {
  const { env, close } = await openPackDatabase();
  try {
    const baseline = monthlyInput({ amount: '(1.234)' , scale: 'thousands' });
    const prepare = input => prepareMonthlyPack(input, { now: baseline.now });
    const store = input => storeMonthlyPack(env, input, { now: baseline.now });
    const first = await prepare(baseline);
    const saved = await store(first);
    assert.deepEqual(saved.missing, ['profit_loss_ytd', 'balance_sheet', 'trial_balance', 'ar_aging', 'ap_aging', 'general_ledger']);
    for (const [field, value, code] of [
      ['Basis', 'cash', 'printed_scope_mismatch'], ['Currency', 'CAD', 'printed_scope_mismatch'],
      ['Units', 'whole', 'printed_scope_mismatch'], ['Filters', 'Class North', 'printed_scope_mismatch'],
      ['Through', '2026-11-31', 'printed_scope_mismatch'], ['Company', 'Synthetic Branch B', 'printed_company_mismatch'],
      ['Exported at', '2027-01-01T12:00:00.000Z', 'export_time_invalid'],
    ]) {
      const rows = reportRows(baseline);
      rows.find(row => row[0] === field)[1] = value;
      await assert.rejects(prepare({ ...baseline, revision: 2, files: [csvReport(rows)] }), { code });
    }
    const truncated = csvReport(reportRows(baseline).slice(0, -1));
    await assert.rejects(prepare({ ...baseline, revision: 2, files: [truncated] }), { code: 'report_totals_missing' });
    const malformed = { ...truncated, bytes: Buffer.concat([truncated.bytes, Buffer.from('"unfinished')]) };
    await assert.rejects(prepare({ ...baseline, revision: 2, files: [malformed] }), { code: 'report_extraction_incomplete' });
    const otherFile = await prepare(monthlyInput({ source: 'reports_b' }));
    await assert.rejects(store(otherFile), { code: 'report_source_or_revision_conflict' });
    assert.equal((await store(first)).status, 'replayed');
    const stillCurrent = await readMonthlyPack(env, baseline);
    assert.equal(stillCurrent.digest, saved.digest);
    assert.equal(stillCurrent.reports[0].rows.at(-1).values[0].minor, '-123400');
    const variant = monthlyInput({ scale: 'whole', filters: 'Class North', amount: '-1.23' });
    variant.notApplicable = ['ap_aging'];
    await store(await prepare(variant));
    const alternate = await readMonthlyPack(env, variant);
    assert.equal(alternate.reports[0].rows.at(-1).values[0].minor, '-123');
    assert.ok(alternate.missing.includes('ar_aging') && alternate.notApplicable.includes('ap_aging'));
    assert.equal((await readMonthlyPack(env, baseline)).digest, saved.digest);
  } finally { close(); }
});

test('a reviewed feed delivers original bytes and exact rows through the owner Worker route', async t => {
  const fixture = await openPackDatabase();
  t.after(fixture.close);
  const root = await mkdtemp(join(tmpdir(), 'synthetic-monthly-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = monthlyInput();
  const [file] = input.files;
  await writeFile(join(root, file.name), file.bytes);
  const manifest = { brain: { domain: 'brain.invalid' },
    corpora: { upload: { folders: [{ path: root, source: 'reports_a', feed: true }] } } };
  const descriptor = { ...input, files: [{ name: file.name, kind: file.kind }] };
  const manifestPath = join(root, 'manifest.json');
  const descriptorPath = join(root, 'pack-description.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(descriptorPath, JSON.stringify(descriptor));
  t.mock.method(Date, 'now', () => Date.parse(input.now));
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const payload = JSON.parse(init.body);
    const denied = await fixture.post(path, payload);
    assert.equal(denied.status, 401);
    assert.equal(fixture.first('SELECT count(*) AS n FROM qbd_monthly_report_revisions').n, 0);
    const response = await fixture.post(path, payload, Object.fromEntries(new Headers(init.headers)));
    assert.equal(response.status, 200);
    return response;
  };
  const flags = { from: 'quickbooks-desktop-reports', pack: descriptorPath };
  const options = { now: input.now, lifecycleLockHeld: true, cloudMetadata: { platform: 'linux' },
    resolveBaseUrl: async () => 'https://brain.invalid', fetchImpl };
  const preview = await cmdIngest(manifestPath, { ...options, flags: { ...flags, 'dry-run': true },
    resolveAdminKey: () => assert.fail('preview looked up authorization') });
  assert.equal(preview.status, 'preview');
  const receipt = await cmdIngest(manifestPath, { ...options, flags, resolveAdminKey: () => fixture.env.ADMIN_KEY });
  assert.equal(receipt.status, 'accepted');
  assert.ok(fixture.seen.sql.some(sql => /INSERT INTO qbd_monthly_report_revisions/u.test(sql)));
  assert.equal(receipt.reports[0].originals[0].locations.at(-1)[0].cell, 'B14');
  const saved = (await readMonthlyPack(fixture.env, input)).reports[0].originals[0];
  assert.deepEqual(Buffer.from(saved.bytes, 'base64'), file.bytes);
  assert.equal(saved.contentHash, receipt.reports[0].originals[0].contentHash);
});

test('formula caches and disagreeing native copies remain incomplete evidence', async () => {
  const input = monthlyInput();
  const sheet = XLSX.utils.aoa_to_sheet(reportRows(input));
  sheet.B14 = { f: '1+24', t: 'n', v: 25 };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Close');
  const formula = { name: 'Monthly.xlsx', kind: 'profit_loss_month', bytes: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) };
  await assert.rejects(prepareMonthlyPack({ ...input, files: [formula] }, { now: input.now }), { code: 'report_extraction_incomplete' });
  const wrong = nativePdf(reportRows({ ...input, amount: '50.00' }).map(row => row.join(' | ')));
  const reference = { name: 'Monthly.pdf', kind: 'profit_loss_month', bytes: wrong };
  await assert.rejects(prepareMonthlyPack({ ...input, files: [...input.files, reference] }, { now: input.now }), { code: 'report_copies_conflict' });
});
