/** Masked evidence of a locally saved Dropbox cursor; never a usable cursor. */
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function normalizeDropboxConfiguration(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join() !== 'cursor_fingerprint,path_root,scope_fingerprint,version' ||
      value.version !== 1 || !digest(value.scope_fingerprint) || !digest(value.cursor_fingerprint) ||
      !['home', 'root', 'namespace_id'].includes(value.path_root)) return null;
  return { version: 1, scope_fingerprint: value.scope_fingerprint,
    path_root: value.path_root, cursor_fingerprint: value.cursor_fingerprint };
}
export function dropboxConfigurationStorage(value) {
  const valid = normalizeDropboxConfiguration(value);
  if (!valid) throw new TypeError('invalid masked Dropbox configuration receipt');
  return {
    scope: JSON.stringify({ dropbox_scope_v1: { fingerprint: valid.scope_fingerprint, path_root: valid.path_root } }),
    cursor: JSON.stringify({ dropbox_cursor_v1: { fingerprint: valid.cursor_fingerprint, custody: 'owner_machine' } }),
  };
}
export function maskedDropboxScope(value) {
  let parsed;
  try { parsed = JSON.parse(value); } catch { return null; }
  const scope = parsed?.dropbox_scope_v1;
  if (Object.keys(parsed || {}).join() !== 'dropbox_scope_v1' || !scope ||
      Object.keys(scope).sort().join() !== 'fingerprint,path_root' || !digest(scope.fingerprint) ||
      !['home', 'root', 'namespace_id'].includes(scope.path_root)) return null;
  return { status: 'supported', masked: true, format: 'dropbox_scope_v1',
    recorded_fields: ['root_path', 'path_root'], configured_root_count: 1 };
}
export function dropboxCursorCustody(value) {
  let parsed;
  try { parsed = JSON.parse(value); } catch { return null; }
  const cursor = parsed?.dropbox_cursor_v1;
  return Object.keys(parsed || {}).join() === 'dropbox_cursor_v1' && cursor &&
    Object.keys(cursor).sort().join() === 'custody,fingerprint' && digest(cursor.fingerprint) &&
    cursor.custody === 'owner_machine' ? 'owner_machine' : null;
}
