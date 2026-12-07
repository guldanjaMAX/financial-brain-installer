export { guardConnectorRequest } from './public-request-guard.js';
import { ConnectorLimitError } from './connector-limits.js';

// Wrap the already-scoped database, never the authority/configuration store.
// Units count attempted statements, not dollars or rows scanned. Query-shape,
// input-row and provider caps remain the existing engine's responsibility.
// A batch is charged before any member executes; retries use fresh units.
export function meterConnectorDatabase(DB,lease) {
  const statements = new WeakMap();
  function wrap(statement) {
    const wrapped = {bind(...args) { return wrap(statement.bind(...args)); }};
    for (const method of ['first','all','run','raw']) {
      if (typeof statement[method] === 'function') wrapped[method] = (...args) =>
        lease.work('database',1,()=>statement[method](...args));
    }
    statements.set(wrapped,statement);
    return Object.freeze(wrapped);
  }
  return Object.freeze({
    prepare(sql) {return wrap(DB.prepare(sql));},
    batch(batch) {
      if (!Array.isArray(batch) || batch.some(s => !statements.has(s))) throw new ConnectorLimitError('unmetered_statement');
      if (!batch.length) return Promise.resolve([]);
      return lease.work('database',batch.length,()=>DB.batch(batch.map(s=>statements.get(s))));
    },
  });
}

// Only already-authorized evidence from the question engine is accepted here.
// This component cannot calculate a figure, fetch new evidence, enlarge scope,
// or turn a previously unknown figure into zero. Job 06 owns the five parts.
const GAPS = Object.freeze({
  limit_model: 'The model-work budget was reached; model checking or synthesis for this call is incomplete.',
  limit_search: 'The search-work budget was reached; further matching records were not searched.',
  limit_database: 'The database-work budget was reached; further rows were not read.',
  limit_requests: 'The request budget was reached; this reading uses only evidence already available.',
  limit_concurrency: 'The concurrent-call budget was reached; this reading uses only evidence already available.',
  limit_responseBytes: 'The response-byte budget was reached; the expanded reading was not delivered.',
  limit_disclosureBytes: 'The disclosure-byte budget was reached; further source text was not read or delivered.',
  window_changed: 'The budget window changed before further work; the expanded reading is incomplete.',
  duplicate: 'This logical call already has a reservation; it was not executed a second time.',
});

export function limitedEvidenceAnswer({plan,evidence,reason}) {
  const gap = GAPS[reason] || 'The bounded-work path did not complete; this reading uses only evidence already available.';
  const hashes = ['ownerKey','grantKey','scopeKey','fingerprint'];
  const usable = evidence && hashes.every(k => typeof plan?.[k] === 'string' && /^[0-9a-f]{64}$/.test(plan[k]) && evidence[k] === plan[k]) &&
    Number.isSafeInteger(plan.authorizationEpoch) && plan.authorizationEpoch >= 0 && evidence.authorizationEpoch === plan.authorizationEpoch &&
    Array.isArray(evidence.parts) && evidence.parts.length === 5 &&
    evidence.parts.every(part => typeof part === 'string' && part.length > 0 && part.length <= 32_768) &&
    Number.isInteger(evidence.confidence?.percent) && evidence.confidence.percent >= 0 && evidence.confidence.percent <= 100 &&
    Array.isArray(evidence.confidence.basis) && evidence.confidence.basis.length <= 32 &&
    evidence.confidence.basis.every(x => typeof x === 'string' && x.length <= 4096) &&
    Array.isArray(evidence.confidence.missing) && evidence.confidence.missing.length > 0 && evidence.confidence.missing.length <= 32 &&
    evidence.confidence.missing.every(x => typeof x === 'string' && x.length > 0 && x.length <= 4096);
  const parts = usable ? [...evidence.parts] : [
    'Your requested reading is unknown from the evidence available to this call.',
    'Account and date coverage have not been established for this question.',
    'The relevant permitted records are missing from this reading; the dollar impact is unknown.',
    'No numeric estimate is supported because the relevant records have not been read.',
    'Check the relevant dated statement or source record and compare its covered accounts and period.',
  ];
  parts[2] += ' ' + gap + (usable ? ' Missing: ' + evidence.confidence.missing.join(' ') : '');
  const percent = usable ? Math.min(89,evidence.confidence.percent) : 0;
  return {
    answer:parts.join('\n'),
    answer_contract:{version:1,kind:'limited_evidence',parts},
    confidence:{percent,band:percent>=70?'Medium':'Low',
      basis:[...(usable ? evidence.confidence.basis : ['No matching scoped evidence is available.']),gap],
      missing:[...(usable ? evidence.confidence.missing : ['Relevant permitted source records, accounts and dates.']),
        'The uncompleted bounded-work stage and its evidence checks.']},
    partial:true,
  };
}
