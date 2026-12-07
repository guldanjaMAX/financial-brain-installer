import { parseSourceIngest } from '../worker/src/lib/source-ingest.js';

/** The existing owner grant command is also the issuance/revoke surface. */
export function sourceIngestGrantFromFlags(flags, capabilities, { expiresAt, now = Date.now() } = {}) {
  if (!capabilities.includes('source_ingest')) {
    if (['source', 'id-prefix', 'client-label', 'entity'].some(key => flags[key] !== undefined)) throw new Error('source binding flags require source_ingest');
    return null;
  }
  const binding = parseSourceIngest({ source_type: flags.source, source_id_prefix: flags['id-prefix'], client_label: flags['client-label'], entity_slug: flags.entity });
  if (capabilities.length !== 1 || !binding || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new Error('source_ingest requires --source, --id-prefix ending in /, --client-label, --entity and a future --until; it cannot be combined with other capabilities');
  }
  return binding;
}
