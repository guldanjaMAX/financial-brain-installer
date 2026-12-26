import { ProviderSyncError } from './provider-sync.mjs';

// Only within a named item's read. A page, a lease, a credential or a
// provider-wide pause cannot be turned into an item-level success.
export function fileReadFault(error) {
  if (!(error instanceof ProviderSyncError) || error.retry_not_before_ms != null) return false;
  return [400,404,405,406,410,415,422,500,502,504].includes(error.status) ||
    (error.status == null && ['timeout','download_url_unavailable'].includes(error.code)) ||
    error.status === 200 && ['response_read_error','timeout'].includes(error.code);
}
