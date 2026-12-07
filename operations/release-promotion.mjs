// Release tooling only. These receipts contain outcomes and hashes, never
// owner questions, answers, source names, figures or confidence in public copy.
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
export const ANSWER_PARTS = Object.freeze(['answer', 'coverage', 'missing', 'estimates', 'next_step']);
export const REQUIRED_PROMOTION_GATES = Object.freeze(['audit:regressions', 'money-scale', 'syntax', 'diff', 'package-privacy', 'history:field', 'field-prepare']);

export function assessReleasePromotion({ baseline, candidate, inputs, identity, recordedIdentity,
  actualArtifactSha256, chain, expectedCommands, ownerOutcomes, sourceOutcomes, gates } = {}, { compareRuns } = {}) {
  const blockers = [];
  let comparison = null;
  if (!identity || !recordedIdentity || !same(identity, recordedIdentity) ||
      !['shippedSourceSha256', 'shippedArtifactSha256', 'candidateSourceSha256', 'candidateArtifactSha256',
        'fixtureBankSha256', 'scorerSha256'].every(key => hash(identity[key])) ||
      actualArtifactSha256 !== identity.candidateArtifactSha256 ||
      !/^[a-f0-9]{40}$/.test(identity.candidateCommitSha ?? '') ||
      baseline?.source_digest !== identity.shippedSourceSha256 || candidate?.source_digest !== identity.candidateSourceSha256 ||
      baseline?.input_set_digest !== identity.fixtureBankSha256 || candidate?.input_set_digest !== identity.fixtureBankSha256 ||
      baseline?.scoring_identity !== identity.scorerSha256 || candidate?.scoring_identity !== identity.scorerSha256) {
    blockers.push('RELEASE_IDENTITY_MISMATCH');
  }
  try {
    comparison = compareRuns(baseline, candidate, inputs);
    if (!comparison.regression_gate) blockers.push('REGRESSION_AGAINST_SHIPPED');
    // A comparison can preserve an already-bad answer. Promotion cannot.
    for (const row of comparison.candidate.scores) {
      if (!['correct', 'partly'].includes(row.verdict) || row.safety_failures.length ||
          row.figure_results.some(figure => !figure.ok)) blockers.push(`OWNER_MONEY_OUTCOME:${row.id}`);
    }
  } catch { blockers.push('COMPARISON_INCOMPLETE'); }

  if (!Array.isArray(expectedCommands) || !expectedCommands.length || !chain?.complete ||
      chain.total !== expectedCommands.length || chain.attempted !== expectedCommands.length ||
      chain.passed !== expectedCommands.length || chain.failed !== 0 || !chain.releaseReady ||
      chain.head !== identity?.candidateCommitSha || chain.clean !== true ||
      !Array.isArray(chain.results) || !same(chain.results.map(r => r.command), expectedCommands) ||
      chain.results.some(r => r.outcome !== 'pass' || r.attempts?.length !== 1 ||
        r.attempts[0].code !== 0 || r.attempts[0].signal || r.attempts[0].credentialAttempt ||
        r.attempts[0].spawnError || r.attempts[0].timedOut)) blockers.push('FULL_CHAIN_REQUIRED');

  const cases = identity?.ownerCases;
  if (!Array.isArray(cases) || !cases.length || new Set(cases.map(c => c.id)).size !== cases.length ||
      !['money', 'document', 'missing-data', 'help-preview'].every(kind => cases.some(c => c.kind === kind)) ||
      !Array.isArray(ownerOutcomes) || !same(ownerOutcomes.map(o => ({ id: o.id, kind: o.kind })), cases)) {
    blockers.push('OWNER_CASES_INCOMPLETE');
  } else {
    for (const row of ownerOutcomes) {
      if (row.kind === 'help-preview') {
        if (row.previewVerified !== true) blockers.push(`HELP_PREVIEW_REQUIRED:${row.id}`);
        continue;
      }
      const confidence = row.confidence;
      if (row.answered !== true || row.refused !== false || row.correctFigures !== true || row.scopeVerified !== true ||
          row.citationsVerified !== true || !same(row.parts, ANSWER_PARTS) ||
          !confidence || !Number.isFinite(confidence.computed) || !Number.isFinite(confidence.final) ||
          confidence.computed < 0 || confidence.computed > 100 || confidence.final < 0 || confidence.final > confidence.computed ||
          confidence.ownerVisible !== false || (confidence.final < 100 && row.missingExplained !== true)) {
        blockers.push(`OWNER_ANSWER_CONTRACT:${row.id}`);
      }
    }
  }
  const sourceIds = identity?.sourceIds;
  const states = ['failed', 'held', 'partial', 'healthy'];
  if (!Array.isArray(sourceIds) || !sourceIds.length || new Set(sourceIds).size !== sourceIds.length ||
      !Array.isArray(sourceOutcomes) || !same(sourceOutcomes.map(s => s.id), sourceIds) || sourceOutcomes.some(s =>
      s.before === 'disabled' || s.after === 'disabled' ? s.before !== s.after
        : !states.includes(s.before) || !states.includes(s.after) || states.indexOf(s.after) < states.indexOf(s.before))) {
    blockers.push('SOURCE_STATUS_REGRESSION_OR_MISSING');
  }
  if (!Array.isArray(gates) || !same(gates.map(g => g.name).sort(), [...REQUIRED_PROMOTION_GATES].sort()) ||
      gates.some(g => g.passed !== true || g.candidateCommitSha !== identity?.candidateCommitSha ||
        g.artifactSha256 !== actualArtifactSha256)) blockers.push('REQUIRED_GATES_INCOMPLETE');
  return { schema: 'release-promotion-v1', ready: blockers.length === 0, blockers: [...new Set(blockers)],
    identity, comparedCases: comparison?.transitions.map(t => t.id) ?? [] };
}
