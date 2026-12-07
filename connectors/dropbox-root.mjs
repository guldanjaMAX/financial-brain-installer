/** User-linked, read-only Dropbox root discovery. No team/admin endpoints. */
import { ProviderSyncError, providerJson } from './provider-sync.mjs';

const API = 'https://api.dropboxapi.com/2';
const namespace = value => typeof value === 'string' && /^[-_0-9a-zA-Z:]+$/.test(value);
export function dropboxPathRootHeaders(pathRoot) {
  if (pathRoot == null) return {};
  const tag = pathRoot?.['.tag'];
  const key = tag === 'root' ? 'root' : tag === 'namespace_id' ? 'namespace_id' : null;
  if ((!key && tag !== 'home') || typeof pathRoot !== 'object' || Array.isArray(pathRoot) ||
      Object.keys(pathRoot).some(k => k !== '.tag' && k !== key) || (key && !namespace(pathRoot[key]))) {
    throw new TypeError('Dropbox pathRoot must select home, root, or an exact namespace_id');
  }
  return { 'Dropbox-API-Path-Root': JSON.stringify(pathRoot) };
}

export async function dropboxMetadata({ accessToken, path, pathRoot, fetchImpl = fetch, deadlineMs } = {}) {
  const { data } = await providerJson('dropbox', `${API}/files/get_metadata`, {
    accessToken, fetchImpl, method: 'POST', headers: dropboxPathRootHeaders(pathRoot), body: { path },
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  if (!data || !['file', 'folder'].includes(data['.tag']) || typeof data.id !== 'string' || !data.id) {
    throw new ProviderSyncError('dropbox', 'Dropbox returned incomplete folder metadata', { code: 'invalid_metadata', kind: 'retryable' });
  }
  return data;
}

export async function resolveDropboxPathRoot({ accessToken, rootPath = '', pathRoot, fetchImpl = fetch,
  deadlineAt = Infinity, nowMs = Date.now } = {}) {
  if (pathRoot != null && pathRoot['.tag'] !== 'auto') {
    dropboxPathRootHeaders(pathRoot);
    return { pathRoot, binding: null };
  }
  if (pathRoot != null && (typeof pathRoot !== 'object' || Array.isArray(pathRoot) || Object.keys(pathRoot).length !== 1)) {
    throw new TypeError('Dropbox automatic pathRoot accepts only .tag');
  }
  const budget = () => {
    if (!Number.isFinite(deadlineAt)) return {};
    const remaining = deadlineAt - nowMs();
    if (remaining <= 0) throw new ProviderSyncError('dropbox', 'The Dropbox read reached its daily time budget before folder discovery finished. Retry at the next run.', { code: 'dropbox_budget_reached', kind: 'retryable' });
    return { deadlineMs: Math.min(30_000, remaining) };
  };
  const { data: account } = await providerJson('dropbox', `${API}/users/get_current_account`, {
    accessToken, fetchImpl, method: 'POST', body: null, ...budget(),
  });
  const info = account?.root_info;
  if (!namespace(info?.root_namespace_id) || !namespace(info?.home_namespace_id)) {
    throw new ProviderSyncError('dropbox', 'Dropbox did not return its root and home namespaces', { code: 'invalid_root_info', kind: 'retryable' });
  }
  const home = { '.tag': 'home' }, root = { '.tag': 'root', root: info.root_namespace_id };
  if (info.root_namespace_id === info.home_namespace_id) {
    return { pathRoot: home, binding: { namespace_id: info.home_namespace_id } };
  }
  // Empty path explicitly selects the account root; home remains selectable.
  if (rootPath === '') return { pathRoot: root, binding: { namespace_id: info.root_namespace_id } };
  const candidates = [];
  let lastMissing = null;
  for (const selection of [home, root]) {
    try {
      const metadata = await dropboxMetadata({ accessToken, path: rootPath, pathRoot: selection, fetchImpl, ...budget() });
      if (metadata['.tag'] !== 'folder') throw new ProviderSyncError('dropbox', 'Select a Dropbox folder rather than a file. Dropbox error: path/not_folder.', { code: 'path/not_folder' });
      candidates.push({ pathRoot: selection, id: metadata.id });
    } catch (error) {
      // Only an actual missing path permits looking in the other namespace.
      // Permission, expired grant, invalid root and transport errors never do.
      if (!(error instanceof ProviderSyncError) || error.code !== 'path/not_found') throw error;
      lastMissing = error;
    }
  }
  if (candidates.length === 2 && candidates[0].id !== candidates[1].id) {
    throw new ProviderSyncError('dropbox', 'This folder path names different folders in the member home and team space. Select an explicit home or root path_root before reading.', { code: 'ambiguous_path' });
  }
  if (!candidates.length) throw new ProviderSyncError('dropbox', 'The folder was not found in this Dropbox or in its team space. Check the selected folder and account. Dropbox error: path/not_found.', { code: 'path/not_found', status: 409, cause: lastMissing });
  const chosen = candidates[0];
  return { pathRoot: chosen.pathRoot, binding: { namespace_id: chosen.pathRoot['.tag'] === 'home'
    ? info.home_namespace_id : info.root_namespace_id, folder_id: chosen.id } };
}

/** Longpoll is unauthenticated: its opaque cursor already carries the scope. */
export async function pollDropboxChanges({ cursor, fetchImpl = fetch } = {}) {
  if (typeof cursor !== 'string' || !cursor) throw new TypeError('Dropbox longpoll needs a saved cursor');
  const { data } = await providerJson('dropbox', 'https://notify.dropboxapi.com/2/files/list_folder/longpoll', {
    fetchImpl, method: 'POST', body: { cursor, timeout: 30 }, deadlineMs: 40_000, attemptTimeoutMs: 35_000,
  });
  if (typeof data?.changes !== 'boolean' || (data.backoff !== undefined && (!Number.isSafeInteger(data.backoff) || data.backoff < 0))) {
    throw new ProviderSyncError('dropbox', 'Dropbox returned incomplete change notification', { code: 'invalid_longpoll', kind: 'retryable' });
  }
  return data;
}
