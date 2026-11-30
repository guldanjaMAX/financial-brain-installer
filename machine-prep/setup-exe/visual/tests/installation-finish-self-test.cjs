const assert = require('node:assert/strict');
const { test } = require('node:test');
const forms = require('../ui/setup-forms.js');
const { solo } = require('../ui/flow.json');

const run = '1'.repeat(32);
const operation = '2'.repeat(32);
const answerReceipt = '3'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed account costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', answerReceipt: null };

test('the Finish screen names each outstanding check and lets the owner open the Brain', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), finish);
  assert.equal(forms.viewKey(state), 'finish');
  const page = forms.render(state, solo);
  assert.match(page, /Your Brain is reachable/);
  assert.match(page, /First files are still loading\./);
  assert.match(page, /The first answer check is still loading\./);
  assert.match(page, /The Claude connection check is still loading\./);
  assert.doesNotMatch(page, /Your first answer is checked/);
  assert.match(page, /Open my Brain/);
});

test('an installation finish cannot claim an answer receipt the owner has not checked', () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), { ...finish, answerReceipt });
  assert.notEqual(forms.viewKey(state), 'finish');
});
