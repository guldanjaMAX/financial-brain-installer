// The status answer through every door an owner uses (the health tool, the
// computer, the phone), who may not see bank details, and how the names of
// unread files get into the Brain and out of it again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, brain, calmWords, computer, health, phone, ZONE_HEADER } from './owner-status-fixture.mjs';
import { conversationInstructions } from '../src/lib/conversation-memory-contract.js';
import { OWNER_STATUS_SHORT, ownerStatusInstruction } from '../src/lib/owner-status-question.js';
import { freshnessReport } from '../src/lib/store-d1.js';
import { ownerApp } from './helpers/owner-app.mjs';
import { CONNECTOR_READ_SCOPE } from '../src/lib/connector-read-boundary.js';

const START = 'As of Tuesday, December 22 at 12:05 PM (Mountain Standard Time):\nOne thing needs you: sign in to Saguaro Credit Union again.';
const BANK_WORDS = /Juniper|Saguaro|1234|5678|3456|9012|last good check/;
const said = result => JSON.parse(result.content[0].text);
const think = (f, q, args = {}, options) => computer(f, options)('tools/call', { name: 'brain_think', arguments: { q, ...args } }).then(said);
const asked = async (f, question, scope) => (await phone(f, scope)('tools/call', { name: 'ask', arguments: { question } })).content[0].text;

