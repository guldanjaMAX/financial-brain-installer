import { PREVIOUS_VERSION } from "./helpers/package-version.mjs";
// ENDOWNERWORDS-1223: the lines an owner reads after "Check my Brain".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerAcceptanceRows, ownerDailyRefreshRow, ownerDoctorRow, ownerSelfcheckRows, ownerUpdateRows } from '../operations/owner-checklist.mjs';

const NEXT = /Say "Help with my Brain" in Claude\.$/;

test('a line that needs somebody names a step the owner has, not a person', () => {
  const lines = [
    ...ownerAcceptanceRows({ results: [{ name: 'wrong key is refused', status: 'fail' }] }),
    ownerDoctorRow({ name: 'Bank feed', status: 'fail' }),
    ...ownerSelfcheckRows({ checks: [{ category: 'daily', status: 'changed' }, { category: 'bank', status: 'not_checked' }] }),
    ownerDailyRefreshRow({ requiredSources: ['gmail'], inspectionUnknown: true }),
    ownerUpdateRows({ version: PREVIOUS_VERSION, bank: [{ state: 'reauth_required', ok: true }] }).at(-1),
  ];
  assert.equal(lines.length, 6);
  for (const line of lines) { assert.match(line, NEXT); assert.doesNotMatch(line, /installer/); }
});

test('nobody promises a check that never comes', () => {
  // The daily update is off on this computer. The program only prints this line and stops.
  const line = ownerDailyRefreshRow({ requiredSources: ['gmail'], runnable: false });
  assert.match(line, /Automatic refresh is not running on this computer/);
  assert.doesNotMatch(line, /I will check/);
  assert.match(line, NEXT);
});

test('an update that stopped half way says which words finish it', () => {
  const line = ownerDoctorRow({ name: 'upgrade state', status: 'fail' });
  assert.equal(line, 'The Brain update is not finished. Say "Update my Brain" in Claude to finish it.');
});
