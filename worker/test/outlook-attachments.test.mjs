/** Files attached to Outlook mail that the Brain reads in the cloud. The real
 * runner with its real limits, the real reader and the real store. Microsoft is
 * played by a made-up mailbox; every name, address and amount is made up. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { scanPdf, textPdf } from '../../test/fixtures/scan-pdf.mjs';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';

const START = Date.parse('2026-12-04T12:00:00Z');
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const FOLDERS = ['inbox', 'sentitems', 'archive'];
const CLIENT = '22222222-2222-4222-8222-222222222222', TENANT = '11111111-1111-4111-8111-111111111111';
const csv = (name = 'report.csv', amount = '1234.56') => ({ name, type: 'text/csv', bytes: Buffer.from(`Account,Amount\nSynthetic checking,${amount}\n`) });
const pdf = (name = 'invoice.pdf') => ({ name, type: 'application/pdf', bytes: textPdf(['Example Plumbing invoice for November 2026.', 'The total due is USD 1234.56.',
  'It is payable on December 15, 2026.', 'Work done: new kitchen faucet, two shutoff valves and one hour of labor.', 'Thank you for your business.'].join(') Tj 0 -16 Td (')) });
const logo = { name: 'logo.png', type: 'image/png', bytes: Buffer.from('synthetic picture'), inline: true };
const signature = { name: 'smime.p7s', type: 'application/pkcs7-signature', bytes: Buffer.from('synthetic signature') };
// Microsoft's own names for files say nothing about the file.
const fileId = (mail, name) => `${mail}-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
const long = (name = 'ledger.txt', rows = 1400) => ({ name, type: 'text/plain',
  bytes: Buffer.from(Array.from({ length: rows }, (_, i) => `Synthetic ledger line ${i} records ${i} cobalt latches for the December shipment.`).join('\n')) });

/** `day` counts back from today, so a higher number is older mail. */
async function mailbox(t, mails, { env = {} } = {}) {
  let clock = START;
  t.mock.method(Date, 'now', () => clock);
  const f = await createProductFixture({ env: { CLOUD_MICROSOFT_ENABLED: '1', MICROSOFT_TENANT_ID: TENANT, MICROSOFT_CLIENT_ID: CLIENT, ...env } });
  t.after(() => f.close());
  f.sqlite.function('unixepoch', { varargs: true }, () => clock / 1000);
  f.raw(`INSERT INTO microsoft_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,claimed,redirect_uri,client_id,token_sealed,scopes,account_id)
    VALUES('primary','fixture-consent','browser',?,1,'redirect',?,'sealed','User.Read Mail.Read','fixture-account')`, clock + 600_000, CLIENT);
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES('outlook','microsoft','pending','2026-12-04')");
  const { createOutlookRefreshAdapter, OUTLOOK_CURSOR_FORMAT, initialOutlookCursor } = await import('../src/lib/outlook-refresh.js');
  const { enrollRefreshSource, runRefreshSource } = await import('../src/lib/refresh-runner.js');
  await enrollRefreshSource(f.env, { source: 'outlook', kind: 'microsoft', mode: 'cloud', cursor: initialOutlookCursor(),
    cursorFormat: OUTLOOK_CURSOR_FORMAT, bridgeVersion: OUTLOOK_CURSOR_FORMAT,
    binding: JSON.stringify({ v: 1, account: 'fixture-account', tenant: TENANT, client: CLIENT, installation: ['fixture', '2026-08-29T00:00:00Z'] }) });

  Object.assign(f, { mails: new Map(), log: [], downloads: [], special: () => null });
  const changes = Object.fromEntries(FOLDERS.map(folder => [folder, []]));
  f.add = ({ id, folder = 'inbox', day = 1, files = [], subject = `Synthetic mail ${id}`, body = 'A synthetic mail with a file.' }) => {
    f.mails.set(id, { folder, files, message: { id, subject, body: { contentType: 'text', content: body }, hasAttachments: files.length > 0,
      from: { emailAddress: { name: 'Reports', address: 'reports@example.invalid' } }, toRecipients: [{ emailAddress: { address: 'owner@example.invalid' } }],
      receivedDateTime: new Date(START - day * DAY).toISOString(), sentDateTime: new Date(START - day * DAY).toISOString(), internetMessageId: `<${id}@example.invalid>` } });
    changes[folder].push({ id });
  };
  /** Outlook reports a mail again, for example because the owner opened it. */
  f.touch = id => changes[f.mails.get(id).folder].push({ id });
  f.remove = id => changes[f.mails.get(id).folder].push({ id, '@removed': { reason: 'changed' } });
  mails.forEach(f.add);
  const transport = async (value, options) => {
    const url = new URL(value), path = url.pathname.replace('/v1.0/me/', '');
    assert.equal(url.origin, 'https://graph.microsoft.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Prefer, 'IdType="ImmutableId", outlook.body-content-type="text"');
    const special = await f.special(path);
    if (special) return special;
    if (/^mailFolders\/[^/]+$/.test(path)) return Response.json({ id: path.split('/')[1] });
    const delta = /^mailFolders\/([^/]+)\/messages\/delta$/.exec(path);
    if (delta) return Response.json({ value: changes[delta[1]].splice(0), '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/${delta[1]}/messages/delta?$deltatoken=${clock}` });
    const [, id, rest] = /^messages\/([^/]+)(.*)$/.exec(path) ?? [], mail = f.mails.get(id);
    if (!mail) return new Response('{}', { status: 404 });
    if (!rest) { f.log.push(`mail ${id}`); return Response.json(mail.message); }
    if (rest === '/attachments') {
      assert.doesNotMatch(url.search, /contentBytes/);
      return Response.json({ value: mail.files.map(one => ({ id: fileId(id, one.name), name: one.name, contentType: one.type, size: one.size ?? one.bytes.length, isInline: one.inline === true })) });
    }
    const one = mail.files.find(file => rest === `/attachments/${fileId(id, file.name)}/$value`);
    assert.ok(one, `unexpected request ${path}`);
    f.downloads.push(`${id}/${one.name}`);
    f.log.push(`file ${id}/${one.name}`);
    return new Response(one.bytes);
  };
  const adapter = async ({ env: scoped, row }) => createOutlookRefreshAdapter({ env: scoped, row, accessToken: async () => ({ accessToken: 'fixture-access' }) });
  f.run = (limits = {}) => runRefreshSource(f.env, 'outlook', 'cloud', adapter, { now: () => 0, limits, transport });
  /** As the clock of the Brain does it: every 15 minutes, until this turn is over. */
  f.turn = async (most = 40, limits = {}) => {
    for (let i = 1; i <= most; i++) {
      const got = await f.run(limits);
      if (got.code === 'complete') return i;
      f.later(15 * MINUTE);
    }
    assert.fail('the turn must end');
  };
  f.later = ms => { clock += ms; };
  f.now = () => clock;
  f.name = (id, file) => 'outlook:attachment:' + createHash('sha256').update(JSON.stringify([id, fileId(id, file)])).digest('hex');
  f.file = (id, name) => { const row = f.first(`SELECT * FROM documents WHERE source='outlook' AND deleted_at IS NULL AND (source_id=?1 OR source_id LIKE ?1||'#part1of%')`, f.name(id, name));
    return row ? { ...row, meta: JSON.parse(row.meta) } : undefined; };
  f.status = (id, name) => f.file(id, name)?.meta.attachment.status;
  f.words = (id, name) => f.rows(`SELECT text FROM chunks WHERE doc_uid>='outlook:'||?1 AND doc_uid<'outlook:'||?1||'$' ORDER BY doc_uid,chunk_ix`, f.name(id, name)).map(row => row.text).join('\n');
  f.mail = id => { const row = f.first(`SELECT * FROM documents WHERE source_id=?`, 'outlook:message:' + id); return row && { ...row, meta: JSON.parse(row.meta) }; };
  f.source = () => f.first("SELECT * FROM sources WHERE name='outlook'");
  f.saved = () => f.first("SELECT * FROM refresh_sources WHERE source='outlook'");
  f.cursor = () => JSON.parse(f.saved().cursor);
  return f;
}

test('the owner gets the amount from an invoice attached to an Outlook mail', async t => {
  const f = await mailbox(t, [{ id: 'm1', subject: 'Example Plumbing invoice', body: 'Your invoice is attached.', files: [pdf()] }], {
    env: { BRAIN_TIMEZONE: 'UTC', AI: { async run(model, input) {
      if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
      const prompt = input.messages.map(m => m.content).join('\n'), known = /total due is USD 1234\.56/.test(prompt);
      if (prompt.includes('verify a proposed answer')) return { response: { supported: known, complete: known, evidence: [1], reason: 'synthetic check' } };
      return { response: known ? 'The total due is USD 1234.56 [1].' : 'The invoice itself has not been read [1].' };
    } } } });
  await f.turn();
  f.env.VECTORIZE.query = async () => ({ matches: f.rows("SELECT chunk_uid AS id FROM chunks WHERE source='outlook'") });
  const response = await f.post('/api/rag/think', { q: 'What is the total due on the Example Plumbing invoice someone emailed me?', source: 'outlook' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(answerResponseContractDiagnostic(body), null);
  assert.match(body.answer, /1234\.56/);
});

test('all mail is saved first; then the files are read, newest mail first', async t => {
  const f = await mailbox(t, [
    { id: 'old', day: 9, files: [csv('old.csv')] }, { id: 'new', day: 1, files: [csv('new.csv'), pdf()] },
    { id: 'sent', day: 4, folder: 'sentitems', files: [csv('sent.csv')] }, { id: 'plain', day: 2, folder: 'archive' },
  ]);
  await f.turn();
  assert.deepEqual(f.log, ['mail old', 'mail new', 'mail sent', 'mail plain', 'file new/new.csv', 'file new/invoice.pdf', 'file sent/sent.csv', 'file old/old.csv']);
  const saved = f.file('new', 'invoice.pdf');
  assert.match(f.words('new', 'invoice.pdf'), /total due is USD 1234\.56/);
  assert.equal(saved.meta.family_of, 'outlook:outlook:message:new', 'it belongs to its mail');
  assert.equal(saved.meta.workload, 'outlook_attachment');
  assert.deepEqual([saved.meta.attachment.status, saved.meta.attachment.filename, saved.meta.attachment.sender],
    ['extracted', 'invoice.pdf', 'Reports <reports@example.invalid>']);
  assert.equal(new Date(saved.document_date).toISOString(), new Date(START - DAY).toISOString(), 'it carries the day of its mail');
  assert.doesNotMatch(f.words('new', 'invoice.pdf') + JSON.stringify(saved.meta), /gmail/i);
});

test('the same files as in Gmail are read, named or left out', async t => {
  const locked = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);
  const f = await mailbox(t, [{ id: 'm', files: [logo, signature, csv(),
    { name: 'plan.dwg', type: 'application/acad', bytes: Buffer.from('synthetic drawing') },
    { name: 'big.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF-'), size: 8 * 1024 * 1024 + 1 },
    { name: 'fake.pdf', type: 'application/pdf', bytes: Buffer.from('this is not a pdf') },
    { name: 'locked.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: locked },
    { name: 'scan.pdf', type: 'application/pdf', bytes: scanPdf() }] }]);
  await f.turn();
  assert.deepEqual(Object.fromEntries(['logo.png', 'smime.p7s', 'report.csv', 'plan.dwg', 'big.pdf', 'fake.pdf', 'locked.xlsx', 'scan.pdf'].map(name => [name, f.status('m', name)])),
    { 'logo.png': undefined, 'smime.p7s': undefined, 'report.csv': 'extracted', 'plan.dwg': 'unsupported', 'big.pdf': 'file_limit', 'fake.pdf': 'type_mismatch',
      'locked.xlsx': 'encrypted', 'scan.pdf': 'scan_only' });
  assert.deepEqual(f.downloads, ['m/report.csv', 'm/fake.pdf', 'm/locked.xlsx', 'm/scan.pdf'], 'a file that is too big or of an unknown kind is not even fetched');
  assert.match(f.words('m', 'plan.dwg'), /plan\.dwg.*This type of file is not read/s);
  assert.match(f.words('m', 'scan.pdf'), /This attachment is a scan/);
  assert.equal(f.source().status, 'ready');
  assert.equal(f.source().stale_reason, 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ', 'the owner sees that some files are not read');
  assert.equal(f.mail('m').meta.attachments_omitted, true);
});

test('a file with a key inside is withheld, and neither its name nor its words are kept', async t => {
  const marker = ['sk', 'proj', 'A7'.repeat(20)].join('-');
  const f = await mailbox(t, [{ id: 'm', files: [{ name: 'notes.txt', type: 'text/plain', bytes: Buffer.from(`The synthetic API key is ${marker} for the example service.`) }, csv()] }]);
  await f.turn();
  const note = f.file('m', 'notes.txt');
  assert.equal(note.meta.attachment.status, 'credential_withheld');
  assert.doesNotMatch(f.words('m', 'notes.txt') + JSON.stringify(note), new RegExp(`${marker}|notes\\.txt`));
  assert.equal(f.status('m', 'report.csv'), 'extracted');
});

test('once every file is read, the note about unread files goes away', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv(), logo] }]);
  await f.turn();
  assert.deepEqual([f.source().status, f.source().stale_reason], ['ready', null]);
  const meta = f.mail('m').meta;
  assert.deepEqual([meta.attachments_omitted, meta.attachment_contents_read], [false, true]);
  assert.equal(Object.hasOwn(f.cursor(), 'files'), false, 'between two turns the saved position looks as it did before');
  assert.doesNotMatch(f.rows("SELECT text FROM chunks WHERE doc_uid='outlook:outlook:message:m'")[0].text, /not read/);
});

