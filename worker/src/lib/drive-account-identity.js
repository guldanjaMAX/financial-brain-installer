/** Drive's permissionId identifies the granting Google user without email or new scopes. */
export const driveAccountIdOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
export const DRIVE_ACCOUNT_MISMATCH = 'A different Google account was selected. This Drive was not attached. Reconnect with the Google account that originally connected this Drive; its folders and saved progress are retained.';
export const DRIVE_IDENTITY_MISSING = 'The original Google account for this Drive could not be verified. Its folders and saved progress are retained. Restore the original Google connection before reconnecting this Drive.';
export const driveIdentityError = () => Object.assign(new Error(DRIVE_IDENTITY_MISSING), { code: 'drive_identity_unverified' });
export const DRIVE_BINDING_MESSAGES = Object.freeze({
  drive_account_mismatch: DRIVE_ACCOUNT_MISMATCH,
  drive_binding_revision_conflict: 'Your Brain already has a conflicting Drive binding revision.',
  drive_binding_write_paused: 'Your Brain has paused Drive binding changes. Try loading Drive again when writes resume.',
  drive_binding_stale_epoch: 'Your Brain changed its write state during the Drive binding. Try loading Drive again.',
  drive_binding_deadline: 'Your Brain ran out of time while binding Drive. Try loading Drive again.',
  drive_binding_storage: 'Your Brain could not read or save the Drive binding. Try loading Drive again.',
  drive_binding_readback_unverified: 'Your Brain could not verify the saved Drive binding. Your folders and saved progress are retained.',
  drive_binding_transport: 'Your Brain did not respond to the Drive binding request. Try loading Drive again.',
});
export async function readDriveAccountId(accessToken, fetchImpl = globalThis.fetch, { manualRedirect = false } = {}) {
  if (typeof accessToken !== 'string' || !accessToken || /[\s\u0000-\u001f\u007f]/.test(accessToken)) throw driveIdentityError();
  try {
    const response = await fetchImpl('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)', {
      method: 'GET', redirect: manualRedirect ? 'manual' : 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    if (!response.ok || response.redirected || response.type === 'opaqueredirect' || !response.body) {
      await response.body?.cancel();
      throw driveIdentityError();
    }
    const reader = response.body.getReader();let text='',size=0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();if (done) break;
        size += value.byteLength;if (size > 16_384) throw driveIdentityError();
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally { await reader.cancel();reader.releaseLock(); }
    const id = JSON.parse(text)?.user?.permissionId;
    if (!driveAccountIdOK(id)) throw driveIdentityError();
    return id;
  } catch { throw driveIdentityError(); }
}
