// Only reviewed codes cross the cloud failure/receipt boundary. Provider text,
// identifiers and exception messages never become source status.
const codes = new Set(['GMAIL_REFRESH_PENDING', 'GMAIL_REFRESH_WRITE_PENDING',
  'GMAIL_HISTORY_RECONCILIATION_REQUIRED', 'AUTH_REQUIRED', 'AUTH_EXPIRED',
  'RATE_LIMITED', 'REMOTE_UNAVAILABLE', 'NETWORK_UNREACHABLE']);
export const gmailRefreshFailureCode = code => codes.has(code) ? code : 'GMAIL_REFRESH_PENDING';

export function gmailProviderFailureCode(result) {
  if (result?.code === 'CursorExpired') return 'GMAIL_HISTORY_RECONCILIATION_REQUIRED';
  if (result?.code === 'RateLimited') return 'RATE_LIMITED';
  if (result?.code === 'TokenExpired') return 'AUTH_EXPIRED';
  if (result?.reason === 'provider_unavailable') return 'REMOTE_UNAVAILABLE';
  if (['transport_failure', 'timeout'].includes(result?.reason)) return 'NETWORK_UNREACHABLE';
  if (result === 'authorization') return 'AUTH_REQUIRED';
  return 'GMAIL_REFRESH_PENDING';
}
