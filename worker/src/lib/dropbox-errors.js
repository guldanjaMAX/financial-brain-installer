/** Closed Dropbox diagnostics: provider payloads may contain paths and tokens. */
const TAGS = new Set(['path', 'path_lookup', 'not_found', 'not_folder', 'not_file', 'malformed_path',
  'restricted_content', 'no_permission', 'missing_scope', 'expired_access_token', 'invalid_access_token',
  'invalid_root', 'reset', 'too_many_requests', 'too_many_write_operations', 'user_suspended',
  'route_access_denied', 'access_error', 'other']);

export function dropboxFailureDetails(data, response, { teamRoot = false } = {}) {
  const tags = [];
  let node = data?.error;
  for (let depth = 0; depth < 6 && node && typeof node === 'object'; depth++) {
    const tag = node['.tag'];
    if (!TAGS.has(tag)) break;
    tags.push(tag); node = node[tag];
  }
  if (!tags.length && typeof data?.error_summary === 'string') {
    for (const tag of data.error_summary.split('/').slice(0, 6)) {
      if (!TAGS.has(tag)) break;
      tags.push(tag);
    }
  }
  const tag = tags.join('/') || `http_${response.status}`;
  const has = value => tags.includes(value);
  let message;
  if (has('missing_scope')) message = 'A read permission is missing in the Dropbox app or its saved consent. Enable account_info.read, files.metadata.read and files.content.read in the app Permissions, then reconnect Dropbox.';
  else if (has('expired_access_token')) message = 'The Dropbox token expired. Reconnect Dropbox if automatic renewal cannot finish.';
  else if (has('invalid_access_token') || response.status === 401) message = 'Dropbox did not accept the saved token. Reconnect Dropbox.';
  else if (has('invalid_root')) message = 'The Dropbox root changed. Retry to discover the current root, or update the explicit path_root selection before resetting the saved cursor.';
  else if (has('no_permission') || has('route_access_denied') || response.status === 403) message = 'Dropbox permission is missing for this folder or namespace. Check the member’s folder access and the app’s read permissions.';
  else if (has('not_found')) message = `The folder was not found ${teamRoot ? 'in the Dropbox team space' : 'in this Dropbox'}. Check the selected folder and account.`;
  else if (has('not_folder')) message = 'The selected Dropbox path is a file, not a folder. Select a folder.';
  else if (has('reset')) message = 'The saved Dropbox cursor expired. Explicitly reset and review removals before starting a fresh inventory.';
  else if (response.status === 429) message = 'Dropbox rate limited this read. Wait for the retry interval before trying again.';
  else if (response.status >= 500) message = 'Dropbox is temporarily unavailable. Retry the same read later.';
  else message = `Dropbox could not complete this read (HTTP ${response.status}). Check the folder selection and app permissions.`;
  const requestId = response.headers?.get?.('x-dropbox-request-id');
  return { message: `${message} Dropbox error: ${tag}.`, tag,
    requestId: typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(requestId) ? requestId : null };
}
