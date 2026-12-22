// Credential and sign-in children must never run from this offline suite.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
for (const [file, short, command] of [
  ['operations/admin-key-file.mjs', /timeout: (15|30)_000/, /icacls\.exe/],
  ['operations/admin-key-persistence.mjs', /timeout: options.timeoutMs \?\? 15_000/, /function childOptions/],
  ['operations/windows-dpapi-session.mjs', /timeout: (15|30)_000/, /details.compiler/],
  ['operations/windows-dpapi-bridge.mjs', /child.kill\(\); \}, 20_000/, /await completed/],
  ['operations/cloudflare-token-store.mjs', /timeout: options.timeoutMs \?\? (15|20)_000/, /find-generic-password/],
  ['connectors/google-auth.mjs', /timeout: options.timeoutMs \|\| (15|30)_000/, /runWithWindowsDpapiHelper/],
  ['connectors/keychain-write.exp', /set timeout 12\b/, /spawn -noecho/],
  ['operations/windows-wrangler-keyring.mjs', /Math.min\(timeout, 5_000\)/, /const probe/],
  ['operations/desktop-browser.mjs', /timeoutMs = 5000/, /function dispatch/],
]) test('offline timeout audit for ' + file, () => {
  const text = source(file).split("export function forgetCloudflareToken")[0];
  assert.match(text, command);
  assert.equal(short.test(text), false);
  assert.match(text, /LOCAL_CHECK_MS|set timeout 60\b|60_000/);
});
