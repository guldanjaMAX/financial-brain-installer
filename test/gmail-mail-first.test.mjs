import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const ids = n => Array.from({length:n}, (_, i) => 'entry-' + i);
// One request can carry the files of several mails, so time is counted by file.
const filesIn = docs => docs.filter(doc => doc.source_id.includes('#mime')).length;
function mailbox(f, parts) {
  f.options = { ingestNowMs: () => NOW, ingestDeadlineAt: NOW + 1800000, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    listHistory: async () => ({ ids:f.ids, deletedIds:f.deleted || [], historyId:f.marker, hasMore:f.hasMore }),
    listMessagePage: async (_, opts) => opts.query.includes('has:attachment')
      ? {ids:[], nextPageToken:null} : f.page(opts),
    messagePolicy: async (_, id) => { f.policyReads.push(id); return f.policy(id); },
    toEnvelope: async (_, id, options) => {
      f.reads.push(id);
      return read(parts(id), { id, ...options });
    },
  }};
}

test('busy MIME mail cannot stop later bodies, deletion review or the history marker', async () => fixture(async f => {
  f.ids = ids(15);
  f.deleted = ['gone'];
  f.stored.add('gmail:gone');
  mailbox(f, () => [csv]);
  const run = await f.once();
  assert.ok(f.reads.includes('entry-12'), 'the old stopping point was reached');
  assert.ifError(run.error);
  assert.deepEqual(f.calls.flat().slice(0,15), f.ids, 'all bodies precede child work');
  assert.equal(Object.keys(run.state.done).length, 15);
  assert.equal(run.state.history_id, 'next');
  assert.equal(run.state.gmail_batch_window, undefined);
  assert.ok(f.previews && f.selectors.some(x => JSON.stringify(x).includes('gone')));
}));

test('a child write interruption leaves accepted mail and the following message settled', async () => fixture(async f => {
  f.ids = ids(2);
  mailbox(f, () => [csv]);
  const send = f.respond;
  let failures = 0;
  f.respond = docs => {
    if (docs.some(d => d.source_id.includes('#mime'))) { failures++; throw new Error('offline interruption'); }
    return send(docs);
  };
  const run = await f.once();
  assert.ok(failures > 0);
  assert.ifError(run.error);
  assert.equal(run.state.history_id, 'next');
  assert.equal(Object.keys(run.state.done).length, 2);
  assert.equal(run.state.gmail_attachment_messages['gmail:entry-0'].pending, true);
  assert.equal(run.receipt.docs_failed, 0);
}));

for (const interrupted of [false, true]) test('23 hours, 180 new messages and 90 files' +
    (interrupted ? ' across a listing cutoff' : ''), async () => fixture(async f => {
  const fresh = ids(180);
  const inbox = [...fresh, 'saved', 'outside'];
  const tokens = [];
  const state = f.state();
  state.done['gmail:saved'] = 'earlier';
  state.gmail_last_batch_at = new Date(NOW - 23 * 3600000).toISOString();
  f.setState(state);
  mailbox(f, id => fresh.indexOf(id) % 2 ? [] : [csv]);
  let time = NOW;
  f.options.dailyRecent = true;
  f.options.ingestNowMs = () => time;
  f.page = ({pageToken, pageSize}) => {
    assert.equal(pageSize, 50);
    tokens.push(pageToken);
    if (interrupted && tokens.length === 2) time += 900001;
    const start = Number(pageToken);
    return { ids:inbox.slice(start, start + 50), nextPageToken:String(start + 50) };
  };
  let run = await f.once();
  assert.ifError(run.error);
  assert.ok(tokens.length > 1, 'the first page was full and a second was needed');
  if (interrupted) {
    assert.equal(run.state.gmail_recent_page.token, '100');
    assert.equal(run.state.gmail_recent_window.remaining_ids.length, 100);
    time += 86400000;
    f.options.ingestDeadlineAt = time + 1800000;
    run = await f.once();
    assert.ifError(run.error);
  }
  assert.ok(tokens.includes('150'));
  assert.deepEqual(f.calls.flat().filter(x => !x.includes('#mime')), fresh);
  assert.equal(run.state.history_id, 'prior');
  assert.equal(run.state.gmail_recent_window, undefined);
  assert.equal(run.state.gmail_recent_page, undefined);
  assert.equal(f.policyReads.includes('outside'), false);
  assert.equal(Object.values(run.state.gmail_attachment_messages).filter(x => x.outcomes.length).length, 90);
  assert.equal(new Set(f.calls.flat().filter(x => x.includes('#mime'))).size,90);
}));

