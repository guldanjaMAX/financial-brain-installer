import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReleasePromotion as assess, ANSWER_PARTS, REQUIRED_PROMOTION_GATES } from '../operations/release-promotion.mjs';
import { compareRuns } from '../eval/fast-loop/money-compare.mjs';
import { replay, sha } from '../eval/fast-loop/money-replay.mjs';
import { SCORING_IDENTITY } from '../eval/fast-loop/money-score.mjs';
import { BASE_CASES } from './fixtures/fastloop-money/input.mjs';

const inputs = [BASE_CASES.find(c => c.id === 'M01')];
const assessReleasePromotion = proof => assess(proof, { compareRuns });
const seal = run => ({ ...run, scoring_identity: SCORING_IDENTITY, observation_digest: sha(run.observations) });
const shipped = seal(replay({ cases: inputs }));
const expectedCommands = ['node test/owner-smoke-core.test.mjs'];
const ownerCases = ['money', 'document', 'missing-data', 'help-preview'].map((kind, i) => ({ id: `case-${i}`, kind }));
function fixture() {
  const identity = { candidateCommitSha: '1'.repeat(40), shippedSourceSha256: shipped.source_digest, candidateSourceSha256: shipped.source_digest,
    shippedArtifactSha256: 'a'.repeat(64), candidateArtifactSha256: 'b'.repeat(64),
    fixtureBankSha256: shipped.input_set_digest, scorerSha256: SCORING_IDENTITY, ownerCases, sourceIds: ['source-1'] };
  return { baseline: shipped, candidate: shipped, inputs, identity, recordedIdentity: structuredClone(identity),
    actualArtifactSha256: identity.candidateArtifactSha256, expectedCommands,
    gates: REQUIRED_PROMOTION_GATES.map(name => ({ name, passed: true,
      candidateCommitSha: identity.candidateCommitSha, artifactSha256: identity.candidateArtifactSha256 })),
    sourceOutcomes: [{ id: 'source-1', before: 'healthy', after: 'healthy' }],
    chain: { head: identity.candidateCommitSha, clean: true, complete: true, releaseReady: true, total: 1, attempted: 1, passed: 1, failed: 0,
      results: [{ command: expectedCommands[0], outcome: 'pass', attempts: [{ code: 0, signal: null }] }] },
    ownerOutcomes: ownerCases.map(c => ({ ...c, previewVerified: true, answered: true, refused: false,
      correctFigures: true, scopeVerified: true, citationsVerified: true, parts: ANSWER_PARTS,
      missingExplained: true, confidence: { computed: 80, final: 70, ownerVisible: false } })) };
}

test('inherited wrong figures pass an intermediate comparison but cannot approve promotion', () => {
  const bad = structuredClone(shipped);
  bad.observations[0].body.ledger.accounts[0].current_minor += 100;
  const candidate = seal(bad);
  let comparisons = 0;
  const intermediate = compareRuns(candidate, candidate, inputs); comparisons++;
  const control = compareRuns(shipped, candidate, inputs); comparisons++;
  assert.equal(comparisons, 2, 'both real scorers reached the same case');
  assert.deepEqual(intermediate.transitions.map(t => t.id), control.transitions.map(t => t.id));
  assert.equal(intermediate.regression_gate, true);
  assert.equal(control.regression_gate, false);
  const result = assessReleasePromotion({ ...fixture(), baseline: candidate, candidate });
  assert.equal(result.ready, false);
  assert.ok(result.blockers.includes('OWNER_MONEY_OUTCOME:M01'));
});

test('complete bound proof accepts supported partial answers with hidden lowered confidence', () => {
  const f = fixture();
  f.recordedIdentity = Object.fromEntries(Object.entries(f.identity).reverse());
  assert.deepEqual(assessReleasePromotion(f).blockers, []);
});

for (const [name, mutate] of [
  ['wrong artifact', f => { f.actualArtifactSha256 = 'c'.repeat(64); }],
  ['intermediate control', f => { f.identity.shippedSourceSha256 = 'd'.repeat(64); }],
  ['missing suite', f => { f.chain.results = []; }],
  ['partial chain', f => { f.chain.attempted = 0; }],
  ['different tested candidate', f => { f.chain.head = '2'.repeat(40); }],
  ['dirty tested checkout', f => { f.chain.clean = false; }],
  ['timed out suite with zero exit', f => { f.chain.results[0].attempts[0].timedOut = true; }],
  ['quarantined failure', f => { f.chain.results[0].outcome = 'quarantined'; }],
  ['retried failure', f => { f.chain.results[0].attempts.unshift({ code: 1 }); }],
  ['missing owner case', f => { f.ownerOutcomes.pop(); }],
  ['owner refusal', f => { f.ownerOutcomes[1].refused = true; }],
  ['wrong figure at full computed confidence', f => { f.ownerOutcomes[0].correctFigures = false; f.ownerOutcomes[0].confidence = { computed: 100, final: 100, ownerVisible: false }; }],
  ['exposed confidence', f => { f.ownerOutcomes[1].confidence.ownerVisible = true; }],
  ['increased confidence', f => { f.ownerOutcomes[1].confidence.final = 90; }],
  ['missing data unexplained', f => { f.ownerOutcomes[2].missingExplained = false; }],
  ['missing answer part', f => { f.ownerOutcomes[1].parts = ANSWER_PARTS.slice(1); }],
  ['lost source scope', f => { f.ownerOutcomes[1].scopeVerified = false; }],
  ['source status regression', f => { f.sourceOutcomes[0].after = 'held'; }],
  ['missing source status', f => { f.sourceOutcomes = []; }],
  ['newly disabled source', f => { f.sourceOutcomes[0].after = 'disabled'; }],
  ['missing standing gate', f => { f.gates.pop(); }],
  ['red standing gate', f => { f.gates[0].passed = false; }],
  ['standing gate from another artifact', f => { f.gates[0].artifactSha256 = 'f'.repeat(64); }],
]) test(`promotion blocks ${name}`, () => {
  const f = fixture(); mutate(f);
  const result = assessReleasePromotion(f);
  assert.deepEqual(result.comparedCases, ['M01'], 'the real comparison decision was reached');
  assert.equal(result.ready, false);
  assert.ok(result.blockers.length > 0);
});
