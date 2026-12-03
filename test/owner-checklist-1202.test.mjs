import test from 'node:test';
import assert from 'node:assert/strict';
import * as checklist from '../operations/owner-checklist.mjs';
import { buildHelpEvidence, validHelpEvidence } from '../help-evidence.mjs';

const summary = results => ({results, sources: []});
test('only failed acceptance rows ask for attention; every warning has calm copy', () => {
  const rows = [
    {name:'probe: synthetic private question',status:'warn'},
    {name:'think uses semantic retrieval',status:'warn'},
    {name:'answer unavailable at synthesis',status:'warn'},
    {name:'daily spend cap configured',status:'warn'},
    {name:'think returns an answer',status:'pass'},
  ];
  const warning = checklist.ownerAcceptanceRows(summary(rows));
  assert.ok(warning.length >= 3, 'warning rendering was reached');
  assert.doesNotMatch(warning.join('\n'), /needs attention|private question|confidence|\d+%/iu);
  assert.match(warning.join('\n'), /warning|limited|could not|not yet/iu);
  const failed = checklist.ownerAcceptanceRows(summary([...rows,{name:'think response contract',status:'fail'}]));
  assert.ok(failed.some(line=>line.startsWith('Document answers needs attention.')));
});

test('failed row diagnostics and support notes accept only fixed names and reasons', () => {
  const results = [
    {name:'probe: synthetic private question',status:'fail',diagnostic:{probe_index:5,reason_code:'bounded-keyword-recovery-failed'}},
    {name:'think response contract',status:'fail',detail:'synthetic private detail'},
    {name:'freshness: synthetic source name',status:'fail'},
    {name:'synthetic unknown private row',status:'fail',reason_code:'synthetic private code'},
    {name:'document boundary reading',status:'warn',diagnostic:{confidence_percent:10}},
  ];
  const failures = checklist.acceptanceFailureDiagnostics(summary(results));
  assert.deepEqual(failures,[
    {name:'saved question #5',reason_code:'bounded-keyword-recovery-failed'},
    {name:'think response contract',reason_code:'answer-contract-invalid'},
    {name:'source freshness',reason_code:'acceptance-check-failed'},
    {name:'acceptance check',reason_code:'acceptance-check-failed'},
  ]);
  const note = buildHelpEvidence({diagnostics:{update:{acceptance_failures:failures}}},Date.parse('2026-12-02T12:00:00Z'));
  assert.ok(validHelpEvidence(note),'the note remains in its closed support language');
  assert.match(note,/Update acceptance: saved question #5 \(bounded-keyword-recovery-failed\)/u);
  assert.match(note,/Update acceptance: think response contract \(answer-contract-invalid\)/u);
  assert.doesNotMatch(note,/private|confidence|\d+%/iu);
  assert.equal(validHelpEvidence(note+'\nUpdate acceptance: synthetic private row (acceptance-check-failed)'),false);
  const forged=buildHelpEvidence({diagnostics:{update:{acceptance_failures:[{name:'synthetic private row',reason_code:'synthetic private code'}]}}});
  assert.doesNotMatch(forged,/synthetic private/u);
});

test('doctor warnings and unchecked self-checks do not claim a failed row',()=>{
  assert.doesNotMatch(checklist.ownerDoctorRow({name:'Google connection',status:'warn',detail:'not connected'}),/needs attention/u);
  const rows=checklist.ownerSelfcheckRows({checks:[{category:'daily',status:'not_checked'},{category:'claude',status:'failed'}]});
  assert.equal(rows.length,2,'both decision points were rendered');
  assert.doesNotMatch(rows[0],/needs attention/u);
  assert.match(rows[1],/needs attention/u);
});
