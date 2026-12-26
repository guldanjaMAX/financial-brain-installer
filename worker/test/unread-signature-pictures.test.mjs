// One number of unread email attachments: without the pictures in a signature and
// without the daily reports about a mail domain. A picture that can be a photo of
// a bill stays in. Every name, address and file is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, emptyBrain, NOW } from './owner-status-fixture.mjs';
import { freshnessReport } from '../src/lib/store-d1.js';
import { ownerSystemStatus } from '../src/lib/system-status.js';
import { phoneGuide } from '../src/lib/phone-guide.js';
import { ownerSourceRows } from '../../operations/owner-checklist.mjs';

const PAT = 'Pat Example <pat@example.invalid>', ROBIN = 'Robin Sample <robin@example.invalid>', SERVICE = 'Synthetic Mail <noreply-reports@example.invalid>';
const status = async (f, q) => (await ask(f, q)).answer;
let serial = 0;

async function mailbox(t) {
  const f = await emptyBrain(t);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  /** One attachment in a mail of its own, as the mail reader saves it. */
  f.sent = (sender, filename, type, size, { state = 'unsupported', day = 10, mail = `mail-${++serial}`, part = '1.2', box = 'mail' } = {}) =>
    f.document(box, `${mail}#mime${part}`, { date: `2026-12-${String(day).padStart(2, '0')}T17:00:00Z`,
      meta: { extracted_as: 'gmail_attachment', attachment: { filename, status: state, sender, mime_type: type, size } } });
  /** What the load itself reports: every email with an unread attachment, and every file of a kind it does not open. */
  f.loaded = (emails, kinds) => {
    f.run('mail', '2026-12-22T16:38:00.000Z', { reasons: { attachment: emails } });
    f.raw("INSERT INTO source_events(source_name,event,at,documents,detail) VALUES ('mail','gmail_set_aside','2026-12-22T16:38:00.000Z',?,?)", kinds, `load:${JSON.stringify({ unsupported_attachment: kinds })}`);
    f.raw("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) SELECT doc_uid||':0',doc_uid,0,'Synthetic text',source,title FROM documents");
  };
  return f;
}
async function places(f) {
  const none = async () => null, daily = { runnable: true, sourceNames: ['mail'] };
  const page = await ownerSystemStatus(f.env, { freshness: freshnessReport, health: none, diagnose: none, vectorReadiness: none });
  return {
    page: page.sources.map(row => row.owner_status.sentence).join('\n'),
    checkup: ownerSourceRows((await freshnessReport(f.env, { includeStorageCounts: false })).sources, { now: NOW, daily }).join('\n'),
    phone: await phoneGuide(f.env, { about: 'status' }, { origin: 'https://brain.invalid', fetchImpl: async () => { throw Error('offline'); } }),
    status: await status(f, 'is anything missing'),
    asked: await status(f, 'which attachments could you not read'),
  };
}

test('signature pictures and domain reports are left out, and every place says the same number', async t => {
  const f = await mailbox(t);
  // A logo and a small icon in the signature of every mail that Pat writes.
  for (let i = 0; i < 4; i++) {
    f.sent(PAT, `image00${i + 1}.png`, 'image/png', 12_345, { mail: `pat-${i}`, day: 11 + i });
    f.sent(PAT, 'icon.gif', 'image/gif', 812, { mail: `pat-${i}`, part: '1.3', day: 11 + i });
  }
  f.sent(PAT, 'Lease.pdf', 'application/pdf', 90_210, { state: 'encrypted', day: 2 });
  f.sent(PAT, 'IMG_2041.jpg', 'image/jpeg', 2_400_113, { day: 3 });
  // What a mail service writes about a domain every day. The type is a plain zip.
  for (const [i, name] of ['mail.example.invalid!owner.example.invalid!1796030400!1796116799.zip', 'reports.example.invalid!owner.example.invalid!1796116800!1796203199!a1b2.xml.gz']
    .entries()) f.sent(SERVICE, name, i ? 'application/gzip' : 'application/zip', 640 + i, { day: 20 + i });
  f.sent(ROBIN, 'Plans! North, South.zip', 'application/zip', 81_000, { day: 4 });
  f.loaded(9, 12);
  const { page, checkup, phone, status: text, asked } = await places(f);
  assert.equal(page, 'Gmail is up to date. 3 email attachments could not be read.');
  assert.equal(checkup, '✔ OK: Gmail is up to date. 3 email attachments could not be read.');
  assert.match(phone, /^Gmail is up to date\. Last loaded Tuesday, December 22 at 9:38 AM\. 3 email attachments could not be read\./m);
  assert.match(text, /^Not everything is in yet: 3 email attachments could not be read\.$/m);
  assert.match(asked, /^3 email attachments could not be read: 1 locked with a password, 1 of a kind the Brain cannot open and 1 picture\. The emails themselves are saved\.$/m);
  assert.deepEqual(asked.split('\n').filter(row => row.startsWith('- "')), [
    '- "Lease.pdf" from Pat Example, December 2: locked with a password',
    '- "Plans! North, South.zip" from Robin Sample, December 4: a kind of file the Brain cannot open',
    '- "IMG_2041.jpg" from Pat Example, December 3: a picture'], 'the ones that matter come first');
  // What was left out is still told.
  assert.match(asked, /^8 signature pictures were skipped\. These small pictures recur in mail from the same sender\.$/m);
  assert.match(asked, /^2 mail reports were skipped\. A mail program wrote them, not a person\.$/m);
  assert.match(asked, /^The other pictures count because they may show a bill\.$/m);
  for (const [place, words] of Object.entries({ page, checkup, phone, text, asked })) assert.doesNotMatch(words, /at least/i, place + ': the load is explained');
});