test('private MIME queue is newest first, capped and refills across a restart from the next part', async () => {
  const { deferGmailChildren, runWaitingGmailAttachments } = await import('../operations/gmail-attachments.mjs');
  let state = {};
  for (let i = 0; i < 260; i++) {
    const id = 'm' + i;
    deferGmailChildren(state, 'gmail:' + id, {
      envelope:{ source_id:id, occurred_at:new Date(NOW + i).toISOString() }, version:'v',
      attachments:['1.2','1.3'].map(mime_part_path => ({mime_part_path, filename:'private.csv', status:'waiting'})),
    });
  }
  assert.equal(Object.keys(state.gmail_attachment_messages).length, 260);
  assert.equal(state.gmail_attachment_queue.length, 512);
  assert.deepEqual(state.gmail_attachment_queue.slice(0,2), [{id:'m259',part:'1.2'},{id:'m259',part:'1.3'}]);
  assert.deepEqual(state.gmail_attachment_next, {id:'m3',part:'1.2'});
  state = structuredClone(state);
  const checked = [];
  await runWaitingGmailAttachments({state, sourceName:'gmail', now:()=>NOW, deadlineAt:NOW+60000,
    budget:{left:1000}, justInvalidated:new Set(), yielded:()=>checked.length >= 2, assertOwned(){}, save(){},
    isOwnerRemoved:async id=>{checked.push(id); return true;},
    read:async()=>assert.fail('removed mail must stay removed')});
  assert.deepEqual(checked, ['m259','m258']);
  assert.deepEqual(state.gmail_attachment_queue.at(-1), {id:'m2',part:'1.3'});
  assert.deepEqual(state.gmail_attachment_next, {id:'m1',part:'1.2'});
  assert.doesNotMatch(JSON.stringify(state), /private\.csv/);
});

test('structured Gmail rejects unreadable descriptors before download and time replaces file count', async () => {
  const { toEnvelope } = await import('../connectors/gmail.mjs');
  const calls = [];
  const descriptor = (filename,mimeType,size,attachmentId) => ({filename,mimeType,body:{size,attachmentId}});
  const parts = [{mimeType:'text/plain',body:{data:Buffer.from('Synthetic mail about an orchard harvest.').toString('base64url')}},
    descriptor('a.zip','application/zip',100,'zip'),
    {...descriptor('b.png','image/png',100,'inline'),headers:[{name:'Content-Disposition',value:'inline'}]},
    descriptor('c.pdf','image/png',100,'mismatch'),
    descriptor('d.csv','text/csv',8388609,'large'),
    ...ids(15).map(id=>descriptor('table.csv','text/csv',csv.bytes.length,id))];
  const fetchImpl = async url => {
    const request = new URL(url);
    calls.push(request.searchParams.get('format') || request.pathname.split('/').at(-1));
    if (request.pathname.includes('/attachments/')) return Response.json({data:csv.bytes.toString('base64url'),size:csv.bytes.length});
    return Response.json({id:'mail',historyId:'version',labelIds:['INBOX'],internalDate:String(NOW),
      payload:{mimeType:'multipart/mixed',headers:[{name:'Subject',value:'Synthetic orchard'}],parts}});
  };
  const get = budget => toEnvelope(async()=>'synthetic', 'mail', {sourceName:'gmail',attachmentBudget:budget},{fetchImpl});
  const first = await get({defer:true});
  assert.deepEqual(calls,['full']);
  assert.match(first.envelope.content,/orchard harvest/);
  assert.deepEqual(first.attachments.slice(0,4).map(x=>x.status),['unsupported','inline_excluded','type_mismatch','file_limit']);
  assert.equal(first.attachments.filter(x=>x.status==='waiting').length,15);
  const result = await get({expired:()=>false});
  assert.deepEqual(calls,['full','full',...ids(15)]);
  assert.equal(result.attachments.filter(x=>x.status==='extracted').length,15);
  assert.equal(result.attachments.at(-1).envelope.source_id,'mail#mime1.20');
  const cut = await get({expired:()=>calls.length>=20});
  assert.equal(cut.attachmentsPending,true);
  assert.equal(cut.attachments.filter(x=>x.status==='extracted').length,2);
});

