import { bankFailureFields } from './help-bank-codes.js';
import { helpProviderForSource, parseStoredHelpProvider, providerHelpCode } from "./help-provider-diagnostics.js";
import { SOURCE_RECEIPT_ISSUE_CODES } from "./source-receipt.js";

const issueCodes = new Set(SOURCE_RECEIPT_ISSUE_CODES);

export const HELP_SYNC_WINDOW_MS = 14 * 86400_000;
export const HELP_SYNC_LOG_LIMIT = 1000;

export async function recentBankFailures(db, tenant, from, now) {
  const {results} = await db.prepare(`SELECT at,detail FROM source_events
    WHERE source_name=? AND event='bank_sync_failure' AND at BETWEEN ? AND ?
    ORDER BY at DESC,id DESC LIMIT 100`).bind('bank_activity:'+tenant,
      new Date(from).toISOString(),new Date(now).toISOString()).all();
  return results.flatMap(({at,detail})=>{
    if (typeof detail!=='string' || detail.length>256 || !Number.isFinite(Date.parse(at)) ||
        new Date(at).toISOString()!==at) return [];
    let row;
    try { row=JSON.parse(detail); } catch { return []; }
    const fields=bankFailureFields(row?.provider,row?.code,row?.http_status);
    return fields ? [{...fields,at}] : [];
  });
}

export async function readHelpSyncLog(db, sources, now = Date.now(), tenant = 'primary') {
  const from = now - HELP_SYNC_WINDOW_MS;
  // Older rows store ISO timestamps. Current rows use integer milliseconds.
  const { results } = await db.prepare(`WITH attempts AS (
    SELECT source, lane, started_at, finished_at, walk_complete, provider_check_complete,
      docs_added, docs_updated, docs_unchanged, docs_refused, docs_failed, metrics_version, error, failure_evidence,
      CASE WHEN typeof(started_at)='integer' THEN started_at
        ELSE ROUND((julianday(started_at)-2440587.5)*86400000) END AS start_ms
    FROM sync_runs
    WHERE (typeof(started_at)='integer' AND started_at BETWEEN ?1 AND ?2)
       OR (typeof(started_at)='text' AND started_at BETWEEN ?3 AND ?4)
  )
  SELECT * FROM attempts WHERE start_ms BETWEEN ?1 AND ?2
  ORDER BY start_ms DESC LIMIT ?5`).bind(from, now, new Date(from).toISOString().slice(0, 10),
    new Date(now).toISOString(), HELP_SYNC_LOG_LIMIT + 1).all();
  if (!Array.isArray(results)) throw new Error("Sync log unavailable");
  const rows = new Map(sources.map((source, index) => [source.name, { row: index + 1, kind: source.kind }]));
  const counts = ["docs_added", "docs_updated", "docs_unchanged", "docs_refused", "docs_failed"];
  return {
    bank_failures: await recentBankFailures(db,tenant,from,now).catch(()=>undefined),
    truncated: results.length > HELP_SYNC_LOG_LIMIT,
    rows: results.slice(0, HELP_SYNC_LOG_LIMIT).map(result => {
      const source = rows.get(result.source);
      const provider = helpProviderForSource(source?.kind);
      const diagnostic = parseStoredHelpProvider(provider, result.failure_evidence);
      return {
        source: source?.row, lane: result.lane, started_at: result.started_at, finished_at: result.finished_at,
        walk_complete: result.walk_complete === 1, provider_check_complete: result.provider_check_complete === 1,
        ...(result.metrics_version > 0 ? Object.fromEntries(counts.map(key => [key, result[key]])) : {}),
        issue_code: issueCodes.has(result.error) ? result.error : undefined,
        provider_error_code: diagnostic?.code ?? providerHelpCode(provider, result.error),
        provider_error_message: diagnostic?.message,
      };
    }),
  };
}
