'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const forms = require('../ui/setup-forms.js');

function replay(path, alternate) {
  assert.ok(path, 'run stage-one-self-test.ps1 and supply its page-frames.json');
  const frames = JSON.parse(readFileSync(path, 'utf8'));
  const expected = ['setup.welcome', 'choices.review', 'windows.ready', 'cloudflare.account', 'cloudflare.paid',
    'creation.approve', 'smoke.approve', 'host.approve', 'passkey.choice',
    ...(alternate ? ['passkey.start'] : []), 'connection.preview', 'connection.replace'];
  const reached = [];
  let state = forms.initial();
  let flow;
  for (const frame of frames) {
    let message = frame;
    if (frame.type === 'boot') {
      ({ flow, ...message } = frame);
    } else if (frame.type === 'ui-ready') {
      assert.deepEqual(state.outbox, frame);
      continue;
    } else if (frame.type === 'folder-select') {
      message = { ...frame, type: 'pick-folder' };
    } else if (frame.type === 'reply') {
      assert.equal(forms.viewKey(state), frame.key);
      const html = forms.render(state, flow.solo);
      assert.match(html, /id="screen-title"/);
      assert.ok(html.includes('data-action="' + frame.action + '"'), frame.key);
      message = { ...frame, type: 'submit' };
    }
    state = forms.reduce(state, message);
    assert.equal(state.fault, null, frame.type + ' ' + (frame.key ?? ''));
    if (['collect', 'reply', 'provider-open', 'folder-select'].includes(frame.type)) assert.deepEqual(state.outbox, frame);
    if (frame.type === 'prompt') reached.push(frame.key);
  }
  assert.deepEqual(reached, expected);
  assert.equal(state.approvedChoices.displayName, 'Fixture owner');
  assert.equal(state.approvedChoices.slug, 'fixture-short');
  assert.equal(state.approvedChoices.ocr, alternate);
  assert.equal(state.approvedChoices.answerModel, alternate ? 'paid-requested' : 'built-in');
  if (alternate) {
    assert.equal(state.approvedChoices.folderSelection.mode, 'skip');
    assert.equal(state.selectedFolder, null);
  } else {
    assert.equal(state.approvedChoices.folderSelection.selectionId, state.selectedFolder.selectionId);
  }
  assert.equal(state.pending, null);
}

test('native defer-passkey frames drive the visual forms and exact replies',
  () => replay(process.env.SETUP_STAGE_ONE_FRAMES, false));
test('native passkey-now frames preserve explicit paid, OCR and no-folder choices',
  () => replay(process.env.SETUP_STAGE_ONE_FRAMES_ALT, true));
