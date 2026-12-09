'use strict';
// CTRLLOST-1202: a product CLI child that stops with an error during creation must
// reach the owner's help note as a product stop with a sanitised code, not as
// "control-lost". Part 1 runs the REAL kit runner (fixture steps.ps1 with the
// production engine hooks applied exactly as Get-VisualEngineScript does) against
// a fake product module. Parts 2-3 are offline source contracts for the PowerShell
// kit client and the C# host; the PS5.1 companion ctrllost1202-native-self-test.ps1
// executes the kit client on Windows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function hookedSteps() {
  const plan = JSON.parse(read('source/setup-exe/engine-hooks.json'));
  const spec = plan.files['steps.ps1'];
  let text = read('tests/fixtures/engine/steps.ps1').replace(/\r\n/g, '\n');
  for (const hook of spec.hooks) {
    const count = text.split(hook.anchor).length - 1;
    assert.equal(count, hook.count, 'anchor count for hook ' + hook.id);
    const replacement = hook.kind === 'before' ? hook.code + '\n' + hook.anchor
      : hook.kind === 'after' ? hook.anchor + '\n' + hook.code
      : hook.kind === 'forward' ? hook.code : assert.fail('unknown hook kind ' + hook.kind);
    text = text.split(hook.anchor).join(replacement);
  }
  return text;
}

function runner() {
  const text = hookedSteps();
  const start = text.indexOf("$script:FirstFilesRunner = @'\n");
  const end = text.indexOf("\n'@\n", start);
  assert.ok(start >= 0 && end > start, 'reached the real runner here-string');
  return text.slice(start + "$script:FirstFilesRunner = @'\n".length, end);
}

const FAKE_PRODUCT = `
class Fatal extends Error {}
const make = () => {
  const kind = process.env.FAKE_ERROR;
  if (kind === 'support') { const e = new Fatal('migration 0007 is still applying for acct 0123456789abcdef'); e.supportCode = 'MIGRATION_STILL_APPLYING'; return e; }
  if (kind === 'fatal') return new Fatal('the metadata index on "client" was requested but never became active: my-secret-slug');
  if (kind === 'installer') { const e = new Error('INSTALLER_TRANSPORT_LOST'); e.code = 'INSTALLER_TRANSPORT_LOST'; return e; }
  if (kind === 'wrapped-message') return new Fatal('INSTALLER_TRANSPORT_LOST');
  if (kind === 'cause') return new Fatal('fetch failed for https://api.cloudflare.com/client/v4/accounts/abc', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  if (kind === 'status') return Object.assign(new Error('Cloudflare said no, token=abc123'), { status: 503 });
  if (kind === 'keylike') return Object.assign(new Error('bad'), { code: 'AKIA' + '1234567890ABCDEF' });
  if (kind === 'string') return 'raw string thrown with password hunter2';
  return new Error('plain');
};
export function createNumberedInstallerSession() {
  return { ready: async () => {}, returnToKit: async () => {}, close: () => {} };
}
export async function runNumberedKitSetup() { throw make(); }
export async function runNumberedKitOperation() { throw make(); }
export function closePromptsForTesting() {}
`;