test('an early mail finish gives new files at least a minute and the remaining time', async () => fixture(async f => {
  f.ids = ids(18);
  let time = NOW;
  mailbox(f, () => [csv]);
  f.options.ingestNowMs = () => time;
  const send = f.respond;
  f.respond = docs => {
    time += 20000 * filesIn(docs);
    return send(docs);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(f.calls.flat().filter(x=>x.includes('#mime')).length,18);
  assert.equal(time - NOW, 360000);
  assert.equal(run.state.gmail_attachment_queue.length,0);
}));

test('unclassified Gmail stop survives the daily log and help projection without exception text', async t => {
  const { dailyFixture } = await import('./helpers/gmail-batch-fixture.mjs');
  const { appendDailySourceFailure, readDailyObservation } = await import('../operations/daily-refresh-observation.mjs');
  const { buildHelpEvidence, collectLocalHelpEvidence, validHelpEvidence } = await import('../help-evidence.mjs');
  const { collectHelpBundle } = await import('../help-bundle-data.mjs');
  const { dirname } = await import('node:path');
  t.mock.timers.enable({apis:['Date'],now:NOW});
  await fixture(async f => {
    const home = dirname(f.manifestPath), identity = {id:'v1-synthetic'};
    const issue = Object.assign(new TypeError('forbidden marker'),{code:'BAD_LOCAL_STATE'});
    issue.stack = 'TypeError: forbidden marker\n    at other (file:///private/brain.mjs:23:7)\n' +
      '    at handler (' + new URL('../operations/gmail-attachments.mjs',import.meta.url).href + ':132:17)\n' +
      '    at later (' + new URL('../brain.mjs',import.meta.url).href + ':5:7)';
    f.history = () => { throw issue; };
    const daily = await dailyFixture(f, {now:NOW}, {writeFailureLog:record=>appendDailySourceFailure(identity,record,{home})});
    assert.equal(f.historyReads,1);
    const issues = readDailyObservation(identity,{home}).source_failures;
    assert.ok(issues?.length);
    const expected = {class_name:'TypeError',code:'BAD_LOCAL_STATE',file:'gmail-attachments.mjs',line:132};
    assert.deepEqual(issues[0].gmail_stop,expected);
    const checkup = collectLocalHelpEvidence({manifestPath:f.manifestPath, home, now:NOW,
      checkup:{sources:[{name:'gmail',kind:'gmail',state:'broken'}]},daily:{reasonEvidence:{issues}}});
    const text = buildHelpEvidence(checkup,NOW);
    assert.match(text,/TypeError.*BAD_LOCAL_STATE.*gmail-attachments\.mjs:132/);
    assert.ok(validHelpEvidence(text));
    assert.equal(validHelpEvidence(text.replace('BAD_LOCAL_STATE','bad1')),false);
    assert.deepEqual(collectHelpBundle(checkup,NOW).sources[0].gmail_stop,expected);
    assert.doesNotMatch(JSON.stringify([issues,daily,text]),/forbidden marker|file:\/\/|private\/brain/);
  });
});

test('Gmail exception data cannot smuggle message lines, paths or arbitrary class labels', async () => {
  const { gmailStopEvidence } = await import('../operations/gmail-failure.mjs');
  const line = '\n    at spoof (' + new URL('../brain.mjs',import.meta.url).href + ':777:1)';
  for (const code of ['ab','A'.repeat(49),'PRIVATE-KEY','BAD_1','ABC\n',{},null]) {
    const error = Object.assign(new RangeError('unsafe' + line), {code,name:'private-name'});
    assert.ok(error.stack.includes('777:1'));
    assert.deepEqual(gmailStopEvidence(error),{gmail_stop:{class_name:'RangeError'}});
  }
  const hostile = {name:'provider-private',message:'secret',stack:'no',code:'bad-token'};
  assert.deepEqual(gmailStopEvidence(hostile),{});
});

test('an older website skips the two Gmail help lines and does not turn the note down', async () => {
  const { gmailAttachmentLine, gmailStopLine, validHelpEvidence } = await import('../help-intake-contract.mjs');
  const lines = [
    gmailAttachmentLine(1,{read:1234567,waiting:98765,cannot_read:12345,reasons:{credential_withheld:12345}}),
    gmailStopLine(2,{class_name:'SourceIngestLockError',code:'source_ingest_lock_lost',file:'gmail-refresh-bridge.mjs',line:43210}),
    gmailStopLine(3,{class_name:'TypeError',code:'a_code_with_more_than_that',file:'brain.mjs',line:7}),
  ];
  assert.deepEqual(lines,[
    'Source 1 gmail_attachments: read 1,234,567; waiting 98,765; cannot be read 12,345; credential_withheld 12,345',
    'Source 2 gmail_stop: SourceIngestLockError source_ingest_lock_lost gmail-refresh-bridge.mjs:43,210',
    'Source 3 gmail_stop: TypeError - brain.mjs:7',
  ]);
  // What help-intake-grading.mjs on the website asks of a line that it does not know.
  const field = /^[A-Za-z][A-Za-z _-]{0,60}(?: [1-9]\d{0,5})?(?: [a-z_]+)?: /u;
  const looksPrivate = /\d(?:[\s().-]*\d){4,}|[\p{L}\p{N}_+/-]{24,}/u;
  for (const line of lines) {
    assert.ok(validHelpEvidence(line),line);
    assert.ok(field.test(line) && !looksPrivate.test(line),line);
  }
  for (const forged of ['Source 1 gmail_attachments: read 1234; waiting 0; cannot be read 0',
    'Source 1 gmail_attachments: read 1; waiting 0; cannot be read 1; private_name 1',
    'Source 1 gmail_stop: TypeError - private.mjs:1','Source 1 gmail_stop: PrivateName - brain.mjs:1',
    'Source 1 gmail_stop: TypeError - brain.mjs:0']) assert.equal(validHelpEvidence(forged),false,forged);
});

test('older files start while history remains and include the whole owner period', async () => fixture(async f => {
  f.ids = ['new'];
  f.hasMore = true;
  mailbox(f, id => id === 'new' ? [] : [csv]);
  const pages = [];
  f.options.gmail.listMessagePage = async (_, opts) => {
    pages.push(opts.query);
    return {ids:['ancient'],nextPageToken:null};
  };
  const get = f.options.gmail.toEnvelope;
  f.options.gmail.toEnvelope = async (...args) => {
    const result = await get(...args);
    if (args[1] === 'ancient') result.envelope.occurred_at = '2014-06-03T00:00:00.000Z';
    return result;
  };
  const result = await f.once();
  assert.ifError(result.error);
  assert.equal(result.state.history_id,'next');
  assert.ok(f.remoteParts.has('new'));
  assert.equal(pages.length,1);
  assert.equal(result.state.gmail_attachment_backfill.lower_ms,0);
  assert.ok(f.remoteParts.has('ancient#mime1.2'));
  assert.equal(result.state.done['gmail:ancient'],undefined);
}));

test('120 minute attachment-only pass resumes its page and leaves body checkpoints parked', async () => fixture(async f => {
  const initial = f.state();
  initial.gmail_owner_removals = {'gmail:outside':'explicit_deletion'};
  initial.gmail_recovery = {anchor_history_id:'parked'};
  initial.done = {'gmail:prior':'v'};
  f.setState(initial);
  const pages = [], owner = [];
  let clock = NOW;
  mailbox(f, () => [csv]);
  f.options.ingestNowMs = () => clock;
  delete f.options.ingestDeadlineAt;
  f.options.listOwnerRemovedFamilies = async ({uids}) => {
    owner.push(...uids);
    return new Set(uids.filter(x=>x==='gmail:entry-2'));
  };
  f.options.gmail.listMessagePage = async (_, {pageToken,opts}) => {
    pages.push(pageToken);
    assert.equal(opts.deadlineAt,clock + 7200000);
    return pageToken ? {ids:['last'],nextPageToken:null} : {ids:ids(15),nextPageToken:'more'};
  };
  const send = f.respond;
  // Leave time for current readback. Stop immediately after the first
  // confirmed group, not between a write and its proof.
  f.respond = docs => { if (f.calls.length===1) clock+=7199900; return send(docs); };
  f.beforeSave = state => {
    if (state.gmail_attachment_backfill?.remaining_ids.length === 7 && clock === NOW + 7199900) clock+=100;
  };
  const flags = {'attachments-only':true,'max-minutes':'120'};
  const first = await f.once(flags);
  assert.ifError(first.error);
  assert.equal(first.state.gmail_attachment_backfill.remaining_ids.length,7);
  const second = await f.once(flags);
  assert.ifError(second.error);
  assert.equal(second.state.gmail_attachment_backfill.complete,true);
  assert.deepEqual(pages,[null,'more']);
  assert.equal(owner.length,16);
  assert.deepEqual(f.receipts, [], 'a file-only pass cannot supersede the daily mail check');
  assert.equal(f.reads.includes('entry-2'),false);
  assert.equal(new Set(f.calls.flat()).size,15);
  assert.equal(f.calls.flat().length,15);
  assert.ok(f.calls.flat().every(x=>x.endsWith('#mime1.2')));
  for (const key of ['history_id','done','gmail_owner_removals','gmail_recovery']) assert.deepEqual(second.state[key],initial[key]);
  assert.equal(f.forgotten,0);
}));

test('historical share is available even when bodies cannot finish a window', async () => fixture(async f => {
  let clock = NOW;
  f.ids = ids(2);
  mailbox(f, id=>id==='old' ? [csv] : []);
  f.options.ingestNowMs = () => clock;
  const deadlines = [];
  f.options.gmail.listMessagePage = async (_, opts) => {
    deadlines.push(opts.opts.deadlineAt - clock);
    return {ids:['old'],nextPageToken:null};
  };
  const send = f.respond;
  f.respond = docs => { if (f.calls.length===1) clock += 1530001; return send(docs); };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(deadlines,[90000]);
  assert.ok(f.remoteParts.has('old#mime1.2'));
  assert.deepEqual(run.state.gmail_batch_window.remaining_ids,['entry-1']);
  assert.equal(run.state.history_id,'prior');
}));

test('attachments-only validation runs before any source opens',async () => fixture(async f => {
  for (const invalid of [{'max-minutes':'721'},{'max-minutes':'0'},{'max-minutes':'1.5'},{from:'drive'},{reset:true},{'apply-removals':'x'},{'dry-run':true}]) {
    const run = await f.once({'attachments-only':true,...invalid});
    assert.match(run.error?.message,/--attachments-only/);
    assert.equal(f.receipts.length,0);
  }
}));

test('health and help expose only attachment counts and closed reasons even for a large checkpoint',async () => fixture(async f=>{
  const { localUnreadInputHealth } = await import('../brain.mjs');
  const { collectLocalHelpEvidence, buildHelpEvidence, validHelpEvidence } = await import('../help-evidence.mjs');
  const { collectHelpBundle } = await import('../help-bundle-data.mjs');
  const { dirname } = await import('node:path');
  const state = f.state();
  state.padding = 'x'.repeat(2100000);
  f.setState(state);
  f.ids = ['readable','delayed','ignored'];
  mailbox(f,id=>id==='ignored' ? [{...csv,name:'private.zip',mime:'application/zip'},
    {...csv,name:'private.pdf',mime:'image/jpeg'}] : [csv]);
  const send = f.respond;
  let stopped = false;
  f.respond = docs => {
    if (docs.some(doc => doc.source_id === 'delayed#mime1.2')) { stopped = true; throw new Error('synthetic'); }
    return send(docs);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.ok(stopped && f.remoteParts.has('readable#mime1.2'));
  assert.equal(run.receipt.docs_failed,0);
  assert.equal(run.state.history_id,'next');
  const health = localUnreadInputHealth(f.manifestPath).join(' ');
  const checkup = collectLocalHelpEvidence({manifestPath:f.manifestPath,home:dirname(f.manifestPath),now:NOW,
    checkup:{sources:[{name:'gmail',kind:'gmail',state:'ok'}]}});
  const note = buildHelpEvidence(checkup,NOW);
  assert.match(note,/attachments.*read 1.*waiting 1.*cannot be read 2.*unsupported 1.*type_mismatch 1/i);
  // The page has the number of attachments that could not be read. A second one here, by email or with pictures in the text, would not match it.
  assert.ok(health.includes('Gmail attachments: 1 read, 1 waiting.'), health);
  assert.ok(health.includes('Some email attachments could not be read. Ask your Brain: "Which attachments could you not read?"'), health);
  assert.doesNotMatch(health,/not read: |emails? with/i);
  for (const text of [health,note]) assert.doesNotMatch(text,/private\.zip|delayed|private\.pdf|#mime/);
  assert.doesNotMatch(health,/failed|needs you|type_mismatch/i);
  assert.ok(validHelpEvidence(note));
  assert.equal(validHelpEvidence(note.replace('type_mismatch','malicious')),false);
  assert.deepEqual(collectHelpBundle(checkup,NOW).sources[0].gmail_attachments,
    {read:1,waiting:1,cannot_read:2,reasons:{unsupported:1,type_mismatch:1}});
}));

test('a separate body handle still saves text without downloading a sibling file', async () => {
  const {toEnvelope} = await import('../connectors/gmail.mjs');
  const bytes = Buffer.from('Synthetic body stored separately from the message.');
  const paths = [];
  const fetchImpl = async url => {
    paths.push(url.pathname);
    if (url.pathname.endsWith('/attachments/body')) return Response.json({data:bytes.toString('base64url'),size:bytes.length});
    return Response.json({id:'separate',labelIds:['INBOX'],payload:{mimeType:'multipart/mixed',parts:[
      {mimeType:'text/plain',body:{size:bytes.length,attachmentId:'body'}},
      {mimeType:'application/zip',filename:'archive.zip',body:{size:100,attachmentId:'skip'}}]}});
  };
  const result = await toEnvelope(async()=>'fixture','separate',{attachmentBudget:{defer:true}},{fetchImpl});
  assert.deepEqual(paths,['/gmail/v1/users/me/messages/separate','/gmail/v1/users/me/messages/separate/attachments/body']);
  assert.match(result.envelope.content,/Synthetic body stored separately/);
  assert.deepEqual(result.attachments,[{mime_part_path:'1.2',status:'unsupported'}]);
});

test('a mail says the same in every form that Gmail can send', async t => {
  const {toEnvelope} = await import('../connectors/gmail.mjs');
  const {mailForms, mailHeaders, textPart, filePart, mailPart, multipart} = await import('./helpers/gmail-mail-forms.mjs');
  const codes = {'’':0x92, '–':0x96, '€':0x80};
  const windows = text => Buffer.from([...text].map(x => codes[x] ?? x.charCodeAt(0)));
  const plain = 'The orchard report is ready. The harvest was 40 crates and the invoice is $1,250.00.';
  const accents = 'The café’s invoice for the harvest is €1,250.00 – please pay it before Friday.';
  const html = (text, ...rest) => textPart(text, 'utf-8', {type:'text/html', ...Object.assign({}, ...rest)});
  const japanese = 'これは果樹園の収穫に関する架空のメールです。';
  const mails = {
    'UTF-8': textPart(accents, 'utf-8'),
    'no character set, UTF-8 text': textPart(accents),
    'no character set, Windows text': textPart(accents, null, {bytes:windows(accents)}),
    'Windows text': textPart(accents, 'windows-1252', {bytes:windows(accents)}),
    'Windows text called ISO': textPart(accents, 'iso-8859-1', {bytes:windows(accents)}),
    'Windows text called ASCII': textPart(accents, 'us-ascii', {bytes:windows(accents)}),
    'a character set nobody knows': textPart(accents, 'unknown-8bit', {bytes:windows(accents)}),
    'a misspelled character set': textPart(plain, 'utf8mb4'),
    'Japanese': textPart(japanese, 'iso-2022-jp', {bytes:Buffer.from('GyRCJDMkbCRPMkw8eTFgJE48fTNPJEs0WCQ5JGsyTTZ1JE4lYSE8JWskRyQ5ISMbKEI=', 'base64')}),
    'UTF-16': textPart(plain, 'utf-16le', {bytes:Buffer.from(plain, 'utf16le')}),
    'folded lines': textPart('The orchard report \r\nis ready and the harvest \r\nwas 40 crates.\r\nRegards', 'utf-8', {params:'; format=flowed'}),
    'HTML only': html('<p>The orchard&#39;s harvest was 40 crates.</p><table><tr><td>Total</td><td>&#36;1,250.00</td></tr></table>'),
    'plain and HTML': multipart('alternative', textPart(accents, 'utf-8'), html('<p>' + accents + '</p>')),
    'HTML with a plain footer': multipart('mixed', html('<p>' + plain + '</p>'), textPart('This mail was checked by a synthetic scanner.', 'utf-8')),
    'text around a file': multipart('mixed', textPart(plain, 'utf-8'), filePart('report “Q4”; it is 50% café.pdf'),
      html('<p>One more line about the second orchard.</p>')),
    // A calendar entry and a mail report are parts that hold no file; the mail itself is whole.
    'an invitation': multipart('alternative', textPart(plain, 'utf-8'), html('<p>' + plain + '</p>'),
      {type:'text/calendar', params:'; method=REQUEST', bytes:Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')}),
    'a mail that came back': multipart('report', textPart(plain, 'utf-8'), {type:'message/delivery-status', bytes:Buffer.from('Action: failed\r\n')},
      mailPart(null, textPart('The older mail about the orchard.', 'utf-8'))),
  };
  for (const [name, mail] of Object.entries(mails)) await t.test(name, async () => {
    const forms = mailForms(mail);
    const see = async (answer, budget) => {
      const result = await toEnvelope(async () => 'synthetic', 'mail', {sourceName:'gmail', ...budget},
        {fetchImpl:async () => Response.json({id:'mail', historyId:'7', labelIds:['INBOX'], internalDate:String(NOW), ...answer})});
      assert.ok(result.envelope, result.skip?.reason);
      return [result.envelope.title, result.envelope.content, result.envelope.text_reliable, result.envelope.metadata, result.attachments];
    };
    const defer = {attachmentBudget:{defer:true}};
    const whole = await see({raw:forms.raw}, defer);
    assert.match(whole[1], /orchard|café|果樹園/);
    assert.equal(whole[2], true);
    assert.deepEqual(await see({payload:forms.sent}, defer), whole, 'the parts as they were sent');
    assert.deepEqual(await see({payload:forms.utf8}, defer), whole, 'the parts turned into UTF-8');
  });
  // What a comparison cannot show: a damaged byte costs one letter, and a mail
  // may have only a subject.
  const see = async (mail, headers) => (await toEnvelope(async () => 'synthetic', 'mail', {sourceName:'gmail', attachmentBudget:{defer:true}},
    {fetchImpl:async () => Response.json({id:'mail', labelIds:['INBOX'], payload:mailForms(mail, headers).sent})})).envelope ?? {};
  const damaged = Buffer.concat([Buffer.from(plain), Buffer.from([0x20, 0x92, 0x20]), Buffer.from('Regards')]);
  assert.match((await see(textPart(plain, 'utf-8', {bytes:damaged}))).content, /invoice is \$1,250\.00\. � Regards/);
  const subject = 'Please call me about the second orchard before Friday';
  assert.match((await see(textPart('', 'utf-8'), mailHeaders(subject))).content, new RegExp(subject));
  const sender = mailHeaders().map(([name, value]) => [name, name === 'From' ? 'Orchard: Billing <billing@example.invalid>' : value]);
  assert.match((await see(textPart(plain, 'utf-8'), sender)).content, /^From: Orchard: Billing <billing@example\.invalid>$/m);
});

test('a mail whose parts do not add up is read whole instead of being left out', async () => {
  const {toEnvelope} = await import('../connectors/gmail.mjs');
  const {mailForms, textPart, filePart, mailPart, multipart} = await import('./helpers/gmail-mail-forms.mjs');
  const words = textPart('The orchard report is ready and the harvest was 40 crates.', 'utf-8');
  const ordinary = mailForms(multipart('mixed', words, filePart('report.pdf')));
  // A long text has an address of its own, and what comes from there may not fit either.
  const apart = body => { delete body.data; body.attachmentId = 'text'; };
  // An attached mail can come without an address, and a Mac can mark the pair
  // of a file and its icon as one file: both would hide a file that can be read.
  const attached = mailForms(multipart('mixed', words, mailPart('report.eml', textPart('An older mail about the orchard.', 'utf-8'))));
  const pair = mailForms(multipart('mixed', words, {...multipart('appledouble', filePart('report.pdf', 'application/applefile'), filePart('report.pdf')), disposition:'attachment'}));
  for (const [change, text, forms = ordinary, files = [['1.2', 'waiting']]] of [[body => { body.size += 3; }], [body => { delete body.data; }], [body => { body.size = -1; }],
    [apart, {size:9, data:'c3ludGhldGlj'}], [apart, {size:9, data:'?'}], [apart, {}], [(body, payload) => { payload.parts.push(null); }],
    [(body, payload) => { payload.parts[0].mimeType = ''; }], [() => {}, null, attached], [() => {}, null, pair, [['1.2.1', 'type_mismatch'], ['1.2.2', 'waiting']]]]) {
    const payload = structuredClone(forms.sent), asked = [];
    change(payload.parts[0].body, payload);
    const fetchImpl = async url => {
      const form = new URL(url).searchParams.get('format');
      asked.push(form ?? 'text');
      if (!form) return Response.json(text);
      return Response.json({id:'mail', historyId:'7', labelIds:['INBOX'], ...(form === 'full' ? {payload} : {raw:forms.raw})});
    };
    const result = await toEnvelope(async () => 'synthetic', 'mail', {sourceName:'gmail', attachmentBudget:{defer:true}}, {fetchImpl});
    assert.deepEqual(asked, ['full', ...(text ? ['text'] : []), 'raw']);
    assert.match(result.envelope?.content ?? '', /Attachments: report\.(?:pdf|eml|pdf, report\.pdf)\n\nThe orchard report is ready/);
    assert.deepEqual(result.attachments, files.map(([mime_part_path, status]) => ({mime_part_path, status})));
    // A server that sends such parts whatever it is asked for ends the attempt.
    const stuck = await toEnvelope(async () => 'synthetic', 'mail', {sourceName:'gmail', attachmentBudget:{defer:true}},
      {fetchImpl:async url => Response.json(url.pathname.endsWith('/text') ? text : {id:'mail', labelIds:['INBOX'], payload})});
    assert.equal(stuck.unreadable_content, 'parse');
  }
  // A lost connection says nothing about the mail: the run hears of it.
  const payload = structuredClone(ordinary.sent);
  apart(payload.parts[0].body);
  await assert.rejects(toEnvelope(async () => 'synthetic', 'mail', {sourceName:'gmail', attachmentBudget:{defer:true}}, {attempts:1,
    fetchImpl:async url => {
      if (url.pathname.endsWith('/text')) throw new TypeError('synthetic connection lost');
      return Response.json({id:'mail', labelIds:['INBOX'], ...(url.searchParams.get('format') === 'full' ? {payload} : {raw:ordinary.raw})});
    }}), {reason:'networkError'});
});

test('attachment work cannot consume the time needed to preview owner removals', async () => fixture(async f => {
  f.ids = ['arrival'];
  f.deleted = ['gone'];
  f.stored.add('gmail:gone');
  mailbox(f, () => [csv]);
  const previews = [];
  const get = f.options.gmail.toEnvelope;
  f.options.gmail.toEnvelope = (...args) => {
    if (!args[2].attachmentBudget.defer) previews.push(f.previews);
    return get(...args);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(previews,[1]);
  assert.ok(f.selectors.some(x => JSON.stringify(x).includes('gone')));
}));

test('unused historical seconds return to new files even at the last daily window', async () => {
  for (const last of [false,true]) await fixture(async f => {
    let time = NOW;
    f.ids = ids(20);
    f.hasMore = last;
    mailbox(f, () => [csv]);
    f.options.gmailAttachmentTurn = {last};
    // The files need 200 seconds, and reading ends ten seconds before the run.
    f.options.ingestDeadlineAt = NOW + 210000;
    f.options.ingestNowMs = () => time;
    const send = f.respond;
    f.respond = docs => {
      time += 9999 * filesIn(docs);
      return send(docs);
    };
    let confirmed = 0;
    f.beforeSave = state => {
      const count = Object.keys(state.gmail_attachment_accepted_parts || {}).length;
      if (count > confirmed) { time += count - confirmed; confirmed=count; }
    };
    const run = await f.once();
    assert.ifError(run.error);
    assert.equal(confirmed,20);
    assert.equal(run.state.gmail_attachment_backfill.complete,true);
    assert.equal(f.calls.flat().filter(x=>x.includes('#mime')).length,20);
    assert.equal(time,NOW+200000);
    assert.equal(run.state.gmail_attachment_queue.length,0);
  });
});

test('a retryable attachment pause stops further requests without disturbing body coverage', async () => fixture(async f => {
  f.ids = ids(12);
  mailbox(f, () => [csv]);
  let attempts = 0;
  const get = f.options.gmail.toEnvelope;
  f.options.gmail.toEnvelope = (...args) => {
    if (!args[2].attachmentBudget.defer) {
      attempts++;
      throw Object.assign(new Error('synthetic quota'), {reason:'gmailQuotaWaitExhausted',retryable:true});
    }
    return get(...args);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(attempts,1);
  assert.equal(run.state.gmail_attachment_queue.length,12);
  assert.equal(run.state.history_id,'next');
  assert.equal(run.receipt.docs_failed,0);
}));

test('an item error cannot starve the entries behind a full attachment queue', async () => {
  const { deferGmailChildren, runWaitingGmailAttachments } = await import('../operations/gmail-attachments.mjs');
  const state = {};
  for (const [id, count] of [['first',513],['second',1]]) {
    deferGmailChildren(state,'gmail:'+id,{envelope:{source_id:id,occurred_at:new Date(NOW).toISOString()},
      version:'v',attachments:ids(count).map((_,i)=>({mime_part_path:'1.'+(i+2),status:'waiting'}))});
  }
  const checked = [];
  await runWaitingGmailAttachments({state,sourceName:'gmail',now:()=>NOW,deadlineAt:NOW+60000,
    budget:{},justInvalidated:new Set(),yielded:()=>false,assertOwned(){},save(){},
    isOwnerRemoved:async id=>{checked.push(id);return id==='second';},
    read:async()=>{throw new TypeError('synthetic item failure');}});
  assert.deepEqual(checked,['first','second']);
  assert.equal(state.gmail_attachment_queue.length,512);
  assert.deepEqual(state.gmail_attachment_next,{id:'first',part:'1.514'});
});

test('a mailbox walk reads mail without files once, also when it reviews what it stored', async () => fixture(async f => {
  const all = ids(40);
  mailbox(f, () => []);
  f.options.gmail.currentHistoryId = async () => f.marker;
  f.page = ({pageToken}) => {
    const start = Number(pageToken || 0);
    return {ids:all.slice(start,start + 20), nextPageToken:start + 20 < all.length ? String(start + 20) : null};
  };
  const state = f.state();
  delete state.history_id;
  f.setState(state);
  let run;
  for (let turn = 0; turn < 8 && !run?.state.history_id; turn++) { run = await f.once(); assert.ifError(run.error); }
  assert.equal(run.state.history_id,'next','the walk and its review are finished');
  assert.deepEqual([...new Set(f.policyReads)].sort(),[...all].sort(),'the review looked at every stored mail');
  assert.deepEqual([...f.reads].sort(),[...all].sort(),'and read no body a second time');
  assert.deepEqual(Object.keys(run.state.gmail_attachment_messages || {}),[],'no second list of the mailbox is kept');
}));

test('a cutoff between file write and proof keeps the exact id without a duplicate write', async () => fixture(async f => {
  let clock = NOW;
  mailbox(f, () => [csv]);
  f.options.ingestNowMs = () => clock;
  delete f.options.ingestDeadlineAt;
  f.options.gmail.listMessagePage = async () => ({ids:['older'],nextPageToken:null});
  const send = f.respond;
  f.respond = docs => { clock+=60000; return send(docs); };
  const flags = {'attachments-only':true,'max-minutes':'1'};
  const first = await f.once(flags);
  assert.ifError(first.error);
  assert.deepEqual(f.calls,[['older#mime1.2']]);
  assert.deepEqual(first.state.gmail_attachment_backfill.remaining_ids,['older']);
  const second = await f.once(flags);
  assert.ifError(second.error);
  assert.equal(second.state.gmail_attachment_backfill.complete,true);
  assert.equal(second.state.gmail_attachment_messages['gmail:older'].pending,false);
  assert.deepEqual(f.calls,[['older#mime1.2']]);
}));

test('a completed empty attachment inventory reports three zeros in health and help', async () => fixture(async f => {
  const { localUnreadInputHealth } = await import('../brain.mjs');
  const { collectLocalHelpEvidence, buildHelpEvidence } = await import('../help-evidence.mjs');
  const { dirname } = await import('node:path');
  f.ids = ['only-text'];
  mailbox(f,()=>[]);
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(run.state.gmail_attachment_backfill.complete,true);
  assert.deepEqual(f.calls,[['only-text']]);
  const checkup = collectLocalHelpEvidence({manifestPath:f.manifestPath,home:dirname(f.manifestPath),now:NOW,
    checkup:{sources:[{name:'gmail',kind:'gmail',state:'ok'}]}});
  assert.match(buildHelpEvidence(checkup,NOW),/attachments.*read 0.*waiting 0.*cannot be read 0/i);
  assert.ok(localUnreadInputHealth(f.manifestPath).includes('Gmail attachments: 0 read, 0 waiting.'));
}));

test('a fresh attachment deadline cannot take the reserved historical share', async () => fixture(async f => {
  let time = NOW;
  f.ids = ['recent'];
  f.hasMore = true;
  mailbox(f, () => [csv]);
  f.options.ingestNowMs = () => time;
  const deadlines = [];
  f.options.gmail.listMessagePage = async (_,opts) => {
    deadlines.push(opts.opts.deadlineAt-time);
    return {ids:['older'],nextPageToken:null};
  };
  const get = f.options.gmail.toEnvelope;
  f.options.gmail.toEnvelope = (...args) => {
    if (args[1] === 'recent' && !args[2].attachmentBudget.defer) {
      time += 180000;
      throw Object.assign(new Error('synthetic cutoff'),{reason:'requestDeadline'});
    }
    return get(...args);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(time,NOW+180000);
  assert.deepEqual(deadlines,[90000]);
  assert.deepEqual(f.calls,[['recent'],['older#mime1.2']]);
  assert.equal(run.state.history_id,'next');
  assert.equal(run.state.gmail_attachment_queue[0].id,'recent');
}));

test('a removal fingerprint covers the final attachment checkpoint and only that plan is printed', async () => fixture(async f => {
  const {removalDigest} = await import('../operations/ingest-removal-plan.mjs');
  f.ids = ['arrival'];
  f.deleted = ['gone'];
  f.stored.add('gmail:gone');
  f.previewTargets = ['gmail:gone'];
  mailbox(f, () => [csv]);
  const previews = [];
  const get = f.options.gmail.toEnvelope;
  f.options.gmail.toEnvelope = (...args) => {
    if (!args[2].attachmentBudget.defer) previews.push(f.previews);
    return get(...args);
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(previews,[1]);
  assert.deepEqual(f.calls,[['arrival'],['arrival#mime1.2']]);
  const {ingest_removal_plan:plan,...checkpoint} = run.state;
  assert.deepEqual(plan.targets,['gmail:gone']);
  assert.equal(plan.state,removalDigest(checkpoint));
  assert.equal(f.previews,2);
  assert.deepEqual([...run.output.matchAll(/--apply-removals ([a-f0-9]{64})/g)].map(x=>x[1]),[plan.fingerprint]);
}));