test('the health tool leads with the plain answer and no longer shows the last saved record as "the last update"', async t => {
  const f = await brain(t), paths = [];
  const reply = await health(f, {}, { paths });
  assert.equal(reply.answer.slice(0, START.length), START);
  calmWords(reply.answer);
  assert.equal(reply.answer_kind, 'status');
  assert.match(reply.note, /as it stands/);
  assert.match(reply.more, /How many files.*again with the owner's own words as question/, 'the whole check holds no counts and says how to get them');
  assert.deepEqual(reply.rows, [{ source_type: 'drive', has_documents: true }, { source_type: 'mail', has_documents: true }]);
  assert.doesNotMatch(JSON.stringify(reply), /last_ingested|brain report|\d{4}-\d\d-\d\dT/);
  assert.deepEqual(paths, ['/api/admin/brain/documents', '/api/admin/brain/freshness?status_only=1'], 'still two reads');
});

test('the health tool answers the question the owner asked, and the question never goes into an address', async t => {
  const f = await brain(t);
  for (const [question, expected, not] of [
    ['when did my bank last update', /^- Juniper Bank: last good check today at 11:53 AM\./m, /Gmail/],
    ['which bank accounts have months with no rows this year', /^- Juniper Bank Savings ending 5678: March to May and July to October\.$/m, /Gmail/],
    ['which email attachments could you not read', /^- "Statement November\.pdf" from Pat Example, December 20: locked with a password$/m, /Juniper/],
    ['how many files do i have', /^Your Brain has 1 file, from Google Drive\.$/m, /Juniper/],
  ]) {
    const paths = [], reply = await health(f, { question }, { paths });
    assert.match(reply.answer, expected, question);
    assert.doesNotMatch(reply.answer, not, question);
    assert.deepEqual(paths, ['/api/rag/think'], question);
  }
  // Something else in the box still gets the whole check, never an error.
  for (const question of ['hello there', 'what is my lease end date', '', null, 7]) assert.equal((await health(f, { question })).answer.slice(0, START.length), START);
});

test('an older Brain keeps its older reply, and a failed read is said next to what could be read', async t => {
  const f = await brain(t);
  const older = await health(f, {}, { older: true });
  assert.equal(older.answer, undefined);
  assert.equal(older.source_statuses.length, 6);
  assert.equal(older.rows.length, 2);
  f.control.failOn = /expected_refresh_seconds/;
  const failed = await health(f);
  assert.match(failed.answer, /^I could not check your email, calendar, files and other sources just now\. What is saved is still there\. Please ask again in a few minutes\.$/m);
  assert.match(failed.answer, /^- Juniper Bank: last good check today at 11:53 AM\./m);
  assert.doesNotMatch(failed.answer, /Nothing needs you|up to date/);
});

test('on the computer the plain question gets the same answer, whatever source the assistant guessed', async t => {
  const f = await brain(t);
  const straight = (await ask(f, 'when did my bank last update')).answer;
  assert.equal((await think(f, 'when did my bank last update')).answer, straight);
  assert.equal((await think(f, 'when did my bank last update', { source: 'mail' })).answer, straight, 'a guessed filter would have hidden the banks');
  assert.equal((await think(f, 'which bank accounts have months with no rows this year')).answer_kind, 'status', 'not handed to the money tools');
  // Money itself stays with the money tools, and so does the list of accounts with its balances.
  for (const q of ['how much did I spend from my bank accounts this year', 'show me all my bank accounts and when each one was last updated']) assert.match(JSON.stringify(await think(f, q)), /brain_money_query/, q);
});

test('the phone gives the same answer in one call', async t => {
  const f = await brain(t);
  for (const question of ['is everything loaded', 'is anythign stuck', 'when did my bank last update', 'which bank accounts have months with no rows this year', 'wich files couldnt you read', 'how many files do i have', 'when did my saguaro account last update']) {
    assert.equal(await asked(f, question), (await ask(f, question)).answer, question);
  }
});

test('a connection without money access gets no bank detail, and says so', async t => {
  const f = await brain(t);
  for (const read of [q => asked(f, q, 'technician'), q => think(f, q, {}, { profile: 'technician' }).then(reply => reply.answer ?? JSON.stringify(reply)),
    q => health(f, { question: q }, { profile: 'technician' }).then(reply => reply.answer)]) {
    const text = await read('is everything loaded');
    assert.match(text, /Bank details are not shown on this connection\./);
    assert.match(text, /Gmail is up to date\. Last good load today at 9:38 AM\./);
    assert.doesNotMatch(text, BANK_WORDS);
    for (const q of ['when did my bank last update', 'when did saguaro last update', 'when did my chase account last update', 'which bank accounts have empty months']) assert.doesNotMatch(await read(q), BANK_WORDS, q);
  }
  assert.doesNotMatch((await health(f, {}, { profile: 'technician' })).answer, BANK_WORDS);
});

test('a person with limited access and a limited connection get no status answer at all', async t => {
  const f = await brain(t), q = 'is anything missing';
  f.raw(`INSERT INTO grants(grant_id,display_name,capabilities,expires_at,created_at,created_by,scope_include,scope_exclude)
    VALUES ('g_zoned','Synthetic bookkeeper','["ask"]',NULL,?,'test','{"zones":["books"]}','[]')`, Date.now());
  const headers = await f.ownerHeaders({ grantId: 'g_zoned' });
  const zoned = await (await f.post('/api/rag/think', { q }, headers)).json();
  assert.equal(zoned.access?.principal, 'grant');
  assert.notEqual(zoned.answer_contract?.kind, 'status');
  assert.doesNotMatch(JSON.stringify(zoned), BANK_WORDS);
  const get = async (init, env = f.env) => (await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness?status_only=1', init), env, { waitUntil() {} })).json();
  assert.equal(Object.hasOwn(await get({ headers: { ...headers, [ZONE_HEADER]: 'America/Phoenix' } }), 'owner_report'), false);
  assert.equal(Object.hasOwn(await get({ headers: { 'X-Admin-Key': f.env.ADMIN_KEY } }), 'owner_report'), false, 'only when it is asked for');
  const limited = await f.worker.fetch(new Request('https://brain.invalid/api/rag/think', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': f.env.ADMIN_KEY },
    body: JSON.stringify({ q }) }), { ...f.env, [CONNECTOR_READ_SCOPE]: { sources: ['mail'] } }, { waitUntil() {} });
  assert.notEqual((await limited.json()).answer_contract?.kind, 'status');
});

test('the assistant reads the sentence that sends it here before its text is cut off', async t => {
  const f = await brain(t);
  // Claude Code keeps 4,096 characters of a server's instructions, claude.ai 2,048. The text about saved chats comes first.
  const seen = (text, limit, chats) => text.slice(0, limit - (text.startsWith('When prior chat') ? 0 : conversationInstructions({ ...chats, save: true }).length + 2));
  for (const [profile, tool] of [[undefined, 'call brain_health first.'], ['technician', 'call brain_health first.'], ['librarian', 'call brain_think first.']]) {
    const text = seen((await computer(f, profile ? { profile } : undefined)('initialize')).instructions, 4096, { local: true });
    for (const words of ['"Anything missing or stuck?"', '"is everything loaded?"', '"when did my bank last update?"', '"how many files do I have?"', '"which files could you not read?"', 'not this chat or computer', tool, 'Never guess or ask back.']) assert.ok(text.includes(words), words);
  }
  for (const scope of ['librarian', 'structured-contributor', 'technician']) {
    assert.ok(seen((await phone(f, scope)('initialize')).instructions, 2048).includes(OWNER_STATUS_SHORT), scope);
    assert.match((await phone(f, scope)('tools/list')).tools.find(tool => tool.name === 'ask').description, /^[^."]+\. "Anything missing or stuck\?".*send the question to ask\. .*"which email attachments could you not read\?"/);
  }
  // Other rules need the first characters too. On the phone 145 leave the first money rule in sight.
  assert.ok(ownerStatusInstruction('call brain_health first.').length <= 285 && OWNER_STATUS_SHORT.length <= 145);
  const tool = (await computer(f)('tools/list')).tools.find(row => row.name === 'brain_health');
  assert.match(tool.description, /^"Anything missing or stuck\?".*"which email attachments could you not read\?"/);
  assert.equal(tool.inputSchema.properties.question.type, 'string');
});

// ------------------------------------------------ names of unread files --

const receipt = (f, body) => f.post('/api/admin/brain/source-receipt', { source: 'drive', kind: 'drive', status: 'ready', run_id: 'run-' + JSON.stringify(body).length, metrics_version: 1, walk_complete: false,
  started_at: '2026-12-22T18:00:00.000Z', completed_at: '2026-12-22T18:10:00.000Z', docs_added: 0, docs_updated: 0, docs_unchanged: 1, docs_refused: 0, docs_failed: 0,
  unread_inputs: { version: 1, count: 2, reasons: { password_protected: 1, too_large: 1 }, retrying: 0, review: 2 }, ...body }, { 'X-Admin-Key': f.env.ADMIN_KEY });
const kept = f => f.rows("SELECT detail FROM source_events WHERE event='unread_names'").map(row => JSON.parse(row.detail));

test('a load may send the names of what it could not read; the newest list replaces the one before', async t => {
  const f = await brain(t);
  const first = [{ name: 'Lease 2024.pdf', reason: 'password_protected', at: '2026-12-22T18:05:00Z' }, { name: 'Drone video.mov', reason: 'too_large' }];
  assert.equal((await receipt(f, { unread_names: first })).status, 200);
  assert.deepEqual(kept(f), [[{ name: 'Lease 2024.pdf', reason: 'password_protected', at: '2026-12-22T18:05:00.000Z' }, { name: 'Drone video.mov', reason: 'too_large', at: null }]]);
  assert.match((await ask(f, 'wich files couldnt you read')).answer, /They are:\n- "Lease 2024\.pdf": locked with a password\n- "Drone video\.mov": too big/);
  // A loader that does not know names yet changes nothing about them.
  assert.equal((await receipt(f, {})).status, 200);
  assert.equal(kept(f).length, 1);
  assert.equal((await receipt(f, { unread_names: [{ name: 'Tax return.pdf', reason: 'scan' }] })).status, 200);
  assert.deepEqual(kept(f).map(names => names.map(row => row.name)), [['Tax return.pdf']]);
  assert.equal((await receipt(f, { unread_names: [] })).status, 200);
  assert.deepEqual(kept(f), [], 'nothing unread any more, no name left behind');
});

test('names are cleaned before they are saved, and a list that is not a list is refused', async t => {
  const f = await brain(t);
  assert.equal((await receipt(f, { unread_names: [{ name: 'a\u0000b\u202Egnp.exe\n' + 'x'.repeat(400) + '.pdf', reason: 'partial' }, { name: '\u200b \n', reason: 'scan' }] })).status, 200);
  const [names] = kept(f);
  assert.equal(names.length, 1, 'a name with nothing in it is no name');
  assert.equal([...names[0].name].length, 80);
  assert.match(names[0].name, /^a b gnp\.exe x+…x+\.pdf$/);
  for (const bad of ['Lease.pdf', { name: 'Lease.pdf' }, null, [null], ['Lease.pdf'], Array.from({ length: 11 }, () => ({ name: 'Lease.pdf', reason: 'scan' }))]) {
    assert.equal((await receipt(f, { unread_names: bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await receipt(f, { source: 'orders', kind: 'custom_api', unread_inputs: undefined, unread_names: [] })).status, 400, 'only for sources that read files');
  assert.equal(kept(f).length, 1, 'a refused receipt changed nothing');
  // A newer loader may know a reason this Brain does not. Its good load still counts, and nothing extra is kept.
  assert.equal((await receipt(f, { unread_names: [{ name: 'Lease.pdf', reason: 'melted', at: 'soon', path: '/Users/pat/Private' }] })).status, 200);
  assert.deepEqual(kept(f), [[{ name: 'Lease.pdf', reason: null, at: null }]]);
  assert.match((await ask(f, 'which files could you not read')).answer, /^- "Lease\.pdf": could not be read$/m);
});

test('a forgotten source leaves no file names behind', async t => {
  const f = await brain(t);
  await receipt(f, { unread_names: [{ name: 'Lease 2024.pdf', reason: 'scan' }] });
  assert.equal(kept(f).length, 1);
  const forget = async body => (await f.post('/api/admin/brain/forget', { source: 'drive', ...body }, { 'X-Admin-Key': f.env.ADMIN_KEY })).json();
  const seen = await forget({});
  const gone = await forget({ confirm: true, preview_documents: seen.documents, preview_document_high_water: seen.document_high_water, preview_corpus_mutation_generation: seen.corpus_mutation_generation });
  assert.equal(gone.source_unregistered, true, JSON.stringify(gone));
  assert.deepEqual(kept(f), []);
});

test('the saved source check on a phone includes the five parts without a score', async t => {
  const f = await brain(t);
  const reply = await asked(f,'is everything loaded');
  assert.ok(reply.startsWith(START));
  for (const heading of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:'])
    assert.ok(reply.includes(heading),heading);
  assert.doesNotMatch(reply,/confidence/i);
});

test('the unread answer uses the same saved mail reasons and counts as the status answer', async t => {
  const morning = Date.parse('2026-12-24T14:05:00Z');
  const f = await ownerApp(t, { now: morning + 60 * 60_000 });
  f.source('gmail', 'gmail', { last_ingest_at: null, last_complete_sweep_at: null });
  const load = async (at, gmail_set_aside) => {
    const response = await f.post('/api/admin/brain/source-receipt', {
      source: 'gmail', kind: 'gmail', lane: 'incremental', run_id: 'mail-' + at, status: 'ready',
      started_at: new Date(at - 60_000).toISOString(), completed_at: new Date(at).toISOString(),
      walk_complete: true, provider_check_complete: true, files_seen: 1, docs_added: 1,
      docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, gmail_set_aside,
    }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  };
  const reasons = { message_private: 1, message_empty: 2, message_interrupted: 1, message_unconfirmed: 1,
    message_read_failed: 1, message_quality: 1 };
  await load(morning, reasons);
  const status = await f.tool('ask', { question: 'is my email up to date' });
  assert.match(status, /7 emails could not be read/);
  const unread = await f.tool('ask', { question: 'which email attachments could you not read' });
  for (const sentence of ['1 email set aside (held back for safety).', '2 emails set aside (no text in the email).',
    '1 email set aside (the check stopped early).', '1 email set aside (the saved copy could not be checked).',
    '1 email set aside (the email could not be fetched).', '1 email set aside (too little clear text).']) {
    assert.ok(status.includes(sentence), sentence);
    assert.ok(unread.includes(sentence), sentence);
  }
  assert.doesNotMatch(unread, /too big|damaged|not handed over|message_|confidence/i);
  await load(morning + 60_000, { message_oversize: 1, message_empty: 2 });
  const mixed = await f.tool('ask', { question: 'which email attachments could you not read' });
  assert.match(mixed, /1 email could not be loaded: too big\./);
  assert.match(mixed, /2 emails set aside \(no text in the email\)\./);
  assert.doesNotMatch(mixed, /3 emails could not be loaded|damaged|not handed over/);
});

for (const [unreadable, reasons, line] of [
  [613, { message_quality: 290 }, '290 emails set aside (too little clear text).'],
  [613, {}, 'The reasons were not recorded.'],
  [1, { attachment_unreadable: 1 }, '1 email set aside (an attachment could not be read).'],
  [1, { message_empty: 2 }, '2 emails set aside (no text in the email).'],
]) test('mail counts can overlap, unread=' + unreadable + ' reasons=' + JSON.stringify(reasons), async t => {
  const at = Date.parse('2026-12-24T14:05:00Z'), now = at + 60 * 60_000;
  const f = await ownerApp(t, { now });
  f.source('gmail', 'gmail', { last_ingest_at: null, last_complete_sweep_at: null });
  const response = await f.post('/api/admin/brain/source-receipt', {
    source: 'gmail', kind: 'gmail', lane: 'incremental', run_id: 'mail-' + at, status: 'ready',
    started_at: new Date(at - 60_000).toISOString(), completed_at: new Date(at).toISOString(),
    walk_complete: true, provider_check_complete: true, files_seen: 291, docs_added: 1,
    docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, gmail_set_aside: reasons,
    detail: 'gmail incremental sync completed; skipped=0; unreadable=' + unreadable + '; withheld_for_secrets=0',
  }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const row = (await freshnessReport(f.env, { now })).sources.find(s => s.name === 'gmail');
  const known = Object.values(reasons)[0] ?? 0;
  assert.equal(row.gmail_set_aside_count ?? 0, known);
  assert.equal(row.gmail_unreadable_count, unreadable);
  const status = await f.tool('ask', { question: 'is my email up to date' });
  const unread = await f.tool('ask', { question: 'which email attachments could you not read' });
  const overlap = known && known !== unreadable;
  const total = Math.max(known, unreadable);
  assert.ok(status.includes((overlap ? 'at least ' : '') + total + (total === 1 ? ' email' : ' emails') + ' could not be read'));
  for (const answer of [status, unread]) {
    assert.ok(answer.includes(line));
    if (overlap) {
      assert.ok(answer.includes('The last check counted ' + unreadable + (unreadable === 1 ? ' email' : ' emails') + ' it could not read.'));
      assert.match(answer, /may include the same emails/);
    }
    assert.doesNotMatch(answer, /\b(?:903|3) emails could not be read|Everything here is up to date|confidence/i);
  }
  if (reasons.attachment_unreadable) assert.doesNotMatch(unread, /No email attachment is marked as unread/);
});