test('while files wait, mail counts as loaded', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv(), pdf()] }]);
  f.raw("UPDATE refresh_sources SET last_failure_code='throttled'");
  await f.run({ items: 1 });
  await f.run({ items: 1 });
  assert.equal(f.downloads.length, 1);
  assert.deepEqual([f.source().status, f.source().stale_reason], ['ready', 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ']);
  assert.equal(f.saved().last_success_at, f.now());
  assert.equal(f.saved().last_failure_code, null, 'an old failure is over once all mail is in');
  assert.equal(f.saved().next_cloud_at, 0, 'and the files go on at the next quarter of an hour');
});

test('a mail the owner only opened is not loaded again, but a new file in it is', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv()] }]);
  await f.turn();
  f.later(DAY);
  f.touch('m');
  f.downloads.length = 0;
  await f.turn();
  assert.deepEqual(f.downloads, []);
  assert.deepEqual([f.source().stale_reason, f.mail('m').meta.attachments_omitted], [null, false]);
  f.later(DAY);
  f.mails.get('m').files.unshift(pdf());
  f.touch('m');
  await f.turn();
  assert.deepEqual(f.downloads, ['m/invoice.pdf']);
  assert.equal(f.status('m', 'invoice.pdf'), 'extracted');
});

test('mail that fits twenty chunks keeps its last words, including after being opened again', async t => {
  const body = 'Shipment to the other warehouse. '.repeat(750).slice(0, 23500) + ' Bring the lilac stamp.';
  const f = await mailbox(t, [{ id: 'twenty', body }]);
  for (let turn = 0; turn < 2; turn++) {
    if (turn) { f.later(DAY); f.touch('twenty'); }
    await f.turn();
    const rows = f.rows("SELECT text FROM chunks WHERE doc_uid='outlook:outlook:message:twenty' ORDER BY chunk_ix");
    assert.equal(rows.length, 20);
    assert.match(rows.at(-1).text, /Bring the lilac stamp/);
  }
});

