'use strict';
// Source-derived executable probe of the real TEST sanitizer's allowlist.
// The PS5.1 companion compiles and executes the unmodified C# class itself.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../source/setup-exe');
const setup = fs.readFileSync(path.join(root, 'SetupTest.cs'), 'utf8');
const help = fs.readFileSync(path.join(root, 'SetupHelp.cs'), 'utf8');
const native = raw => new RegExp(raw.replace(/^\\A/, '^').replace(/\\z$/, '(?![\\s\\S])'));
function field(source, name) {
  const match = source.match(new RegExp('(?:readonly Regex )' + name + ' = new Regex\\(\\s*@"([^"\\n]+)"'));
  assert.ok(match, 'actual C# grammar reached: ' + name);
  return native(match[1]);
}
const cloud = field(help.slice(help.indexOf('internal static class SetupCloudflareFacts')), 'Frame');
const body = setup.slice(setup.indexOf('private string Redact('), setup.indexOf('private void EndLine()'));
assert.ok(body.includes('containsSecret(text)') && body.includes('!overflow'), 'real privacy and length guards reached');
test('TEST sidecar projects a validated provider frame to step, status and code', () => {
  assert.match(body, /SetupCloudflareFacts\.SidecarLine\(text\)/);
  assert.match(body, /if\(fact!=null\)return fact;/);
  assert.match(help, /match\.Groups\[1\]\.Value.*match\.Groups\[2\]\.Value/);
  assert.match(help, /match\.Groups\[3\]\.Value.*match\.Groups\[4\]\.Value/);
});
test('provider grammar accepts only bounded fields', () => {
  const valid = 'Setup cloudflare vectorize create 1 403 10000 http';
  assert.equal(cloud.test(valid), true, 'positive response parser reached before negative probes');
  for (const line of [valid + ' private', valid + '\n', valid.replace('403', '999'),
    valid.replace('vectorize', 'private'), valid.replace(' 1 ', ' 4 ')]) {
    assert.equal(cloud.test(line), false);
  }
});
test('the diagnostic does not alter the result schema, recovery reasons or create decisions', () => {
  assert.match(setup, /if\(reason=="engine-exited"\|\|reason=="metadata-index-wait"\) engineStop=EngineDiagnostics.Write\(resultPath\);/);
  assert.match(setup, /resultPath \+ "\.engine-exit\.json",FileMode\.CreateNew/);
  assert.match(setup, /private const int MaxLines = 40, MaxLine = 256/);
  assert.ok(setup.startsWith('#if SETUP_TEST'), 'TEST compiler boundary reached');
});
