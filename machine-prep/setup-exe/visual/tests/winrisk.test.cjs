'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {answerCheck, dailyCheck} = require(path.resolve(process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..'), 'source/setup-exe/setup-test-owner.js'));
function answer() {
  return {
    answer: 'USD 731.29 [1]\nCoverage: invoice\nMissing: none\nEstimates: none\nSource check: [1]',
    answer_contract: {version:1}, citations:[{n:1, id:'local_folder:fresh'}],
    confidence:{score:100}
  };
}
const verify = body => answerCheck(body, 'local_folder:fresh', 73129, {text:'Invoice amount: USD 731.29.'});

test('citation', () => {
  const body = answer();
  assert.equal(verify(body).status,'PASS');
  body.citations[0] = {n:1,id:'local_folder:old',source:'local_folder',ref:'fresh'};
  assert.throws(() => verify(body),/answer-source/);
});

test('zone', () => {
  const nextRun='2030-04-01T10:00:00Z';
  const row={source:'local_folder',owner:'daily-task',scheduled:true,connected:true,nextRun};
  const value={installed:true,enabled:true,verified:true,folderWatched:true,nextRun,sources:[row]};
  assert.equal(dailyCheck(value,0).status,'PASS');
  row.nextRun=nextRun.slice(0,-1);
  assert.throws(()=>dailyCheck(value,0),/daily-source-next-run/);
  row.nextRun=nextRun;
  value.nextRun=nextRun.slice(0,-1);
  assert.throws(()=>dailyCheck(value,0),/daily-schedule/);
});

test('missing', () => {
  const body=answer();
  body.confidence={score:80,missing:[' ']};
  assert.throws(()=>verify(body),/answer-missing-evidence/);
  body.confidence.missing=['March is unavailable'];
  body.answer=body.answer.replace('Missing: none','Missing: March is unavailable');
  assert.equal(verify(body).status,'PASS');
});