test('a long file is saved in parts and goes on where it stopped', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [long(), csv()] }]);
  await f.run();
  await f.run();
  assert.ok(f.cursor().files.part > 0, 'it stopped inside the file');
  assert.ok(f.cursor().files.parts > f.cursor().files.part);
  await f.turn();
  const parts = f.rows("SELECT source_id FROM documents WHERE source_id LIKE ?||'#part%'", f.name('m', 'ledger.txt')).map(row => row.source_id.split('#part')[1]);
  assert.ok(parts.length > 4 && parts.every(part => part.endsWith(`of${parts.length}`)), parts.join());
  const words = f.words('m', 'ledger.txt');
  for (const line of [0, 700, 1399]) assert.match(words, new RegExp(`ledger line ${line} records`));
  assert.ok(f.downloads.filter(name => name === 'm/ledger.txt').length < parts.length, 'several parts for each time it was fetched');
  assert.equal(f.status('m', 'report.csv'), 'extracted');
  assert.equal(f.source().stale_reason, null);
});

test('one file that will not come holds up nothing, is tried again the next days and is then named', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [pdf('stuck.pdf'), csv()] }, { id: 'n', day: 3, files: [csv('n.csv')] }]);
  let asked = 0;
  f.special = path => path.includes(fileId('m', 'stuck.pdf')) ? (asked++, new Response('{}', { status: 500 })) : null;
  await f.turn();
  assert.equal(f.status('m', 'report.csv'), 'extracted');
  assert.equal(f.status('n', 'n.csv'), 'extracted');
  assert.equal(f.file('m', 'stuck.pdf'), undefined);
  assert.equal(f.source().stale_reason, 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ');
  assert.equal(asked, 1);
  for (let day = 0; day < 3; day++) { f.later(DAY); await f.turn(); }
  assert.equal(asked, 3);
  assert.equal(f.status('m', 'stuck.pdf'), 'unreadable');
  f.special = () => null;
  assert.deepEqual(f.downloads, ['m/report.csv', 'n/n.csv'], 'the others were loaded once');
});

