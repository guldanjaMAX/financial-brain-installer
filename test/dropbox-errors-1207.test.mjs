import assert from 'node:assert/strict';
import test from 'node:test';
import { providerJson } from '../connectors/provider-sync.mjs';

const fixtures = [
  [409, { '.tag': 'path', path: { '.tag': 'not_found' } }, 'path/not_found', /folder.*not found/i],
  [403, { '.tag': 'missing_scope', required_scope: 'files.metadata.read' }, 'missing_scope', /permission.*app/i],
  [401, { '.tag': 'expired_access_token' }, 'expired_access_token', /token.*expired/i],
  [429, { '.tag': 'too_many_requests' }, 'too_many_requests', /rate.limit/i],
  [422, { '.tag': 'invalid_root', invalid_root: { root_namespace_id: '999' } }, 'invalid_root', /root.*changed/i],
];
for (const [status, error, tag, copy] of fixtures) {
  test(`Dropbox HTTP ${status} explains ${tag} without provider text`, async () => {
    let calls = 0, caught;
    try {
      await providerJson('dropbox', 'https://fixture.invalid/list', { maxAttempts: 1,
        headers: { 'Dropbox-API-Path-Root': JSON.stringify({ '.tag': 'root', root: '200' }) },
        fetchImpl: async () => { calls++; return Response.json({ error,
          error_summary: `${tag}/private-folder-must-not-leak`, message: 'private-message-must-not-leak',
        }, { status, headers: { 'x-dropbox-request-id': 'request-fixture-123', 'retry-after': '120' } }); },
      });
    } catch (e) { caught = e; }
    assert.equal(calls, 1, 'the actual shared HTTP decision point was reached');
    assert.ok(caught);
    assert.match(caught.message, copy);
    assert.match(caught.message, new RegExp(tag));
    assert.doesNotMatch(caught.message, /\[object Object\]|private-|999/);
    assert.equal(caught.code, tag);
    assert.equal(caught.dropbox_request_id, 'request-fixture-123');
    if (status === 409) assert.match(caught.message, /team space/i);
    if (status === 429) assert.equal(caught.retry_after_seconds, 60);
  });
}
test('unknown or hostile Dropbox diagnostics never echo raw fields', async () => {
  let calls = 0;
  await assert.rejects(providerJson('dropbox', 'https://fixture.invalid/list', { maxAttempts: 1,
    fetchImpl: async () => { calls++; return Response.json({ error: { '.tag': 'private-tag-value' },
      error_summary: 'private-summary', message: 'private-message' },
    { status: 409, headers: { 'x-dropbox-request-id': 'Bearer synthetic-secret-value' } }); },
  }), error => {
    assert.doesNotMatch(error.message, /private|Bearer|synthetic|\[object Object\]/);
    assert.equal(error.code, 'http_409');
    assert.equal(error.dropbox_request_id, null);
    return true;
  });
  assert.equal(calls, 1);
});

test('Dropbox renewal failure retains the bounded API tag and request id without credential access', async () => {
  const { providerDataFetch } = await import('../connectors/provider-oauth.mjs');
  let sends = 0, renewals = 0;
  const wrapped = providerDataFetch('dropbox', { accessToken: 'synthetic',
    fetchImpl: async () => { sends++; return Response.json({ error: { '.tag': 'expired_access_token' } },
      { status: 401, headers: { 'x-dropbox-request-id': 'request-expired-123' } }); },
    resolveAccess: async () => { renewals++; throw new Error('synthetic renewal unavailable'); },
  });
  await assert.rejects(providerJson('dropbox', 'https://fixture.invalid/list', { accessToken: 'synthetic', fetchImpl: wrapped }), error => {
    assert.equal(error.code, 'reconnect_required');
    assert.equal(error.dropbox_tag, 'expired_access_token');
    assert.equal(error.dropbox_request_id, 'request-expired-123');
    assert.match(error.message, /token expired/);
    assert.doesNotMatch(error.message, /synthetic/);
    return true;
  });
  assert.equal(sends, 1); assert.equal(renewals, 1);
});