test('a picture that can be a photo of a bill stays in the number', async t => {
  const f = await mailbox(t);
  for (let i = 0; i < 2; i++) f.sent(PAT, 'Bill.png', 'image/png', 40_000, { day: 5 + i });         // Only twice.
  for (let i = 0; i < 4; i++) f.sent(PAT, 'Bill.jpg', 'image/jpeg', 250_000, { day: 5 + i });       // Too big for a signature.
  for (let i = 0; i < 4; i++) f.sent(PAT, `Bill ${i}.png`, 'image/png', 30_000 + i, { day: 5 + i }); // Four different pictures.
  for (const who of [PAT, ROBIN, SERVICE]) f.sent(who, 'Bill.png', 'image/png', 20_000);            // Three senders.
  for (let i = 0; i < 4; i++) f.sent('', 'Bill.png', 'image/png', 10_000, { day: 5 + i });          // Nobody knows who sent them.
  for (let i = 0; i < 4; i++) f.sent(PAT, 'Bill.gif', 'image/gif', undefined, { day: 5 + i });      // No size was saved.
  for (let part = 1; part < 5; part++) f.sent(PAT, 'Bill.webp', 'image/webp', 9_000, { mail: 'one-mail', part: `1.${part}` }); // One mail only.
  f.loaded(22, 25);
  const { page, asked } = await places(f);
  assert.equal(page, 'Gmail is up to date. 25 email attachments could not be read.');
  assert.match(asked, /^25 email attachments could not be read: 25 pictures\./m);
  assert.match(asked, /^Pictures count because they may show a bill\.$/m);
  assert.doesNotMatch(asked, /signature picture/);
});

test('with nothing else unread, a signature leaves no open point', async t => {
  const f = await mailbox(t);
  for (let i = 0; i < 3; i++) f.sent(PAT, 'logo.png', 'image/png', 12_345, { day: 11 + i });
  f.loaded(3, 3);
  const { page, checkup, status: text, asked } = await places(f);
  assert.equal(page, 'Gmail is up to date. 3 records are saved.');
  assert.equal(checkup, '✔ OK: Gmail is up to date.');
  assert.doesNotMatch(text, /Not everything is in yet/);
  assert.match(asked, /^No email attachment is marked as unread\.\n3 signature pictures were skipped\./m);
});

test('a load that found more than the records show still says at least', async t => {
  const f = await mailbox(t);
  for (let i = 0; i < 3; i++) f.sent(PAT, 'logo.png', 'image/png', 12_345, { day: 11 + i });
  f.sent(PAT, 'Lease.pdf', 'application/pdf', 90_210, { state: 'encrypted', day: 2 });
  f.loaded(8057, 9312);
  const { page, asked } = await places(f);
  assert.equal(page, 'Gmail is up to date. At least 1 email attachment could not be read.');
  assert.match(asked, /^At least 1 email attachment could not be read: 1 locked with a password\./m);
  assert.doesNotMatch(asked, /8,?057|9,?312/);
});

test('native D1 separates two domain report forms from almost matching files and a large photo', async t => {
  const f = await mailbox(t);
  for (const tail of ['1796030400!1796116799.zip', '1796030400!1796116799!a1.xml.gz',
    '179603040x!1796116799.zip', '1796030400!179611679x.zip', '179603040!1796116799.zip',
    '1796030400!17961167999.zip']) {
    f.sent(SERVICE, 'mail.example.invalid!owner.example.invalid!' + tail, 'application/zip', 650);
  }
  for (let i = 0; i < 3; i++) f.sent(PAT, 'Logo.png', 'image/png', 1234);
  f.sent(PAT, 'Bill.jpg', 'image/jpeg', 2400113);
  const { nativeD1Fixture } = await import('./helpers/native-d1-fixture.mjs');
  const run = nativeD1Fixture(t, f.sqlite, `
    import assert from 'node:assert/strict';
    import { readUnreadAttachments } from './worker/src/lib/unread-names.js';
    export default { async test(_, env) {
      await seedDatabase(env);
      const row = await readUnreadAttachments(env, ${NOW});
      assert.deepEqual([row.reports, row.signatures, row.total, row.reasons.picture], [2, 3, 5, 1]);
      assert.ok(row.names.some(item => item.name === 'Bill.jpg'));
    } };`);
  assert.equal(run.status, 0, run.output);
});