test('a file Microsoft no longer has, or will not hand over, is named and mail stays connected', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv('gone.csv'), csv('closed.csv'), csv()] }]);
  f.special = path => path.includes(fileId('m', 'gone.csv')) ? new Response('{}', { status: 404 }) : path.includes(fileId('m', 'closed.csv')) ? new Response('{}', { status: 403 }) : null;
  await f.turn();
  assert.deepEqual(['gone.csv', 'closed.csv', 'report.csv'].map(name => f.status('m', name)), ['fetch_missing', 'fetch_missing', 'extracted']);
  assert.equal(f.first('SELECT last_error FROM microsoft_cloud_connections').last_error, null);
});

test('when Microsoft is down, the files wait and are read later', async t => {
  const f = await mailbox(t, Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, day: i, files: [csv(`file-${i}.csv`)] })));
  let down = true;
  f.special = path => down && path.endsWith('$value') ? new Response('{}', { status: 503, headers: { 'Retry-After': '60' } }) : null;
  let failed = 0;
  for (let i = 0; i < 6 && !failed; i++) { ({ failed } = await f.run()); f.later(15 * MINUTE); }
  assert.equal(failed, 1, 'a few failures in a row stop the run');
  assert.deepEqual([f.saved().last_failure_code, f.source().status], ['provider_unavailable', 'error']);
  await f.run();
  down = false;
  f.later(15 * MINUTE);
  await f.run();
  assert.deepEqual([f.saved().last_failure_code, f.source().status], [null, 'ready'], 'the owner sees that it works again');
  f.later(DAY);
  await f.turn();
  for (let i = 0; i < 6; i++) assert.equal(f.status(`m${i}`, `file-${i}.csv`), 'extracted', `file ${i}`);
});

