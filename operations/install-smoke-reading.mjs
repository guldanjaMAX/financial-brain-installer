import {
  PUBLIC_INSTALL_SMOKE_CHUNK, PUBLIC_INSTALL_SMOKE_CONTENT, PUBLIC_INSTALL_SMOKE_ID,
  PUBLIC_INSTALL_SMOKE_SOURCE, PUBLIC_INSTALL_SMOKE_TITLE,
} from "../worker/src/lib/install-smoke.js";
import { PROJECTION_CATCHING_UP, projectionCatchupGap } from "../worker/src/lib/retrieval-status.js";
import {
  documentAnswerFooter, documentRecordReference, renderDocumentAttribution, smokeFooterFacts, smokeSearchGap,
} from "../worker/src/lib/document-answer-reading.js";

// Published Workers predate smoke_reading. Their single-record footer used
// these reviewed sentences. Consume the whole footer; never use the legacy
// verifier reason or confidence metadata as a text allowlist.
function matchesLegacyInstallSmokeFooter(footer, facts, contract, citation, body) {
  const template = documentAnswerFooter({ ...facts, missing: [], read: 1, retrieved: 1, rung: contract.rung });
  const [prefix, suffix] = template.split(' Any monetary impact');
  const end = ' Any monetary impact' + suffix;
  if (!footer.startsWith(prefix) || !footer.endsWith(end)) return false;
  let remaining = footer.slice(prefix.length, -end.length);
  const reviewed = new Set([
    ...facts.missing,
    'A verified event date and time zone for the requested period.',
    'Complete relevant coverage; resolve: Only 1 source matched. Treat this as a weak signal.',
    'Complete relevant coverage for install-smoke; resolve: Every hit came from the "install-smoke" corpus. Other channels may hold contradicting context.',
    'Complete relevant coverage; resolve: The connected source is registered, but no complete history sweep has been confirmed. A missing result cannot be treated as proof that its declared records contain no answer. Next: Run a complete source load with no item or date limit, then resolve every reported skip or failure.',
    'The signed or final current original, with later amendments checked through the answer date.',
    'Source evidence identifying the same lease, contract, party or entity and the requested measure.',
    "The source's annual, monthly, weekly, quarterly or other rate basis matched to the requested figure.",
    'The source scale (such as units, thousands, millions or percent) and explicit currency or nonmonetary units beside the figure.',
    "The source's covered from-through dates, including the entire requested date, month or period.",
    "Applicable source terms and authority establishing whether the record's title qualifies the claim.",
    'The remaining readable text of ' + documentRecordReference(citation.n) + '.',
  ]);
  if (body.degraded === 'vector' && body.degraded_reason === PROJECTION_CATCHING_UP) {
    reviewed.add('Complete relevant coverage; resolve: ' + projectionCatchupGap(body.meaning_search).detail);
    reviewed.add('A completed search over the requested sources and periods.');
  }
  if (!remaining.endsWith(smokeSearchGap)) return false;
  while (remaining) {
    const sentence = [...reviewed].find(value => remaining === value || remaining.startsWith(value + ' '));
    if (!sentence) return false;
    reviewed.delete(sentence);
    remaining = remaining.slice(sentence.length + 1);
  }
  return true;
}

export function renderLegacyInstallSmokeAnswer(body, citations) {
  const contract = body.answer_contract;
  if (contract?.kind !== 'document' || contract.version !== 1 || Object.hasOwn(contract, 'smoke_reading') ||
      ![1, 2, 3].includes(contract.rung) || contract.read_count !== 1 ||
      contract.retrieved_count !== 1 || citations.length !== 1 || typeof body.answer !== 'string') return null;
  const [citation] = citations;
  if (citation?.source !== PUBLIC_INSTALL_SMOKE_SOURCE || !['upload', PUBLIC_INSTALL_SMOKE_SOURCE].includes(citation.source_kind) ||
      citation.ref !== PUBLIC_INSTALL_SMOKE_ID || citation.title !== PUBLIC_INSTALL_SMOKE_TITLE) return null;
  const facts = smokeFooterFacts(citations, 1, contract.rung, body.gaps);
  if (!facts) return null;

  const boundary = body.answer.indexOf('\n\nCoverage:');
  const claim = body.answer.slice(0, boundary);
  const exactClaims = contract.rung === 1
    ? [PUBLIC_INSTALL_SMOKE_CONTENT + ' [' + citation.n + ']', PUBLIC_INSTALL_SMOKE_CONTENT.slice(0, -1) + ' [' + citation.n + '].']
    : [PUBLIC_INSTALL_SMOKE_CHUNK, PUBLIC_INSTALL_SMOKE_CONTENT].map(quotation => renderDocumentAttribution({
      ...citation, date: facts.dates[0], quotation: quotation.replace(/\s+/g, " ").trim(), excerpts: [],
    }, contract.rung === 3));
  if (boundary < 0 || !exactClaims.includes(claim)) return null;
  const matches = matchesLegacyInstallSmokeFooter(body.answer.slice(boundary), facts, contract, citation, body);
  return { matches, missing: facts.missing,
    answer: matches ? body.answer : claim + documentAnswerFooter({ ...facts, read: 1, retrieved: 1, rung: contract.rung }) };
}
