import test from 'node:test';
import assert from 'node:assert/strict';
import { scanEnvelope } from '../src/lib/secret-scan.js';
import { filterThinkCandidates } from '../src/lib/think-candidate-policy.js';

import { readFileSync } from 'node:fs';
import { APP_JS } from '../src/lib/app-assets.js';
test('the shipped app includes the current mail code pattern', () => {
  const source = readFileSync(new URL('../src/lib/secret-scan.js', import.meta.url), 'utf8');
  const pattern = source.match(/const mailCode = String\.raw`([^`]+)`/);
  assert.ok(pattern && APP_JS.includes(pattern[1]), 'rebuild the app after changing the shared mail code pattern');
});
const mail = (title, content) => ({ source_type: 'gmail', source_id: 'gmail:m1', title, content,
  metadata: { extracted_as: 'gmail' }, date_source: 'gmail_internal' });
test('an account code in bookkeeping mail keeps the mail readable', () => {
  for (const line of ['Record the warehouse rent under general ledger account code 6210.', 'Please use GL account code 6210 for the rent.',
    'Post it to expense account code 5010.', 'The account code is 6210 for repairs.', 'Account code: 6210', 'Use account code 621000 for this bill.',
    'Vendor: Oak Supply\nAccount code: RENT01\nVisit the portal to log in and pay this invoice.', '> Account code: 6210',
    'Please verify the amount and post it to account code 6210.', 'This one-time charge goes to account code 6210. The quote is valid for 30 days.',
    'Account code 6210 is right. The offer expires in January. Bank account verification is done.']) {
    const text = line + ' The bill is USD 980.';
    assert.equal(scanEnvelope(mail('Rent invoice', text)).shouldRefuse, false, line);
    const row = { source: 'gmail', snippet: text };
    assert.deepEqual(filterThinkCandidates([row]).rows, [row], line);
  }
  assert.equal(scanEnvelope(mail('Account code for the new rent', '6210')).shouldRefuse, false);
});
test('an account code used to sign in is still held back', () => {
  for (const line of ['Your account code is 482913.', 'Account code: 482913. It expires in 10 minutes.', 'To sign in, use account code 482913.',
    'Account code 482913. Do not share it with anyone.', 'Verify it is you. Account code: 482913', '482913 is your account code.',
    'Post the rent under GL account code 6210. Your account code is 482913.', 'Post the rent under GL account code 6210. Your login code: 482913',
    'Your account verification code is 482913'])
    assert.equal(scanEnvelope(mail('Rent invoice', line)).shouldRefuse, true, line);
});
const kept = {
  zoom: 'The lease is signed. Rent is $4,200 from January 1.\n\nJoin Zoom Meeting\nhttps://us02web.zoom.us/j/81234567890\nMeeting ID: 812 3456 7890\nPasscode: 482913\n',
  teams: 'Budget is $90,000.\nMicrosoft Teams meeting\nMeeting ID: 234 567 890 12\nPasscode: Ab3dE9\n',
  webex: 'Meeting number (access code): 2345 678 9012\nMeeting password: pXv3Kq29\nThe roof costs $12,000.',
  dial: 'Dial-in: 1-800-555-0100\nAccess code: 482913\nWe pay $900.',
  twice: 'Meeting ID: 812 3456 7890\nPasscode: 482913\n> Meeting ID: 812 3456 7891\n> Passcode: 482914\n',
  gate: 'The gate access code is 4412. The plumber invoice is $310.',
  wifi: 'Total paid $1,250. Wifi password: Beach2026house',
};
const refused = {
  otp: 'Your verification code is 482913. Do not share it.',
  passcode: 'Your one-time passcode is 482913',
  bare: 'Passcode: 482913\nThis expires in 10 minutes.',
  login: '482913 is your login code',
  password: 'Your temporary password: Spring2026!',
  access: 'Your account access code: 482913',
  both: 'Meeting ID: 812 3456 7890\nPasscode: 482913\n\nYour verification code is 111222',
};
for (const [name, text] of Object.entries(kept)) test(`keeps mail with a ${name} code`, () => {
  assert.equal(scanEnvelope(mail('Re: lease', text)).shouldRefuse, false);
  const row = { source: 'gmail', source_id: 'gmail:m1', title: 'Re: lease', snippet: text, date_source: 'gmail_internal' };
  assert.equal(filterThinkCandidates([row], { question: 'what is the rent?' }).rows.length, 1);
});
for (const [name, text] of Object.entries(refused)) test(`still refuses a sign-in value: ${name}`, () => {
  assert.equal(scanEnvelope(mail('Sign in', text)).shouldRefuse, true);
});

import { readMessage } from '../src/lib/cloud-gmail-reader.js';
import { outlookEnvelope } from '../src/lib/cloud-outlook-reader.js';

const invite = 'Join Zoom Meeting\nMeeting ID: 812 3456 7890\n';
const invitations = {
  forwarded: '----- Forwarded message -----\nSubject: Re: Meeting invitation\n' + invite + 'Password: welcome',
  quoted: '> Join Microsoft Teams Meeting\n> Meeting ID: 234 567 890\n> Passcode: 48a913',
  bridge: 'Conference bridge: +1 800 555 0100\nAccess code: 482913#',
  meet: 'Join with Google Meet\nDial-in: +1 800 555 0100\nPIN: 123 456 789#',
  german: 'An Zoom-Meeting teilnehmen\nMeeting-ID: 123 456\nPasscode: 482913',
  spanish: 'Unirse a la reunión de Zoom\nID de reunión: 123 456\nPassword: Uno2030',
  hotel: 'Hotel check-in instructions. Front door access code: 9184. Wi-Fi password: welcome',
  rental: 'Rental check-in\nLockbox passcode: 3167\nDoor security code: 482913',
  agenda: 'Review the account balance.\nMeeting ID: 123456\nPasscode: 123456',
  wireless: 'Wi‑Fi Password: welcome2026',
  combined: 'Garage passcode: 4412\nWiFi password: Room2026\n' + invite + 'Access code: 443322',
};
const credentials = {
  alpha: 'Temporary passcode: jasmine',
  zoomAccount: 'Your Zoom password: Spring2026!',
  bank: 'Bank notice. Your one-time code is 482913.',
  reset: 'Password reset code: 482913',
  letters: 'Account password: jasmine',
  second: 'Passcode: 123456\n\nYour account access code: 482913',
  another: 'Passcode: 123456\n\nPassword: jasmine',
  separate: 'Passcode: 123456\n\nPasscode: 482913\nThis expires in ten minutes.',
  order: 'Your one-time passcode is 482913.\nDoor passcode: 4412',
  reversed: '482913 is your verification code.',
  other: 'Wi-Fi password: Garden2026\nYour login code: 482913',
};
for (const label of ['one-time', 'temporary', 'verification', 'authentication', 'login', 'sign-in', 'reset', 'account', '2FA']) {
  for (const field of ['passcode', 'access code', 'password', 'code']) {
    credentials[label + ' ' + field] = 'Your ' + label + ' ' + field + ': 482913';
  }
}
for (const [name, body] of Object.entries(invitations)) test('keeps the complete invitation or arrival instructions for ' + name, () => {
  const row = { source: 'gmail', snippet: body };
  assert.deepEqual(filterThinkCandidates([row]).rows, [row]);
  assert.equal(scanEnvelope(mail('Details', body)).verdict, 'clean');
});
for (const [name, body] of Object.entries(credentials)) test('protects ' + name + ' even beside an invitation', () => {
  for (const content of [body, invite + body, '> ' + invite.replaceAll('\n', '\n> ') + body]) {
    const result = scanEnvelope(mail('Details', content));
    assert.ok(result.labels.includes('mail_authentication_value'));
    assert.equal(result.shouldRefuse, true);
    const filtered = filterThinkCandidates([{source: 'gmail', snippet: content}]);
    assert.equal(filtered.withheld?.examined_count, 1);
    assert.equal(filtered.rows.length, 0);
  }
});

test('HTML mail read in the cloud keeps the invitation and still screens a sign-in value', async () => {
  for (const auth of [false,true]) {
    let reads = 0;
    const html = '<p>Join Zoom Meeting</p><p>Meeting ID: 123 456</p><b>' +
      (auth ? 'One-time ' : '') + 'Passcode:</b>&nbsp;482913';
    const result = await readMessage('abc123', { accessToken:'synthetic', transport:async () => {
      reads++;
      return Response.json({ id:'abc123', threadId:'thread1', labelIds:['INBOX'],
        payload:{ mimeType:'text/html', body:{data:Buffer.from(html).toString('base64url')} } });
    } });
    assert.equal(reads,1);
    assert.equal(result.outcome,'ok');
    assert.match(result.envelope.content,/Passcode:\s+482913/);
    assert.equal(scanEnvelope(result.envelope).shouldRefuse,auth);
  }
});

test('ordinary Outlook invitations and saved calls stay readable under their own source types', async () => {
  const outlook = await outlookEnvelope({id:'synthetic', subject:'Budget', body:{contentType:'text',content:kept.zoom}}, []);
  assert.match(outlook.content,/Meeting ID/);
  for (const row of [outlook, {source_type:'zoom',content:kept.zoom}, {source_type:'granola',content:kept.zoom}]) {
    assert.equal(scanEnvelope(row).shouldRefuse,false);
    const selected = filterThinkCandidates([{source:row.source_type,snippet:row.content}]);
    assert.equal(selected.rows.length,1);
    const unsafe = scanEnvelope({...row,content:row.content + '\n' + ['sk','proj','A7'.repeat(20)].join('-')});
    assert.ok(unsafe.labels.length);
    assert.equal(unsafe.shouldRefuse,true);
  }
});

import { extractEmailAttachments } from '../src/lib/email-attachments.js';
test('the shared attachment reader checks the full text even for a named mailbox', async () => {
  const parts = [kept.zoom, invite + credentials.bank].map((body, i) => ({
    filename: 'notice.txt', mimeType:'text/plain', mimePartPath:'1.'+(i+1), content:Buffer.from(body),
  }));
  const files = await extractEmailAttachments(parts, {sourceName:'inbox',messageId:'fixture'});
  assert.equal(files.length,2);
  assert.deepEqual(files.map(file => file.status),['extracted','credential_withheld']);
  assert.match(files[0].envelope.content,/lease is signed/);
  assert.ok(!files[1].envelope.content.includes('482913'));
});

test('a standalone alphabetic password is still withheld outside an invitation', () => {
  const result = scanEnvelope(mail('Details','Password: jasmine'));
  assert.ok(result.labels.includes('mail_authentication_value'));
  assert.equal(result.shouldRefuse,true);
});