test('when Microsoft asks for a pause, the pause is kept', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv()] }]);
  f.special = path => path.endsWith('$value') ? new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } }) : null;
  await f.run();
  assert.equal((await f.run()).failed, 1);
  assert.ok(f.saved().next_attempt_at >= f.now() + HOUR);
  assert.equal(f.saved().last_failure_code, 'throttled');
  f.special = () => null;
  f.later(7 * HOUR);
  await f.turn();
  assert.equal(f.status('m', 'report.csv'), 'extracted');
});

test('a file that stops the whole run is passed by at the next runs', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv('killer.csv'), csv()] }]);
  await f.run();
  // The computer in the cloud was stopped in the middle of this file, twice: nothing was saved and the lease ran out.
  f.special = path => path.includes(fileId('m', 'killer.csv')) ? assert.fail('this file must not be touched now') : null;
  f.raw('UPDATE refresh_sources SET attempts=2');
  await f.turn();
  assert.equal(f.file('m', 'killer.csv'), undefined);
  assert.equal(f.status('m', 'report.csv'), 'extracted');
  f.special = () => null;
  f.later(DAY);
  await f.turn();
  assert.equal(f.status('m', 'killer.csv'), 'extracted', 'the next day it gets another chance');
});

test('a run without room for a file ends in peace, and the file is not blamed', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv()] }]);
  await f.run({ items: 1 });
  for (let turn = 0; turn < 40 && !f.cursor().files; turn++) await f.run({ statements: 80 });
  assert.ok(f.cursor().files, 'reached attachment work before limiting room');
  // Another part of the Brain used up most of what one run may do, three times in a row.
  for (let i = 0; i < 3; i++) { f.later(15 * MINUTE); assert.equal((await f.run({ statements: 60 })).failed, 0); }
  assert.equal(f.mail('m').meta.attachment_files.failed, undefined);
  assert.deepEqual(f.downloads, []);
  await f.turn();
  assert.deepEqual(f.downloads, ['m/report.csv']);
});