function runRunner(mode, kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrllost1202-'));
  try {
    const brain = path.join(dir, 'brain.mjs');
    fs.writeFileSync(brain, FAKE_PRODUCT);
    const record = path.join(dir, 'run', 'brain.json');
    fs.mkdirSync(path.dirname(record));
    const kit = mode === 'setup'
      ? { choices: { schema: 2, ocr: false, displayName: 'Test', slug: 'test-brain', folderSelection: { mode: 'skip' }, revision: 1 },
          deferGoogle: true, choicesDigest: 'a'.repeat(64), control: {} }
      : { operation: 'creation-status', input: {}, control: {} };
    const payload = Buffer.from(JSON.stringify(kit)).toString('base64');
    const encoded = Buffer.from(runner()).toString('base64');
    const args = ['-e', "eval(Buffer.from(process.argv[1], 'base64').toString('utf8'))", encoded,
      'financial-brain-wrapper', brain, mode, record, '-', '-', '15', '--kit-options', payload];
    const result = spawnSync(process.execPath, args, { input: '1', encoding: 'utf8', env: { ...process.env, FAKE_ERROR: kind }, timeout: 30000 });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const codeLines = stderr => stderr.split(/\r?\n/).filter(line => line.startsWith('Setup stop-code'));

test('visual creation: a product support code reaches the kit as one fixed-shape line', () => {
  const run = runRunner('setup', 'support');
  assert.equal(run.status, 1, 'product stop still exits 1');
  assert.deepEqual(codeLines(run.stderr), ['Setup stop-code MIGRATION_STILL_APPLYING']);
  assert.doesNotMatch(run.stderr, /0123456789abcdef|0007/, 'no message text');
});

test('visual creation: a die() without a code becomes the PRODUCT_ fallback, never message text', () => {
  const run = runRunner('setup', 'fatal');
  assert.equal(run.status, 1);
  assert.deepEqual(codeLines(run.stderr), ['Setup stop-code PRODUCT_FATAL']);
  assert.doesNotMatch(run.stderr, /my-secret-slug|metadata index/);
});

test('visual creation: installer/session codes are passed as INSTALLER_ codes, including a message-only rethrow', () => {
  assert.deepEqual(codeLines(runRunner('setup', 'installer').stderr), ['Setup stop-code INSTALLER_TRANSPORT_LOST']);
  assert.deepEqual(codeLines(runRunner('setup', 'wrapped-message').stderr), ['Setup stop-code INSTALLER_TRANSPORT_LOST']);
});

test('visual creation: cause codes and HTTP status are used; key-like and free text are refused', () => {
  const cause = runRunner('setup', 'cause');
  assert.deepEqual(codeLines(cause.stderr), ['Setup stop-code ECONNRESET']);
  assert.doesNotMatch(cause.stderr, /cloudflare\.com|accounts\/abc/);
  const status = runRunner('setup', 'status');
  assert.deepEqual(codeLines(status.stderr), ['Setup stop-code HTTP_503']);
  assert.doesNotMatch(status.stderr, /abc123/);
  assert.deepEqual(codeLines(runRunner('setup', 'keylike').stderr), ['Setup stop-code PRODUCT_ERROR']);
  const raw = runRunner('setup', 'string');
  assert.deepEqual(codeLines(raw.stderr), ['Setup stop-code PRODUCT_STRING']);
  assert.doesNotMatch(raw.stderr, /hunter2/);
});

test('visual operations (creation-status and the rest) report the same way', () => {
  const run = runRunner('operation', 'support');
  assert.equal(run.status, 1);
  assert.deepEqual(codeLines(run.stderr), ['Setup stop-code MIGRATION_STILL_APPLYING']);
  assert.equal(run.stdout, '', 'no receipt is printed for a failed operation');
});

test('the kit accepts exactly the runner line shape and records the last timing step', () => {
  const control = read('source/setup-exe/setup-control.ps1');
  const timing = control.slice(control.indexOf('function Write-SetupTimingLine('), control.indexOf('function Receive-SetupTimingLines('));
  const pattern = timing.match(/-cmatch '(\\ASetup stop-code [^']+)'/);
  assert.ok(pattern, 'kit reads the stop-code line');
  const kit = new RegExp(pattern[1].replace(/^\\A/, '^').replace(/\\z$/, '$'));
  for (const code of ['MIGRATION_STILL_APPLYING', 'PRODUCT_FATAL', 'ECONNRESET', 'HTTP_503', 'INSTALLER_TRANSPORT_LOST'])
    assert.ok(kit.test('Setup stop-code ' + code), code);
  for (const bad of ['Setup stop-code migration failed', 'Setup stop-code ' + 'A'.repeat(49), 'Setup stop-code X', 'Setup stop-code AB CD'])
    assert.equal(kit.test(bad), false, bad);
  assert.match(timing, /\$script:SetupChildStep=\$Matches\[4\]/);
  assert.match(timing, /\$script:SetupChildStopCode=\$Matches\[1\]/);
});

test('a product-coded child stop raises the product stop without reconnecting; Google cancel and host pauses keep reconnect', () => {
  const control = read('source/setup-exe/setup-control.ps1');
  const body = control.slice(control.indexOf('function Invoke-SetupControlChild('), control.indexOf('function Test-SetupReply('));
  const exit = body.indexOf('$script:NativeExit=$child.ExitCode');
  const decision = body.indexOf('-and (Test-SetupProductStopCode)', exit);
  const reconnect = body.indexOf('$wire=Get-SetupWire $child.Id', exit);
  assert.ok(exit > 0 && decision > exit && reconnect > decision, 'decision precedes the reconnect');
  assert.match(body.slice(exit, decision), /-ne 0 -and \$script:NativeExit -ne 1223/, 'Google cancellation (1223) still reconnects');
  assert.match(body.slice(exit, decision), /Write-SetupProductStop \$script:NativeExit/, 'diagnostic line on every non-zero exit');
  const after = body.slice(body.indexOf('finally { $child.Dispose() }'));
  assert.match(after, /if \(\$productStopped\) \{ throw 'SETUP_PRODUCT_OPERATION_STOPPED' \}/, 'outside the catch that rewrites to SETUP_CONTROL_PAUSED');
  const gate = control.slice(control.indexOf('function Test-SetupProductStopCode'), control.indexOf('function Invoke-SetupControlChild('));
  assert.match(gate, /-cnotmatch '\\A\(INSTALLER\|PRODUCT\)_'/, 'host pauses and fallbacks keep the reviewed path');
  const observer = read('source/setup-exe/engine-observer.ps1');
  assert.match(observer, /'SETUP_PRODUCT_OPERATION_STOPPED'\) \} \{ 'product-operation' \}/, 'observer types it as product-operation');
});

