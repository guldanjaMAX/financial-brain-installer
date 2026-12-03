// Robot channel (robot-ids-1202): TEST-only screen id + data-action automation for the test robot.
//   node --test visual/tests/robot-channel.test.cjs
//   ROBOT_CHANNEL_BASE=<installer root without the channel> also proves the owner inputs are unchanged.
// 1. The owner build has no channel: every C# addition sits in an additive SETUP_TEST block, the page
//    script ships only in the TEST bundle, and no owner page file names it.
// 2. The TEST page script reports the page's own view key, visible data-actions, fields and error, and
//    obeys click/fill/choose through the page's own buttons and inputs.
// 3. Unknown, hidden, disabled or malformed commands are refused, on the page and in the host.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const {test} = require('node:test'); const assert = require('node:assert/strict');
const visual = path.resolve(__dirname, '..'), exe = path.join(visual, 'source/setup-exe');
const read = name => fs.readFileSync(path.join(exe, name), 'utf8');
const load = file => { const m = {exports: {}}; new Function('module', 'exports', fs.readFileSync(file, 'utf8'))(m, m.exports); return m.exports; };
const {install} = load(path.join(exe, 'setup-test-channel.js'));
const realForms = load(path.join(visual, 'ui/setup-forms.js'));

// Same #if/#else/#endif projection the C# compiler applies for a set of defines.
function preprocess(source, defines) {
  let active = true; const stack = [];
  return source.split('\n').filter(line => {
    const m = line.match(/^\s*#(if|else|endif)\b\s*(.*)$/);
    if (!m) return active;
    if (m[1] === 'if') { const expr = m[2].trim(); const yes = expr[0] === '!' ? !defines.includes(expr.slice(1)) : defines.includes(expr);
      stack.push([active, yes]); active = active && yes; }
    else if (m[1] === 'else') { const [parent, yes] = stack.at(-1); active = parent && !yes; }
    else active = stack.pop()[0];
    return false;
  }).join('\n');
}
const TERMS = ['TestChannel', 'SetupTestChannel', 'setup-test-channel', 'FinancialBrainSetupTest'];

// ---- a small DOM: just what the channel reads and clicks --------------------------------------
class Node {
  constructor(tag, attrs = {}, parent = null) {
    this.tag = tag; this.attrs = attrs; this.parent = parent; this.dataset = {}; this.clicks = 0; this.events = [];
    if (attrs['data-action']) this.dataset.action = attrs['data-action'];
    this.disabled = !!attrs.disabled; this.hidden = !!attrs.hidden; this.type = attrs.type ?? ''; this.id = attrs.id ?? '';
    this.name = attrs.name ?? ''; this.value = attrs.value ?? ''; this.checked = !!attrs.checked; this.textContent = attrs.text ?? '';
    this.rects = attrs.rects ?? 1;
  }
  matches(selector) {
    if (selector === '[hidden]') return this.hidden;
    if (selector === 'fieldset[disabled]') return this.tag === 'fieldset' && this.disabled;
    if (selector === 'header') return this.tag === 'header';
    return false;
  }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.matches(selector)) return node; return null; }
  getClientRects() { return {length: this.rects}; }
  click() { this.clicks++; }
  dispatchEvent(event) { this.events.push(event.type); }
}
function page() {
  const nodes = [];
  const add = (tag, attrs = {}, parent = null) => { const node = new Node(tag, attrs, parent); nodes.push(node); return node; };
  const header = add('header'), main = add('main', {id: 'screen'});
  const doc = {
    querySelectorAll(selector) {
      assert.equal(selector, 'button[data-action]');
      return nodes.filter(node => node.tag === 'button' && node.dataset.action);
    },
    querySelector(selector) {
      let m;
      if ((m = selector.match(/^#([A-Za-z-]+)$/))) return nodes.find(node => node.id === m[1]) ?? null;
      if ((m = selector.match(/^input\[type="radio"\]\[name="(\w+)"\]:checked$/)))
        return nodes.find(node => node.type === 'radio' && node.name === m[1] && node.checked) ?? null;
      if ((m = selector.match(/^input\[type="radio"\]\[name="(\w+)"\]\[value="([\w-]+)"\]$/)))
        return nodes.find(node => node.type === 'radio' && node.name === m[1] && node.value === m[2]) ?? null;
      throw new Error('unexpected selector ' + selector);
    },
  };
  const api = {document: doc, Event: class { constructor(type) { this.type = type; } }};
  return {api, add, header, main, nodes};
}
// A page showing the welcome prompt, with the page's own SetupForms (the real module) painting it.
function welcome(forms = {viewKey: state => state.pending?.key ?? state.view}) {
  const p = page();
  p.api.SetupForms = forms;
  p.add('h1', {id: 'screen-title', text: 'Let’s set up\n  your Brain.'}, p.main);
  p.start = p.add('button', {'data-action': 'approve'}, p.main);
  p.pause = p.add('button', {'data-action': 'pause'}, p.main);
  p.help = p.add('button', {'data-action': 'help-panel', id: 'help-entry'}, p.header);
  p.offscreen = p.add('button', {'data-action': 'finish-remote', rects: 0}, p.main);
  const hiddenPanel = p.add('section', {hidden: true}, p.main);
  p.hiddenSend = p.add('button', {'data-action': 'send-help'}, hiddenPanel);
  p.channel = install(p.api);
  return p;
}
const snap = p => JSON.parse(p.channel.snapshot());
const run = (p, request) => JSON.parse(p.channel.command(request));

test('owner build has no channel: C# additions are SETUP_TEST-only and the page script ships only in the TEST bundle', () => {
  for (const name of fs.readdirSync(exe).filter(file => file.endsWith('.cs'))) {
    const owner = preprocess(read(name), []);
    for (const term of TERMS) assert.ok(!owner.includes(term), name + ' owner projection names ' + term);
  }
  assert.equal(preprocess(read('SetupTest.cs'), []).trim(), '', 'SetupTest.cs (TestChannel) is wholly TEST-only');
  const host = preprocess(read('VisualHost.cs'), ['SETUP_TEST']);
  assert.ok(host.includes('TestChannel.Active = TestChannel.Open()') && host.includes('"setup-test-channel.js"') &&
    host.includes('TestChannel.Active.Attach(script => core.ExecuteScriptAsync(script))'), 'TEST host injects and attaches the channel');
  assert.ok(host.indexOf('TestChannel.Active.Attach(') < host.indexOf('onboarding.Boot(flow, catalogue, contract)'),
    'channel is in place before the boot frame paints the first screen');
  const injection = host.slice(host.indexOf('if (TestChannel.Active == null)') - 200, host.indexOf('TestChannel.Active.Attach('));
  assert.ok(/if \(!fixtureOnly\) \{\s*try \{/.test(injection), 'render fixtures never open a channel; a failing channel never stops Setup');
  const recover = host.slice(host.indexOf('private void Recover('), host.indexOf('private void ShowRecovery()'));
  assert.ok(recover.indexOf('TestChannel.Active.Recovery(TestSetup.Code(reason))') > recover.indexOf('recovering = true;') &&
    recover.indexOf('recovering = true;') > recover.indexOf('if (finishedClaudeActive)'), 'only a real recovery (after the optional-action and fixture exits) is reported');
  const build = read('build.ps1'), bundle = read('verify-ui-bundle.ps1'), separation = read('verify-test-separation.ps1');
  assert.ok(build.includes("if ($TestBuild) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'setup-test-channel.js')"), 'page script only under -TestBuild');
  assert.equal((build.match(/setup-test-channel\.js/g) || []).length, 2, 'no other build path copies it');
  assert.ok(bundle.includes("if ($TestBuild) { $expected+='setup-test-channel.js' }"), 'owner readback allowlist has no channel file');
  assert.ok(separation.includes("if ($channel -ne [bool]$TestBuild) { throw 'TEST_BUILD_CHANNEL_SEPARATION' }") &&
    separation.includes("'SetupTestChannel','TestChannel','FinancialBrainSetupTest'"), 'compiled owner exe is scanned for every channel term');
  const parity = fs.readFileSync(path.join(visual, 'tests/compare-owner-build.ps1'), 'utf8');
  assert.ok(parity.includes("'SetupTestChannel','TestChannel','FinancialBrainSetupTest','setup-test-channel.js'"), 'compiled owner parity scans channel terms');
  for (const name of fs.readdirSync(path.join(visual, 'ui')).filter(file => /\.(js|html|json|css)$/.test(file)))
    for (const term of TERMS) assert.ok(!fs.readFileSync(path.join(visual, 'ui', name), 'utf8').includes(term), 'owner page file ' + name + ' names ' + term);
  const native = fs.readFileSync(path.join(visual, 'tests/fixtures/testmode-native.cs'), 'utf8');
  for (const name of ['channel-writes-screen-id', 'channel-obeys-click', 'channel-unknown-action-refused', 'channel-disabled-action-refused',
    'channel-key-field-never-filled', 'channel-recovery-state', 'channel-secret-never-written'])
    assert.ok(native.includes('"' + name + '"'), 'native Windows case ' + name);
  assert.ok(fs.readFileSync(path.join(visual, 'tests/engine-visual-self-test.ps1'), 'utf8').includes("'tests/robot-channel.test.cjs'"), 'CI chain runs this file');
});

test('owner inputs are unchanged against the base installer (ROBOT_CHANNEL_BASE)', {skip: process.env.ROBOT_CHANNEL_BASE ? false : 'set ROBOT_CHANNEL_BASE'}, () => {
  const base = path.join(path.resolve(process.env.ROBOT_CHANNEL_BASE), 'visual');
  const walk = (root, list = [], rel = '') => { for (const name of fs.readdirSync(path.join(root, rel))) {
    const next = rel ? rel + '/' + name : name;
    if (fs.statSync(path.join(root, next)).isDirectory()) walk(root, list, next); else list.push(next); } return list; };
  const changed = new Set(['source/setup-exe/SetupTest.cs', 'source/setup-exe/VisualHost.cs', 'source/setup-exe/build.ps1',
    'source/setup-exe/verify-ui-bundle.ps1', 'source/setup-exe/verify-test-separation.ps1', 'ci/copy-map.json',
    'tests/compare-owner-build.ps1', 'tests/engine-visual-self-test.ps1', 'tests/testmode-owner-projection.cjs', 'tests/fixtures/testmode-native.cs']);
  const added = new Set(['source/setup-exe/setup-test-channel.js', 'tests/robot-channel.test.cjs']);
  const before = walk(base), after = walk(visual);
  let compared = 0;
  for (const rel of before) assert.ok(after.includes(rel), 'removed ' + rel);
  for (const rel of after) {
    if (!before.includes(rel)) { assert.ok(added.has(rel), 'unexpected new file ' + rel); continue; }
    const now = fs.readFileSync(path.join(visual, rel)), old = fs.readFileSync(path.join(base, rel));
    if (rel.startsWith('source/') && rel.endsWith('.cs')) {
      assert.equal(preprocess(now.toString('utf8'), []), preprocess(old.toString('utf8'), []), 'owner projection of ' + rel); compared++; continue; }
    if (changed.has(rel)) continue;
    assert.ok(now.equals(old), 'changed ' + rel); compared++;
  }
  assert.ok(compared > 200, 'positive control: compared ' + compared + ' files');
  // Every removed or changed line of a build/readback script is TEST-gated (owner build steps keep their text).
  for (const rel of ['source/setup-exe/build.ps1', 'source/setup-exe/verify-ui-bundle.ps1']) {
    const old = fs.readFileSync(path.join(base, rel), 'utf8').split('\n'), now = fs.readFileSync(path.join(visual, rel), 'utf8').split('\n');
    for (const line of old) assert.ok(now.includes(line), rel + ' lost a line: ' + line);
    for (const line of now.filter(line => !old.includes(line))) assert.match(line, /^\s*if \(\$TestBuild\) \{/, rel + ' ungated line: ' + line);
  }
});

test('TEST page script reports the page\'s own view key, visible actions, fields and title', () => {
  const p = welcome();
  assert.equal(snap(p).screen, 'opening', 'before the first paint the opening screen is reported');
  assert.equal(p.api.SetupForms.viewKey({pending: {key: 'setup.welcome'}, error: 'stale'}), 'setup.welcome', 'pass-through result');
  const s = snap(p);
  assert.equal(s.screen, 'setup.welcome'); assert.equal(s.error, 'stale'); assert.equal(s.fault, null);
  assert.equal(s.title, 'Let’s set up your Brain.', 'title is evidence only, whitespace folded');
  assert.deepEqual(s.actions, [{action: 'approve', enabled: true}, {action: 'pause', enabled: true}, {action: 'help-panel', enabled: true}],
    'page actions first, header last; offscreen and hidden buttons are not offered');
  p.pause.disabled = true;
  assert.deepEqual(snap(p).actions.find(a => a.action === 'pause'), {action: 'pause', enabled: false});
  const fieldset = p.add('fieldset', {disabled: true}, p.main); p.start.parent = fieldset;
  assert.deepEqual(snap(p).actions[0], {action: 'approve', enabled: false}, 'a disabled fieldset disables its buttons');
  p.api.SetupForms.viewKey({fault: 'protocol', view: 'paused'});
  assert.equal(snap(p).fault, 'protocol');
  p.api.SetupForms.viewKey({view: 'Free Text <b>'});
  assert.equal(snap(p).screen, 'unlisted', 'a key outside the id shape is never echoed');
  assert.equal(install(p.api), p.channel, 'installs once per document');
});

test('wrapping the real SetupForms.viewKey keeps every result and learns the choices review', () => {
  const forms = {...realForms}, p = welcome(forms);
  const states = [{fault: 'lost'}, {pending: {key: 'windows.ready'}}, {view: 'prepare'}, {operation: {view: 'cloudflare'}},
    {operation: {view: 'claude'}}, {view: 'finish'}];
  for (const state of states) {
    assert.equal(forms.viewKey(state), realForms.viewKey(state));
    assert.equal(snap(p).screen, realForms.viewKey(state));
  }
  forms.viewKey({pending: {key: 'choices.review', context: {choices: {displayName: 'FB Runner Test Brain', slug: 'fb-runner-0123',
    folderSelection: {mode: 'skip'}, ocr: false, answerModel: 'paid-requested'}}}});
  assert.deepEqual(snap(p).review, {displayName: 'FB Runner Test Brain', slug: 'fb-runner-0123', folderMode: 'skip', ocr: false, answerModel: 'paid-requested'});
});

test('TEST page script obeys clicks through the page\'s own buttons', () => {
  const p = welcome();
  assert.deepEqual(run(p, {id: 'c1', op: 'click', action: 'approve'}), {id: 'c1', result: 'clicked'});
  assert.equal(p.start.clicks, 1);
  const inPage = p.add('button', {'data-action': 'help-panel'}, p.main);
  assert.deepEqual(run(p, {id: 'c2', op: 'click', action: 'help-panel'}), {id: 'c2', result: 'clicked'});
  assert.equal(inPage.clicks, 1, 'the page button wins over the header one'); assert.equal(p.help.clicks, 0);
  inPage.disabled = true;
  run(p, {id: 'c3', op: 'click', action: 'help-panel'});
  assert.equal(p.help.clicks, 1, 'an enabled duplicate is used when the first is disabled');
});

test('unknown, hidden, offscreen, disabled and malformed commands are refused and click nothing', () => {
  const p = welcome();
  p.pause.disabled = true;
  const cases = [
    [{id: 'r1', op: 'click', action: 'delete-everything'}, 'refused:unknown-action'],
    [{id: 'r2', op: 'click', action: 'send-help'}, 'refused:unknown-action'],
    [{id: 'r3', op: 'click', action: 'finish-remote'}, 'refused:unknown-action'],
    [{id: 'r4', op: 'click', action: 'pause'}, 'refused:disabled'],
    [{id: 'r5', op: 'click', action: 'approve"],button[data-action="pause'}, 'refused:bad-action'],
    [{id: 'Bad Id', op: 'click', action: 'approve'}, 'refused:bad-id'],
    [{id: 'r6', op: 'eval', action: 'approve'}, 'refused:unknown-op'],
    [{id: 'r7', op: 'fill', field: 'anthropicKeyText', value: 'sk-ant-x'}, 'refused:unknown-field'],
    [{id: 'r8', op: 'fill', field: 'slug', value: 'Not A Slug'}, 'refused:bad-value'],
    [{id: 'r9', op: 'choose', name: 'ocr', value: 'maybe'}, 'refused:bad-value'],
    [{id: 'r10', op: 'choose', name: 'folderMode', value: 'skip'}, 'refused:unknown-field'],
  ];
  for (const [request, result] of cases) assert.equal(run(p, request).result, result, JSON.stringify(request));
  assert.equal(JSON.parse(p.channel.command(null)).result, 'refused:bad-id');
  assert.ok(p.nodes.every(node => node.clicks === 0), 'nothing was clicked');
});

test('owner choices: fill and choose use the page inputs and read back in the next snapshot', () => {
  const p = welcome();
  p.api.SetupForms.viewKey({view: 'choices'});
  const form = p.add('form', {}, p.main);
  p.add('input', {id: 'displayName', type: 'text'}, form); p.add('input', {id: 'slug', type: 'text'}, form);
  for (const [name, values] of Object.entries({folderMode: ['skip', 'selected'], ocr: ['true', 'false'], answerModel: ['built-in', 'paid-requested']}))
    values.forEach((value, index) => p.add('input', {type: 'radio', name, value, checked: index === 1}, form));
  const key = p.add('input', {id: 'anthropicKeyText', type: 'password'}, form);
  assert.equal(run(p, {id: 'f1', op: 'fill', field: 'displayName', value: 'FB Runner Test Brain'}).result, 'filled');
  assert.equal(run(p, {id: 'f2', op: 'fill', field: 'slug', value: 'fb-runner-0123456789ab'}).result, 'filled');
  // Radios behave like a group: choosing one unchecks the others.
  for (const node of p.nodes) if (node.type === 'radio') node.dispatchEvent = function(event) { this.events.push(event.type);
    if (event.type === 'change' && this.checked) for (const other of p.nodes) if (other !== this && other.type === 'radio' && other.name === this.name) other.checked = false; };
  assert.equal(run(p, {id: 'f3', op: 'choose', name: 'folderMode', value: 'skip'}).result, 'chosen');
  assert.equal(run(p, {id: 'f4', op: 'choose', name: 'ocr', value: 'false'}).result, 'chosen');
  assert.equal(run(p, {id: 'f5', op: 'choose', name: 'answerModel', value: 'paid-requested'}).result, 'chosen');
  const s = snap(p);
  assert.equal(s.screen, 'choices');
  assert.deepEqual(s.fields, {displayName: 'FB Runner Test Brain', slug: 'fb-runner-0123456789ab',
    radios: {folderMode: 'skip', ocr: 'false', answerModel: 'paid-requested'}});
  assert.ok(p.nodes.find(node => node.id === 'displayName').events.includes('input'), 'the page sees an ordinary input event');
  assert.equal(key.value, '', 'the key field is never touched or reported');
  assert.ok(!JSON.stringify(s).includes('anthropicKeyText'));
});

test('host source: commands are checked against the reported screen before the page sees them', () => {
  const s = preprocess(read('SetupTest.cs'), ['SETUP_TEST']);
  const check = s.slice(s.indexOf('internal static string Check('), s.indexOf('private void Remember('));
  for (const text of ['raw.Length>4096', "raw.IndexOf('\\\\')>=0", '"refused:bad-id"', '"refused:bad-schema"', 'data.Count!=4',
    '!visible.Contains(action)) return "refused:unknown-action"', '!usable.Contains(action)) return "refused:disabled"',
    '"refused:unknown-op"', 'FillShapes.ContainsKey', 'ChooseValues.ContainsKey']) assert.ok(check.includes(text), 'Check has ' + text);
  const take = s.slice(s.indexOf('private string TakeCommand()'), s.indexOf('private async System.Threading.Tasks.Task Run('));
  assert.ok(take.indexOf('File.Delete(CommandPath)') < take.indexOf('return raw;') && take.includes('info.Length>4096') &&
    take.includes('FileAttributes.ReparsePoint'), 'a command is deleted before it runs (at most once), bounded, never through a link');
  assert.ok(s.includes('File.Replace(temp,StatePath,null)') && s.includes('TotalSeconds<5'), 'atomic state writes with a 5 s heartbeat');
  assert.ok(s.includes('TestSetup.Active.ContainsSecret(content)'), 'TEST credentials can never reach the state file');
  assert.ok(s.includes('foreach (string stale in new[] {StatePath, CommandPath'), 'stale state and commands from an earlier Setup are dropped');
  assert.ok(!/\?\.|\$"|=>\s*[a-z]+\s*;/.test(s.slice(s.indexOf('internal sealed class TestChannel'))), 'C# 5 only (the signing csc)');
});