test('a file that is bigger than Microsoft said is named, not asked for again and again', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [{ ...csv('liar.csv'), size: 100, bytes: Buffer.alloc(8 * 1024 * 1024 + 10, 97) }, csv()] }]);
  await f.turn();
  assert.equal(f.status('m', 'liar.csv'), 'file_limit');
  assert.equal(f.status('m', 'report.csv'), 'extracted');
  assert.ok(f.downloads.filter(name => name === 'm/liar.csv').length <= 2);
});

test('new mail comes first again after a day, also when many files still wait', async t => {
  const f = await mailbox(t, Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, day: 1 + i, files: [csv(`file-${i}.csv`)] })));
  for (let i = 0; i < 6; i++) { await f.run({ items: 3 }); f.later(MINUTE); }
  assert.ok(f.cursor().files, 'files are being read');
  const read = f.downloads.length;
  assert.ok(read > 0 && read < 12, String(read));
  f.later(DAY);
  f.add({ id: 'fresh', day: -1, files: [csv('fresh.csv')] });
  f.log.length = 0;
  await f.turn();
  assert.deepEqual(f.log.slice(0, 2), ['mail fresh', 'file fresh/fresh.csv']);
  assert.equal(f.downloads.length, 13, 'and every file was loaded once');
});

test('files of mail that left the folder or that the owner removed are not read', async t => {
  const f = await mailbox(t, [{ id: 'left', files: [csv('left.csv')] }, { id: 'out', files: [csv('out.csv')] }, { id: 'stays', files: [csv('stays.csv')] }]);
  await f.run({ items: 3 });
  f.raw("INSERT INTO owner_removals(family_uid,source,provider_id,removed_at) VALUES('outlook:outlook:message:out','outlook','outlook:message:out',?)", f.now());
  f.remove('left');
  f.raw("UPDATE refresh_sources SET cursor=json_set(cursor,'$.folder',0,'$.pending',NULL)");
  await f.turn();
  assert.deepEqual(f.downloads, ['stays/stays.csv']);
});

