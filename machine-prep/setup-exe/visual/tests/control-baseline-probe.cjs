'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { validate } = require('../ui/app.js');
const flow = require('../ui/flow.json');
const welcome = require('./state-fixtures.json').find(event => event.step === 'welcome');

test('the unchanged v1 validator accepts progress and rejects a typed question', () => {
  assert.equal(validate(flow, welcome), true);
  assert.equal(validate(flow, {
    v: 2, type: 'prompt', run: '1'.repeat(32), lease: '2'.repeat(32), seq: 1,
    request: '3'.repeat(32), key: 'setup.ocr', revision: 1, binding: '4'.repeat(64),
    context: { costRevision: '5'.repeat(64) },
  }), false);
});
