'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const forms = require('../ui/setup-forms.js');

function replay(file, passkeyNow, pendingJourney = false) {
  assert.ok(file, 'run the native stage two fixture before replay');
  const frames = JSON.parse(readFileSync(file, 'utf8'));
  let state = forms.initial();
  let flow;
  let checkedAnswer = false;
  let accountScreens = 0;
  const cloudflareRecovery = [];
  const providers = [];
  const questions = [];
  for (const frame of frames) {
    let message = frame;
    if (frame.type === 'boot') ({flow, ...message} = frame);
    if (frame.type === 'ui-ready') {
      assert.deepEqual(state.outbox, frame);
      continue;
    }
    if (frame.type === 'folder-select') message = {...frame, type:'pick-folder'};
    if (frame.type === 'prompt') questions.push(frame.key);
    if (frame.type === 'view' && frame.key === 'cloudflare-open' && state.cloudflareIssue)
      cloudflareRecovery.push(state.cloudflareIssue);
    if (frame.type === 'operation-open') providers.push(frame.provider);
    if (frame.type === 'cloudflare-upgrade') {
      const markup = forms.render(state, flow.solo);
      assert.match(markup, /Upgrade in Cloudflare/);
      assert.deepEqual(forms.actionMessage(state, 'upgrade'), frame);
      assert.equal(state.paid, null);
      assert.equal(forms.reduce(state, {...frame, request:'0'.repeat(32)}).outbox, null);
    }
    if (frame.type === 'reply') {
      assert.equal(forms.viewKey(state), frame.key);
      const markup = forms.render(state, flow.solo);
      assert.ok(markup.includes('data-action="' + frame.action + '"'), frame.key);
      if (frame.key === 'cloudflare.account') {
        ++accountScreens;
        if (accountScreens === 1) {
          assert.equal(frame.action, 'switch');
          assert.match(markup, /Owner account.*Other account|Other account.*Owner account/s);
          assert.doesNotMatch(markup, /name="account"[^>]* checked/);
        } else {
          assert.equal(frame.action, 'submit');
          assert.match(markup, /Confirm your Cloudflare account/);
          assert.match(markup, /name="account"[^>]* checked/);
          assert.equal(forms.actionMessage(state, 'submit', new Map()).value, frame.value);
        }
      }
      if (frame.key === 'answer.check') {
        assert.match(markup, /\$123\.45/);
        assert.match(markup, /Compare the recorded total\./);
        assert.equal(state.sourceStates.filter(row => row.phase === 'checked').length, 1);
        checkedAnswer = true;
      }
      message = {...frame, type:'submit'};
    }
    assert.equal(Object.hasOwn(frame, 'uri'), false);
    state = forms.reduce(state, message);
    assert.equal(state.fault, null, frame.type + ' ' + (frame.key ?? ''));
    if (['collect','reply','provider-open','folder-select','cloudflare-upgrade'].includes(frame.type)) assert.deepEqual(state.outbox,frame);
  }
  assert.equal(checkedAnswer, !pendingJourney);
  assert.deepEqual(cloudflareRecovery, ['cancelled','callback-port-in-use','timed-out','wrong-account']);
  assert.deepEqual(providers, [...Array(5).fill('cloudflare'),...(passkeyNow ? ['brain'] : []),'google']);
  assert.deepEqual(questions, ['setup.welcome','choices.review','windows.ready','cloudflare.account','cloudflare.account','cloudflare.paid',
    'creation.approve','smoke.approve','host.approve','passkey.choice',...(passkeyNow ? ['passkey.start'] : []),
    'connection.preview','connection.replace','source.review',...(pendingJourney ? [] : ['answer.check'])]);
  assert.equal(forms.viewKey(state),'finish');
  const finish = forms.render(state,flow.solo);
  assert.match(finish,/See your Brain in the browser/);
  assert.equal(finish.includes('Passkey: still needed for browser sign-in'), !passkeyNow);
  if (pendingJourney) {
    assert.match(finish, /First files are still loading\./);
    assert.match(finish, /The first answer check is still loading\./);
    assert.doesNotMatch(finish, /The first answer was checked/);
  }
}

test('window replay reaches the checked first answer with passkey deferred',
  () => replay(process.env.SETUP_STAGE_TWO_LATER,false));
test('window replay reaches the checked first answer with a verified passkey return',
  () => replay(process.env.SETUP_STAGE_TWO_NOW,true));
if (process.env.SETUP_PRODUCTION_PENDING) {
  test('window replay shows the production pending proof and keeps Finish available',
    () => replay(process.env.SETUP_PRODUCTION_PENDING, false, true));
}
