import { createQueryTiming, measureQueryStage, projectQueryTiming } from '../worker/src/lib/query-timing.js';

// The MCP host and Worker have different clocks. Keep the local envelope and
// up to two backend attempts separate, linked only by opaque request ids.
export function createMcpQueryTiming({ route, now } = {}) {
  const timing = createQueryTiming({ route, now });
  const backend = [];
  let endWrapping = timing.start('mcp_wrapping');
  async function outsideWrapper(stage, fn) {
    endWrapping();
    try { return await measureQueryStage(timing, stage, fn); }
    finally { endWrapping = timing.start('mcp_wrapping'); }
  }
  return {
    async backend(fn) {
      const response = await outsideWrapper('mcp_backend', fn);
      const receipt = projectQueryTiming(response?.timing);
      if (receipt && backend.length < 2) backend.push(receipt);
      timing.observeResult(response);
      return response;
    },
    wait(fn) { return outsideWrapper('mcp_retry_wait', fn); },
    finish(outcome) {
      endWrapping();
      return { ...timing.finish(outcome), backend };
    },
  };
}

const PART_B_ROLES = Object.freeze({
  answer_llm: Object.freeze({ provider: 'anthropic', model: 'claude-opus-5-5' }),
  verifier_llm: Object.freeze({ provider: 'anthropic', model: 'claude-sonnet-5-5' }),
});

export function partBRouteTimingShowsFailure(timing) {
  const attempts = timing?.backend;
  if (!Array.isArray(attempts)) return false;
  if (attempts.length > 1 || timing.stages?.mcp_backend?.calls > 1) return true;
  const [backend] = attempts;
  if (!backend) return false;
  if (backend.route !== 'think' || backend.outcome === 'error') return true;
  return Array.isArray(backend.models) && Object.entries(PART_B_ROLES).some(([stage, expected]) =>
    backend.models.some(model => model?.stage === stage &&
      (model.provider !== expected.provider || model.id !== expected.model || model.errors > 0)));
}

export const PART_B_RECEIPT_MISSING_REASONS = Object.freeze([
  'diagnostics_unauthorized', 'mcp_timing_missing', 'mcp_timing_invalid',
  'backend_calls_not_one', 'backend_errors', 'backend_timing_missing',
  'backend_route_invalid', 'model_rows_missing', 'model_row_count_not_one',
  'model_mismatch', 'model_calls_invalid', 'model_errors', 'receipt_not_emitted',
]);

export function partBReceiptTimingGap(timing) {
  if (!timing) return 'mcp_timing_missing';
  if (timing.route !== 'mcp.brain_think' || timing.outcome !== 'ok') return 'mcp_timing_invalid';
  if (timing.stages?.mcp_backend?.calls !== 1 || timing.backend?.length > 1) return 'backend_calls_not_one';
  if (timing.stages.mcp_backend.errors !== 0) return 'backend_errors';
  if (!Array.isArray(timing.backend) || timing.backend.length === 0) return 'backend_timing_missing';
  const backend = timing.backend[0];
  if (backend?.route !== 'think' || backend.outcome !== 'ok') return 'backend_route_invalid';
  if (!Array.isArray(backend.models)) return 'model_rows_missing';
  for (const [stage, expected] of Object.entries(PART_B_ROLES)) {
    const rows = backend.models.filter((model) => model?.stage === stage);
    if (rows.length === 0) return 'model_rows_missing';
    if (rows.length !== 1) return 'model_row_count_not_one';
    const [row] = rows;
    if (row.provider !== expected.provider || row.id !== expected.model) return 'model_mismatch';
    if (!Number.isSafeInteger(row.calls) || row.calls < 1) return 'model_calls_invalid';
    if (!Number.isSafeInteger(row.errors) || row.errors !== 0) return 'model_errors';
  }
  return null;
}

// Project the operator-visible receipt only from the finished local envelope
// and its already validated backend projection. The answer body, identifiers,
// durations, host, paths and resource names never enter this shape.
export function partBRouteReceiptFromTiming(timing) {
  if (partBReceiptTimingGap(timing)) return null;
  const models = timing.backend[0].models;
  const answer = models.find(model => model?.stage === 'answer_llm');
  const check = models.find(model => model?.stage === 'verifier_llm');
  return Object.freeze({
    schema_version: 1,
    route: 'mcp.brain_think',
    backend_route: 'think',
    outcome: 'ok',
    answer_provider: answer.provider,
    answer_model: answer.id,
    answer_calls: answer.calls,
    answer_errors: answer.errors,
    check_provider: check.provider,
    check_model: check.id,
    check_calls: check.calls,
    check_errors: check.errors,
    fallback_search_calls: 0,
  });
}