test('host support tail keeps the product-stop line and nothing looser', () => {
  const help = read('source/setup-exe/SetupHelp.cs');
  const tail = help.slice(help.indexOf('internal sealed class EngineOutputTail'), help.indexOf('internal sealed class HelpEnvelope'));
  const raw = tail.match(/ProductStop = new Regex\(\s*@"(\\AEngine product-stop [^"]+)"/);
  assert.ok(raw, 'host has the product-stop allowlist');
  const host = new RegExp(raw[1].replace(/^\\A/, '^').replace(/\\z$/, '$'));
  assert.ok(host.test('Engine product-stop migrations MIGRATION_STILL_APPLYING 1'));
  assert.ok(host.test('Engine product-stop - - -1073741819'));
  assert.ok(host.test('Engine product-stop vectorize-metadata PRODUCT_FATAL 1'));
  assert.equal(host.test('Engine product-stop migrations the metadata index never became active 1'), false);
  assert.equal(host.test('Engine product-stop C:\\Users\\owner MIGRATION 1'), false);
  assert.match(tail, /Diagnostic\.IsMatch\(text\) \|\| ProductStop\.IsMatch\(text\) \|\| SetupCloudflareFacts\.Valid\(text\)\) sanitized = text;/);
  assert.match(tail, /internal static bool Valid\(string text\)[\s\S]*ProductStop\.IsMatch\(text\)/);
  // The kit's step vocabulary and the host's must be the same list.
  const control = read('source/setup-exe/setup-control.ps1');
  const kitSteps = control.match(/Setup timing \(\[a-f0-9\]\{16\}\) [^ ]+ [^ ]+ \(([a-z0-9|-]+)\)/)[1].split('|');
  const hostSteps = raw[1].match(/product-stop \(-\|([a-z0-9|-]+)\)/)[1].split('|');
  assert.deepEqual(hostSteps, kitSteps);
  // The kit line is bounded below the 128-column capture buffer.
  assert.ok(('Engine product-stop vectorize-metadata ' + 'A'.repeat(48) + ' -1073741819').length < 128);
});

test('broker: a CLI that ended on its own pauses as engine-exited; malformed frames stay control-lost', () => {
  const broker = read('source/setup-exe/SetupBroker.cs');
  const serve = broker.slice(broker.indexOf('private async Task Serve('), broker.indexOf('private async Task<Dictionary<string, object>> InitialFrame('));
  assert.doesNotMatch(serve, /if \(lost\) Pause\("control-lost"/, 'no unconditional control-lost');
  assert.match(serve, /string reason = lost \? LostReason\(owner, malformed\) : null;/);
  assert.ok(serve.indexOf('LostReason(owner, malformed)') < serve.lastIndexOf('lost = active == owner && next == null && !completed'), 'lease rechecked after the exit wait');
  assert.match(serve, /if \(lost\) Pause\(reason, malformed\);/);
  const reason = serve.slice(serve.indexOf('private static string LostReason('));
  assert.match(reason, /if \(malformed \|\| owner\.Producer\.Role != "cli"\) return "control-lost";/);
  assert.match(reason, /ExitedWithin\(2000\) \? "engine-exited" : "control-lost"/);
  assert.match(reason, /catch \{ return "control-lost"; \}/);
  const identity = broker.slice(broker.indexOf('internal bool ExitedWithin('), broker.indexOf('internal void StopOwned('));
  assert.match(identity, /OpenProcess\(0x101000, false, Pid\)/, 'SYNCHRONIZE | QUERY_LIMITED only, never TERMINATE');
  assert.match(identity, /GetLastWin32Error\(\) == 87/);
  assert.match(identity, /if \(created != Created\) return true;/, 'a reused PID means this process is gone');
  assert.doesNotMatch(identity, /TerminateProcess/);
  // engine-exited is an existing, typed reason with the same recovery page and Try again.
  assert.match(read('source/setup-exe/SetupHelp.cs'), /case "engine-exited": return Create\(stage \?\? "launcher", "engine-exit", exit\);/);
  assert.match(read('source/setup-exe/VisualHost.cs'), /if \(reason == "control-lost" \|\| reason == "engine-exited"\) \{/);
});
