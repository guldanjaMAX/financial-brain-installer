'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../source/setup-exe');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('recovery reads the real cached process exit independently of terminal drain', () => {
  const host = read('VisualHost.cs');
  const from = host.indexOf('private void ShowRecovery()'), to = host.indexOf('private void SendSavedProgress()', from);
  assert.ok(from >= 0 && to > from, 'real recovery decision reached');
  const declaration = host.slice(from, to).match(/int\? exit = ([^;]+);/)[1];
  const expression = declaration.replace(/\(int\?\)/g, '').replace(/\bnull\b/g, 'null');
  const value = new Function('engine', 'drained', 'return ' + expression);
  assert.equal(value({HasExited: true, HasExitCode: true, HasDrained: false, ExitCode: -1073741510}, false), -1073741510);
  assert.equal(value({HasExited: false, HasDrained: false}, false), null);
  assert.equal(value({HasExited: true, HasExitCode: false, HasDrained: true, ExitCode: 125}, true), null, 'an unavailable OS code is never invented');
  assert.match(host, /ProcessExited = code => \{\s*stopJournal\.EngineExit\(code\);/);
});

test('the response grammar survives the child relay, terminal sanitizer, journal and help POST', () => {
  const ps = read('setup-control.ps1'), help = read('SetupHelp.cs'), host = read('VisualHost.cs');
  assert.match(ps, /Setup cloudflare/);
  assert.match(help, /internal static class SetupCloudflareFacts/);
  assert.match(help, /SetupCloudflareFacts\.Valid\(text\)/);
  assert.match(host, /stopJournal\.Cloudflare\(line\)/);
  assert.match(help, /internal void EngineExit\(int code\)/);
  const start = help.indexOf('public async Task<byte[]> SendAsync(string id, byte[] envelope');
  const end = help.indexOf('private static string ControlUtf8', start);
  assert.ok(start > 0 && end > start, 'real final help transport reached');
  assert.match(help.slice(start, end), /HelpEnvelope\.Decode\(envelope\)/);
});

test('the actual native and PowerShell grammars reject identifiers, raw errors and extra fields', () => {
  const help = read('SetupHelp.cs'), ps = read('setup-control.ps1');
  const raw = help.slice(help.indexOf('internal static class SetupCloudflareFacts')).match(/@"([^"\n]+)"/)[1];
  assert.ok(ps.includes("-cmatch '" + raw + "'"), 'real relay and native parser use the same grammar');
  const accept = new RegExp(raw.replace(/^\\A/, '^').replace(/\\z$/, '(?![\\s\\S])'));
  const frame = 'Setup cloudflare vectorize create 1 403 10000 http';
  assert.equal(accept.test(frame), true, 'valid response class reaches the parser');
  for (const value of [frame + ' private', frame + '\n', '\n' + frame, frame.replace('vectorize', 'private'),
    frame.replace('403', '999'), frame.replace('10000', 'private'), frame.replace(' 1 ', ' 4 '),
    frame.replace('10000', '-1'), frame.replace('http', 'Bearer private')]) assert.equal(accept.test(value), false);
});

test('a failed journal write still gives Help the current stop and observed diagnostics', () => {
  const help = read('SetupHelp.cs');
  const start = help.indexOf('internal SetupStop Stop(SetupStop stop)');
  const body = help.slice(start, help.indexOf('internal void EngineExit(', start)).match(/\{([\s\S]*)\}/)[1];
  const js = body.replace(/\.GetAwaiter\(\)\.GetResult\(\)/g, '').replace(/lock \(gate\) /g, '');
  const create = 'Setup cloudflare vectorize create 1 403 10000 http';
  const wanted = {Check: 'creation-readback', WithDiagnostics(exit, line) {
    return {...this, EngineExitCode: exit ?? this.EngineExitCode, Response: line ?? this.Response};
  }};
  const stale = {Check: 'setup-interrupted'};
  let writes = 0;
  const state = {stop: wanted, current: 'prior-record', engineExit: 77, lastCloudflareCreate: create,
    lastCloudflareReadback: null, SetupStop: {Parse: () => stale},
    QueueWrite: action => action(), Write: () => {writes++; /* caught disk failure leaves current unchanged */}};
  const observed = new Function('s', 'with(s) {' + js + '}')(state);
  assert.equal(writes, 1, 'actual write boundary reached before simulating its retained prior record');
  assert.equal(observed.Check, 'creation-readback');
  assert.equal(observed.EngineExitCode, 77);
  assert.equal(observed.Response, create);
});