test('a mail without any words of its own is saved, and its file is read', async t => {
  const f = await mailbox(t, [{ id: 'm', subject: '', body: ' \n', files: [csv()] }, { id: 'n', subject: 'Call me', body: '' }]);
  await f.turn();
  assert.match(f.rows("SELECT text FROM chunks WHERE doc_uid='outlook:outlook:message:m'")[0].text, /report\.csv/);
  assert.ok(f.mail('n'));
  assert.equal(f.status('m', 'report.csv'), 'extracted');
});

test('one mail never stops the rest of the mailbox, and what is not kept is said', async t => {
  const marker = ['sk', 'proj', 'A7'.repeat(20)].join('-');
  const lines = Array.from({ length: 700 }, (_, i) => `Synthetic line ${i} about cobalt latches in the December shipment.`).join('\n');
  const f = await mailbox(t, [
    { id: 'secret', day: 1, subject: 'Synthetic access', body: `The synthetic API key is ${marker} for the example service.`, files: [csv('secret.csv')] },
    { id: 'long', day: 2, body: lines, files: [csv('long.csv')] }, { id: 'gone', day: 3 }, { id: 'huge', day: 4, body: 'cobalt latch '.repeat(180_000) },
    { id: 'good', day: 5, files: [csv('good.csv')] }]);
  f.special = path => path === 'messages/gone' ? new Response('{}', { status: 404 }) : null;
  await f.turn();
  const words = id => f.rows('SELECT text FROM chunks WHERE doc_uid=? ORDER BY chunk_ix', 'outlook:outlook:message:' + id).map(row => row.text).join('\n');
  assert.match(words('secret'), /An email from 2026-12-03 is not in your Brain: something in it looks like a password or a key\. Open it in Outlook/);
  assert.doesNotMatch(words('secret') + JSON.stringify(f.mail('secret')), new RegExp(`${marker}|Synthetic access|secret\\.csv`));
  assert.equal(f.mail('secret').meta.attachments_omitted, true);
  assert.match(words('long'), /Synthetic line 0 about/);
  assert.match(words('long'), /This email is longer\. The rest of it is not in your Brain/);
  assert.doesNotMatch(words('long'), /Synthetic line 699 about/);
  assert.match(words('huge'), /An email is not in your Brain: it is too big/);
  assert.equal(f.mail('gone'), null, 'it is no longer in the mailbox either');
  assert.ok(f.mail('good'));
  assert.deepEqual(f.downloads, ['long/long.csv', 'good/good.csv']);
  assert.equal(f.source().status, 'ready');
});

test('mail that an earlier version saved gets its files read too', async t => {
  const f = await mailbox(t, [{ id: 'm', files: [csv()] }]);
  await f.run({ items: 1 });
  // As that version left it: the list of files, and nothing about reading them.
  f.sqlite.exec("DROP TRIGGER refresh_fence_documents_update");
  f.raw("UPDATE documents SET meta=json_remove(meta,'$.attachment_files','$.sender','$.original_sent_at')");
  f.sqlite.exec("DROP TRIGGER refresh_fence_chunks_update");
  f.raw("UPDATE chunks SET text=replace(text,'Attachments: report.csv','Attachments (contents not read): report.csv')");
  const page = async () => (await f.post('/api/admin/brain/document-read',
    { id: f.mail('m').doc_uid }, { 'X-Admin-Key': f.env.ADMIN_KEY })).json();
  assert.match(JSON.stringify(await page()), /contents not read/);
  await f.turn();
  const read = JSON.stringify(await page());
  assert.doesNotMatch(read, /contents not read/);
  assert.ok(read.includes(f.file('m', 'report.csv').doc_uid));
  assert.equal(f.status('m', 'report.csv'), 'extracted');
  assert.equal(f.source().stale_reason, null);
});
