import { ownerConfidence } from './confidence.js';

// A connected assistant can read the Brain but cannot install a new version:
// that runs on the computer the Brain was set up on. Without these words an
// assistant on a phone answers with a source status, which reads as "done".
const STEP = 'Updating runs on the computer your Brain was set up on. On that computer, open your assistant and say "Update my Brain"';

export const BRAIN_UPDATE_INSTRUCTIONS =
  'This connection has no tool that installs a new Brain version. When the owner asks to update their Brain, do not report source status as an update. ' +
  'Say plainly that updating the Brain needs the computer it was set up on, where they open their assistant and say "Update my Brain". ';

/** Whole request only. "Update my Brain with this note" is a save, not a new version. */
export function brainUpdateAnswer(question) {
  if (!/^\s*(?:please\s+)?(?:can you\s+|could you\s+)?(?:update|upgrade)\s+(?:my|our|the|this)\s+(?:financial\s+)?brain(?:\s+(?:please|now|to the (?:latest|newest|new) version))?\s*[.!?]*\s*$/i.test(question)) return null;
  const missing = 'Whether a newer version is available was not checked here.';
  return { mode: 'think',
    answer: `This was not done here. ${STEP}.\n\nCoverage: No records were needed for this.\nMissing or counted twice: ${missing}\n` +
      'Estimates: None.\nHow to check: After the update, ask on that computer which version your Brain runs.',
    citations: [], results: [], gaps: [{ type: 'brain_update_needs_computer', detail: missing, missing }],
    evidence_gate: { evidence: [], supported: false, complete: false, partial: true, reason: missing },
    confidence: ownerConfidence({ percent: 0, basis: ['A fixed instruction, not a reading of records.'], missing: [missing] }),
    answer_contract: { version: 1, kind: 'status' } };
}
