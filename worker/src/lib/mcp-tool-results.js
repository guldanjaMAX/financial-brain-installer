const str = { type: 'string' };
const bool = { type: 'boolean' };
const nullable = type => ({ type: [type, 'null'] });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const array = items => ({ type: 'array', items });
const confidence = obj({ percent: { type: 'integer', minimum: 0, maximum: 100 } });
const page = obj({ offset: { type: 'integer', minimum: 0 }, returned_chars: { type: 'integer', minimum: 0 },
  total_chars: { type: 'integer', minimum: 0 }, next_offset: nullable('integer'), complete: bool });
const coverage = obj({ revision: nullable('string'), stored_text_complete: bool, source_complete: bool });
const ownerStatus = obj({ tier: nullable('string'), label: str, sentence: str });

export const MCP_OUTPUT_SCHEMAS = Object.freeze({
  ask: obj({ answer: nullable('string'), answer_kind: str, results: array({ type: 'object' }),
    answer_status: ownerStatus, source_statuses: array(ownerStatus),
    documents_set_aside: { type: 'integer', minimum: 1 } }, ['answer']),
  brain_money_guide: obj({ guide: str }),
  search: obj({ results: array(obj({ id: str, title: str, url: str, snippet: str })), confidence,
    gaps: array({ type: 'object' }), note: str, retrieval_coverage: {},
    documents_set_aside: { type: 'integer', minimum: 1 } }, ['results','confidence','gaps']),
  fetch: obj({ id: str, title: str, url: str, revision: nullable('string'), text: str, page,
    read_coverage: coverage, confidence }, ['id','title','url','revision','text','page','read_coverage','confidence']),
  brain_money_query: obj({ rows: { type: ['array','null'], items: { type: 'object' } },
    row_count: nullable('integer'), truncated: bool, confidence }, ['rows','row_count','truncated','confidence']),
  brain_money_overview: obj({ today: nullable('string'), time_zone: nullable('string'),
    accounts: { type: ['array','null'], items: { type: 'object' } },
    months: { type: ['array','null'], items: { type: 'object' } }, confidence,
    coverage_text: str }, ['today','time_zone','accounts','months','confidence','coverage_text']),
});

export function withMcpReadContract(tool) {
  if (!Object.hasOwn(MCP_OUTPUT_SCHEMAS, tool.name)) return tool;
  return { ...tool, outputSchema: MCP_OUTPUT_SCHEMAS[tool.name], annotations: {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true,
    // Ask/search use retrieval/model bindings, never arbitrary tool-provided URLs.
    openWorldHint: false, ...tool.annotations,
  } };
}

export function structuredMcpResult(name, result) {
  if (result?.isError || !Object.hasOwn(MCP_OUTPUT_SCHEMAS, name)) return result;
  const rendered = result.content?.[0]?.text;
  // Keep the established text exactly intact. Both representations come from
  // the same returned facts; neither recalculates figures or confidence.
  const structuredContent = name === 'ask' ? (result.structuredContent?.answer_kind === 'source_excerpts'
    ? result.structuredContent : { ...result.structuredContent, answer: rendered })
    : name === 'brain_money_guide' ? { guide: rendered } : JSON.parse(rendered);
  return { ...result, structuredContent };
}
